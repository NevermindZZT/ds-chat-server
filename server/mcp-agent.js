import { randomUUID } from 'node:crypto'
import { callMcpTool, listMcpTools } from './mcp.js'
import { defaultToolRounds, normalizeToolRounds } from './tooling.js'

const API_ORIGIN = 'https://api.deepseek.com'
const FILES_BETA = 'files-api-2025-04-14'
/** 单次回答可执行的工具轮次：账号设置优先，其次部署的 MAX_TOOL_ROUNDS，最后 16。 */
const readToolRoundLimit = (value) => normalizeToolRounds(value) ?? defaultToolRounds()
const MAX_TOOL_ERROR_CHARS = 4_000
const MAX_TOOL_RESULT_CHARS = 60_000
const MAX_ERROR_EVENT_CHARS = 8_192
const MCP_ACTIVITY_INDEX_START = 1_000_000
const IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
const LINE_BREAK = /\r\n|\r|\n/g

const deepseekHeaders = (apiKey, extra = {}) => ({
  'x-api-key': apiKey,
  'anthropic-version': '2023-06-01',
  ...extra,
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const isPlainObject = (value) => {
  if (!isRecord(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** A WHATWG-style parser for the named SSE frames returned by DeepSeek Messages. */
class SseDecoder {
  buffer = ''
  data = []
  eventName = ''

  push(text) {
    this.buffer += text
    const frames = []
    let lineStart = 0
    LINE_BREAK.lastIndex = 0

    for (let match = LINE_BREAK.exec(this.buffer); match; match = LINE_BREAK.exec(this.buffer)) {
      // A trailing CR may be the first half of CRLF in the next network chunk.
      if (match[0] === '\r' && LINE_BREAK.lastIndex === this.buffer.length) {
        break
      }
      const frame = this.processLine(this.buffer.slice(lineStart, match.index))
      if (frame) {
        frames.push(frame)
      }
      lineStart = LINE_BREAK.lastIndex
    }

    this.buffer = this.buffer.slice(lineStart)
    return frames
  }

  end() {
    const frames = []
    if (this.buffer.endsWith('\r')) {
      const frame = this.processLine(this.buffer.slice(0, -1))
      if (frame) {
        frames.push(frame)
      }
    }
    // Per SSE, a final event without its terminating blank line is not dispatched.
    this.buffer = ''
    this.data = []
    this.eventName = ''
    return frames
  }

  processLine(line) {
    if (line === '') {
      return this.dispatch()
    }
    if (line.startsWith(':')) {
      return null
    }

    const separator = line.indexOf(':')
    const field = separator === -1 ? line : line.slice(0, separator)
    let value = separator === -1 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) {
      value = value.slice(1)
    }

    if (field === 'data') {
      this.data.push(value)
    } else if (field === 'event') {
      this.eventName = value
    }
    return null
  }

  dispatch() {
    if (this.data.length === 0) {
      this.eventName = ''
      return null
    }
    const frame = { event: this.eventName || 'message', data: this.data.join('\n') }
    this.data = []
    this.eventName = ''
    return frame
  }
}

async function* readSseEvents(stream, signal) {
  const reader = stream.getReader()
  const decoder = new SseDecoder()
  const textDecoder = new TextDecoder()
  let finished = false
  const cancel = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })

  try {
    for (;;) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error('DeepSeek request aborted.')
      }
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        if (signal?.aborted) {
          throw signal.reason ?? new Error('DeepSeek request aborted.')
        }
        yield* decoder.push(textDecoder.decode())
        yield* decoder.end()
        return
      }
      yield* decoder.push(textDecoder.decode(value, { stream: true }))
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
    if (!finished) {
      reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
}

/** 累加多轮请求的计费用量；server_tool_use 计数同样按轮累加。 */
function addUsageTotals(totals, usage) {
  totals.input_tokens += usage.input_tokens ?? 0
  totals.cache_creation_input_tokens += usage.cache_creation_input_tokens ?? 0
  totals.cache_read_input_tokens += usage.cache_read_input_tokens ?? 0
  totals.output_tokens += usage.output_tokens ?? 0
  if (usage.server_tool_use) {
    const previous = totals.server_tool_use ?? { web_search_requests: 0, tool_search: 0 }
    totals.server_tool_use = {
      web_search_requests:
        previous.web_search_requests + (usage.server_tool_use.web_search_requests ?? 0),
      tool_search: previous.tool_search + (usage.server_tool_use.tool_search ?? 0),
    }
  }
}

function callMetrics(onEvent, event) {
  if (typeof onEvent !== 'function') {
    return
  }
  try {
    Promise.resolve(onEvent(event)).catch(() => {})
  } catch {
    // Metrics must not interrupt model or MCP execution.
  }
}

function safeApiToolName(index, qualifiedName, reservedNames) {
  const prefix = `mcp_${index}_`
  const slug = qualifiedName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128 - prefix.length) || 'tool'
  const base = `${prefix}${slug}`
  let name = base
  let collision = 1
  while (reservedNames.has(name)) {
    const suffix = `_${collision}`
    name = `${base.slice(0, 128 - suffix.length)}${suffix}`
    collision += 1
  }
  reservedNames.add(name)
  return name
}

function makeMcpToolBindings(mcpTools, originalTools) {
  const reservedNames = new Set(
    originalTools.map((tool) => tool?.name).filter((name) => typeof name === 'string')
  )
  const apiTools = []
  const qualifiedNames = new Map()

  for (const [index, tool] of mcpTools.entries()) {
    if (!tool || typeof tool.qualifiedName !== 'string' || !tool.qualifiedName) {
      continue
    }

    const name = safeApiToolName(index, tool.qualifiedName, reservedNames)
    apiTools.push({
      name,
      description:
        typeof tool.description === 'string'
          ? tool.description
          : typeof tool.title === 'string'
            ? tool.title
            : '',
      input_schema: isPlainObject(tool.inputSchema)
        ? tool.inputSchema
        : { type: 'object', properties: {} },
    })
    qualifiedNames.set(name, tool.qualifiedName)
  }

  return { apiTools, qualifiedNames }
}

function appendBlockDelta(block, delta) {
  if (block.type === 'text' && delta.type === 'text_delta') {
    block.text = `${block.text ?? ''}${delta.text}`
  } else if (block.type === 'thinking' && delta.type === 'thinking_delta') {
    block.thinking = `${block.thinking ?? ''}${delta.thinking}`
  } else if (block.type === 'thinking' && delta.type === 'signature_delta') {
    block.signature = `${block.signature ?? ''}${delta.signature}`
  } else if (block.type === 'text' && delta.type === 'citations_delta') {
    block.citations = [...(Array.isArray(block.citations) ? block.citations : []), delta.citation]
  }
}

function finalizeToolUse(state) {
  const block = { ...state.block }
  let input = block.input
  let inputError

  if (state.partialJson.length > 0) {
    try {
      input = JSON.parse(state.partialJson)
    } catch {
      input = {}
      inputError = 'The model returned malformed JSON arguments for this MCP tool.'
    }
  }
  if (!isPlainObject(input)) {
    input = {}
    inputError ??= 'MCP tool arguments must be a JSON object.'
  }
  block.input = input
  state.block = block

  return {
    block,
    inputError,
  }
}

/** DeepSeek 偶尔把工具调用写成 DSML 标记文本（而不是 tool_use 块），这里把标记从正文摘出并解析成真正的调用。 */
const DSML_MARKS = ['<｜DSML｜', '<|DSML|']
const DSML_CLOSE_CALLS = /<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*calls\s*>/i
const DSML_INVOKE =
  /<\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s+name="([^"]*)"\s*>([\s\S]*?)<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*invoke\s*>/gi
const DSML_PARAMETER =
  /<\s*[｜|]\s*DSML\s*[｜|]\s*parameter\s+name="([^"]*)"(?:\s+string="(true|false)")?\s*>([\s\S]*?)<\s*\/\s*[｜|]\s*DSML\s*[｜|]\s*parameter\s*>/gi

const createTextSanitizer = (collected) => ({
  pending: '',
  markup: '',
  inMarkup: false,
  collected,
})

const partialMarkLength = (text) => {
  for (let length = Math.min(text.length, 11); length > 0; length -= 1) {
    const tail = text.slice(-length)
    if (DSML_MARKS.some((mark) => mark.startsWith(tail))) {
      return length
    }
  }
  return 0
}

/** 逐段过滤正文：DSML 标记不进入回答，完整块收进 collected，稍后解析成工具调用。 */
const sanitizeText = (sanitizer, chunk) => {
  if (!chunk) {
    return ''
  }
  let buffer = sanitizer.pending + chunk
  let visible = ''
  for (;;) {
    if (sanitizer.inMarkup) {
      const close = DSML_CLOSE_CALLS.exec(buffer)
      if (!close) {
        sanitizer.markup += buffer
        buffer = ''
        break
      }
      sanitizer.markup += buffer.slice(0, close.index + close[0].length)
      buffer = buffer.slice(close.index + close[0].length)
      sanitizer.collected.push(sanitizer.markup)
      sanitizer.markup = ''
      sanitizer.inMarkup = false
      continue
    }
    const index = DSML_MARKS.reduce((best, mark) => {
      const found = buffer.indexOf(mark)
      return found >= 0 && (best < 0 || found < best) ? found : best
    }, -1)
    if (index < 0) {
      const hold = partialMarkLength(buffer)
      visible += buffer.slice(0, buffer.length - hold)
      buffer = buffer.slice(buffer.length - hold)
      break
    }
    visible += buffer.slice(0, index)
    buffer = buffer.slice(index)
    sanitizer.markup = ''
    sanitizer.inMarkup = true
  }
  sanitizer.pending = buffer
  return visible
}

/** 文本块结束时收尾：未闭合的标记块整体丢弃，普通尾部继续作为正文返回。 */
const flushTextSanitizer = (sanitizer) => {
  const rest = sanitizer.pending + sanitizer.markup
  sanitizer.pending = ''
  sanitizer.markup = ''
  if (sanitizer.inMarkup) {
    sanitizer.inMarkup = false
    if (rest.includes('DSML')) {
      sanitizer.collected.push(rest)
      return ''
    }
  }
  return rest
}

const parseDsmlInput = (raw, isString) => {
  const value = raw.trim()
  if (isString === 'true') {
    return value
  }
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** 把摘出的 DSML 文本还原成 { name, input } 调用列表；无法识别时返回空数组。 */
const parseDsmlCalls = (markup) => {
  const calls = []
  if (typeof markup !== 'string' || !markup) {
    return calls
  }
  for (const invoke of markup.matchAll(DSML_INVOKE)) {
    const name = (invoke[1] ?? '').trim()
    if (!name) {
      continue
    }
    const input = {}
    for (const parameter of (invoke[2] ?? '').matchAll(DSML_PARAMETER)) {
      const key = (parameter[1] ?? '').trim()
      if (key) {
        input[key] = parseDsmlInput(parameter[3] ?? '', parameter[2])
      }
    }
    calls.push({ name, input })
  }
  return calls
}

function assistantBlocks(blockStates) {
  return [...blockStates.values()]
    .sort((left, right) => left.index - right.index)
    .map((state) => state.block)
}

function toolErrorResult(toolUse, message) {
  return {
    type: 'tool_result',
    tool_use_id: toolUse.block.id,
    is_error: true,
    content: [{ type: 'text', text: String(message).slice(0, MAX_TOOL_ERROR_CHARS) }],
  }
}

function serializeMcpContentBlock(block) {
  if (!isRecord(block)) {
    return { type: 'text', text: JSON.stringify(block) }
  }
  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text }
  }
  if (
    block.type === 'image' &&
    typeof block.data === 'string' &&
    IMAGE_MEDIA_TYPES.has(block.mimeType)
  ) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: block.mimeType, data: block.data },
    }
  }
  if (block.type === 'resource' && isRecord(block.resource)) {
    if (typeof block.resource.text === 'string') {
      return {
        type: 'text',
        text: `Resource ${String(block.resource.uri ?? '')}:\n${block.resource.text}`,
      }
    }
    return {
      type: 'text',
      text: JSON.stringify({
        type: block.type,
        uri: block.resource.uri,
        mimeType: block.resource.mimeType,
      }),
    }
  }
  // Audio and future MCP content types are not Messages content blocks; preserve their
  // available metadata as data instead of pretending they are a model-generated answer.
  return { type: 'text', text: JSON.stringify(block) }
}

function toolResultContent(result) {
  const content = Array.isArray(result?.content) ? result.content.map(serializeMcpContentBlock) : []
  if (isPlainObject(result?.structuredContent)) {
    content.push({
      type: 'text',
      text: `structuredContent: ${JSON.stringify(result.structuredContent)}`,
    })
  }
  return content
}

function toolResultBlock(toolUse, result) {
  return {
    type: 'tool_result',
    tool_use_id: toolUse.block.id,
    ...(result?.isError === true ? { is_error: true } : {}),
    content: toolResultContent(result),
  }
}

async function writeRaw(raw, text, signal) {
  if (!raw.writable) {
    throw new Error('Client connection is closed.')
  }
  if (raw.write(text)) {
    return
  }

  await new Promise((resolve, reject) => {
    const cleanup = () => {
      raw.removeListener('drain', onDrain)
      raw.removeListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('Client connection is closed.'))
    }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason ?? new Error('DeepSeek request aborted.'))
    }
    raw.once('drain', onDrain)
    raw.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function encodeSseFrame(eventName, data) {
  const lines = []
  if (eventName && eventName !== 'message') {
    lines.push(`event: ${eventName}`)
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data)
  for (const line of text.split(/\r\n|\r|\n/)) {
    lines.push(`data: ${line}`)
  }
  return `${lines.join('\n')}\n\n`
}

async function writeSseFrame(raw, eventName, data, signal) {
  await writeRaw(raw, encodeSseFrame(eventName, data), signal)
}

function beginBrowserStream(reply, upstream) {
  const requestId = upstream.headers.get('x-ds-request-id')
  reply.hijack()
  reply.raw.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...(requestId ? { 'x-ds-request-id': requestId } : {}),
  })
}

async function openDeepSeekStream(apiKey, body, signal) {
  const hasFiles = body.messages?.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block) => block?.type === 'image' || block?.type === 'document')
  )
  const response = await fetch(`${API_ORIGIN}/anthropic/v1/messages`, {
    method: 'POST',
    headers: deepseekHeaders(apiKey, {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...(hasFiles ? { 'anthropic-beta': FILES_BETA } : {}),
    }),
    body: JSON.stringify({ ...body, stream: true }),
    signal,
  })
  if (!response.ok || !response.body) {
    const errorText = await response.text().catch(() => '')
    return {
      error: {
        status: response.status || 502,
        message:
          errorText ||
          (response.body ? 'DeepSeek request failed.' : 'DeepSeek returned an empty stream.'),
      },
    }
  }
  return { response }
}

async function sendPreStreamError(reply, status, message, code) {
  reply.code(status).type('application/json').send({ error: { message, code } })
}

async function sendStreamError(reply, message, signal) {
  if (signal?.aborted) {
    if (reply.raw.writable) {
      reply.raw.end()
    }
    return
  }
  if (!reply.raw.writable) {
    return
  }
  const safeMessage = String(message).slice(0, MAX_ERROR_EVENT_CHARS)
  try {
    await writeSseFrame(reply.raw, 'error', {
      type: 'error',
      error: { type: 'api_error', message: safeMessage },
    })
  } catch {
    // The browser may disconnect while the error is being sent.
  }
  if (reply.raw.writable) {
    reply.raw.end()
  }
}

async function streamOneRound({
  openStream,
  body,
  signal,
  reply,
  onEvent,
  startBrowserStream,
  includeTools,
  usageTotals,
}) {
  const opened = await openStream(body, signal)
  if (opened.error) {
    return { error: opened.error }
  }
  const upstream = opened.response
  if (startBrowserStream()) {
    beginBrowserStream(reply, upstream)
  }

  const blockStates = new Map()
  const dsmlBlocks = []
  let stopReason
  let receivedMessageStop = false
  let apiError

  try {
    for await (const frame of readSseEvents(upstream.body, signal)) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error('DeepSeek request aborted.')
      }

      let event
      try {
        event = JSON.parse(frame.data)
      } catch {
        await writeSseFrame(reply.raw, frame.event, frame.data, signal)
        continue
      }
      callMetrics(onEvent, event)

      if (frame.event === 'error' || event.type === 'error' || (event.error && !event.type)) {
        await writeSseFrame(reply.raw, frame.event, event, signal)
        apiError = event.error?.message ?? 'DeepSeek streaming request failed.'
        break
      }

      switch (event.type) {
        case 'content_block_start': {
          if (!Number.isSafeInteger(event.index) || !isRecord(event.content_block)) {
            await writeSseFrame(reply.raw, frame.event, event, signal)
            break
          }
          const block = { ...event.content_block }
          const state = {
            index: event.index,
            block,
            partialJson: '',
            suppressed: block.type === 'tool_use',
            inputError: undefined,
          }
          blockStates.set(event.index, state)
          if (block.type === 'tool_use') {
            if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string') {
              state.inputError = 'The model returned an invalid MCP tool call.'
            }
          } else {
            await writeSseFrame(reply.raw, frame.event, event, signal)
          }
          break
        }
        case 'content_block_delta': {
          const state = blockStates.get(event.index)
          if (state && isRecord(event.delta)) {
            if (state.block.type === 'tool_use' && event.delta.type === 'input_json_delta') {
              if (typeof event.delta.partial_json === 'string') {
                state.partialJson += event.delta.partial_json
              } else {
                state.inputError = 'The model returned invalid JSON for this MCP tool.'
              }
            } else if (state.block.type === 'text' && event.delta.type === 'text_delta') {
              state.sanitizer ??= createTextSanitizer(dsmlBlocks)
              const text = sanitizeText(state.sanitizer, event.delta.text)
              if (!text) {
                break
              }
              event = { ...event, delta: { ...event.delta, text } }
              appendBlockDelta(state.block, event.delta)
            } else {
              appendBlockDelta(state.block, event.delta)
            }
            if (state.suppressed) {
              break
            }
          }
          await writeSseFrame(reply.raw, frame.event, event, signal)
          break
        }
        case 'content_block_stop': {
          const state = blockStates.get(event.index)
          if (state?.block.type === 'tool_use') {
            const toolUse = finalizeToolUse(state)
            toolUse.inputError ??= state.inputError
            if (typeof toolUse.block.id !== 'string' || !toolUse.block.id) {
              apiError = 'The model returned an MCP tool call without a valid ID.'
              break
            }
          } else {
            if (state?.block.type === 'text' && state.sanitizer) {
              const rest = flushTextSanitizer(state.sanitizer)
              if (rest) {
                appendBlockDelta(state.block, { type: 'text_delta', text: rest })
                await writeSseFrame(
                  reply.raw,
                  'message',
                  {
                    type: 'content_block_delta',
                    index: event.index,
                    delta: { type: 'text_delta', text: rest },
                  },
                  signal
                )
              }
            }
            await writeSseFrame(reply.raw, frame.event, event, signal)
          }
          break
        }
        case 'message_delta':
          stopReason = event.delta?.stop_reason
          // 工具循环里每一轮都是一次完整请求；最终回答回传整轮累计用量，
          // 浏览器才能像 DSH 一样显示这一轮真实消耗。
          if (event.usage && usageTotals) {
            addUsageTotals(usageTotals, event.usage)
            if (stopReason !== 'tool_use') {
              event = { ...event, usage: { ...usageTotals } }
            }
          }
          // Internal client-tool turns are not displayed as completed answers.
          if (stopReason !== 'tool_use') {
            await writeSseFrame(reply.raw, frame.event, event, signal)
          }
          break
        case 'message_stop': {
          receivedMessageStop = true
          const hasToolUse = [...blockStates.values()].some(
            (state) => state.block.type === 'tool_use'
          )
          if (stopReason !== 'tool_use' || !hasToolUse) {
            await writeSseFrame(reply.raw, frame.event, event, signal)
          }
          break
        }
        default:
          await writeSseFrame(reply.raw, frame.event, event, signal)
          break
      }

      if (apiError || receivedMessageStop) {
        break
      }
    }
  } finally {
    if (signal?.aborted) {
      await upstream.body.cancel(signal.reason).catch(() => {})
    }
  }

  if (apiError) {
    return { error: { status: 502, message: String(apiError) } }
  }
  if (!receivedMessageStop) {
    return { error: { status: 502, message: 'DeepSeek stream ended before message_stop.' } }
  }

  const toolStates = [...blockStates.values()].filter((state) => state.block.type === 'tool_use')
  const roundToolUses = toolStates.map((state) => {
    const toolUse = finalizeToolUse(state)
    toolUse.inputError ??= state.inputError
    return toolUse
  })
  const blocks = assistantBlocks(blockStates)
  if (roundToolUses.some((toolUse) => typeof toolUse.block.id !== 'string' || !toolUse.block.id)) {
    return {
      error: { status: 502, message: 'The model returned an MCP tool call without a valid ID.' },
    }
  }

  // 模型把调用写成 DSML 文本时，按真正的工具调用继续这一轮，而不是把标记当成回答。
  const dsmlToolUses = dsmlBlocks.flatMap(parseDsmlCalls).map((call) => ({
    block: { type: 'tool_use', id: `dsml_${randomUUID()}`, name: call.name, input: call.input },
  }))
  if ((stopReason === 'tool_use' && roundToolUses.length > 0) || dsmlToolUses.length > 0) {
    const content =
      dsmlToolUses.length > 0
        ? blocks.filter((block) => block.type !== 'text' || (block.text ?? '').trim())
        : blocks
    return {
      toolUseRound: true,
      assistantContent: [...content, ...dsmlToolUses.map((toolUse) => toolUse.block)],
      toolUses: [...roundToolUses, ...dsmlToolUses],
      includeTools,
    }
  }

  return { completed: true, stopReason }
}

async function runToolCalls({
  userId,
  toolUses,
  qualifiedNames,
  builtinByName,
  builtinRunner,
  signal,
  mayExecute,
  maxToolRounds,
  onToolTime,
}) {
  const results = []
  /** 只统计真正的工具执行时间，跳过被预算或权限挡下的调用。 */
  const measureTool = async (run) => {
    const startedAt = performance.now()
    try {
      return await run()
    } finally {
      if (typeof onToolTime === 'function') {
        onToolTime(Math.max(0, Math.round(performance.now() - startedAt)))
      }
    }
  }
  for (const toolUse of toolUses) {
    if (toolUse.inputError) {
      results.push({ ...toolErrorResult(toolUse, toolUse.inputError), error: toolUse.inputError })
      continue
    }

    const builtin = builtinByName?.get(toolUse.block.name)
    if (builtin) {
      if (!mayExecute) {
        const message = `The maximum of ${maxToolRounds} tool rounds was reached. No additional tool was executed.`
        results.push({ ...toolErrorResult(toolUse, message), error: message })
        continue
      }
      if (signal?.aborted) {
        throw signal.reason ?? new Error('Tool call aborted.')
      }
      try {
        const output = await measureTool(() =>
          builtinRunner(toolUse.block.name, toolUse.block.input ?? {}, signal)
        )
        if (!output || typeof output.text !== 'string') {
          throw new Error('The built-in tool returned no content.')
        }
        results.push({
          type: 'tool_result',
          tool_use_id: toolUse.block.id,
          content: [{ type: 'text', text: output.text.slice(0, MAX_TOOL_RESULT_CHARS) }],
          display: output.display,
          backend: output.backend,
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : 'The built-in tool failed.'
        results.push({ ...toolErrorResult(toolUse, message), error: message })
      }
      continue
    }

    const qualifiedName = qualifiedNames.get(toolUse.block.name)
    if (!qualifiedName) {
      const message =
        'This tool is not enabled or is not available for this request. No tool was executed.'
      results.push({ ...toolErrorResult(toolUse, message), error: message })
      continue
    }
    if (!mayExecute) {
      const message = `The maximum of ${maxToolRounds} tool rounds was reached. No additional tool was executed.`
      results.push({ ...toolErrorResult(toolUse, message), error: message })
      continue
    }
    if (signal?.aborted) {
      throw signal.reason ?? new Error('MCP tool call aborted.')
    }

    try {
      const result = await measureTool(() =>
        callMcpTool(userId, qualifiedName, toolUse.block.input, signal)
      )
      results.push(toolResultBlock(toolUse, result))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The MCP tool call failed.'
      results.push({ ...toolErrorResult(toolUse, message), error: message })
    }
  }
  return results
}

const writeActivityBlock = (reply, index, contentBlock, signal) =>
  writeSseFrame(
    reply.raw,
    'message',
    { type: 'content_block_start', index, content_block: contentBlock },
    signal
  ).then(() => writeSseFrame(reply.raw, 'message', { type: 'content_block_stop', index }, signal))

/**
 * 把内置联网工具与 MCP 工具的执行结果显示给浏览器：
 * 内置工具合成 DeepSeek 的 server_tool_use / web_search_tool_result / web_fetch_tool_result 块，
 * 复用现有的来源卡片与历史展示，不影响模型上下文。
 */
async function writeToolActivityBlocks({
  reply,
  toolUses,
  toolResults,
  qualifiedNames,
  tools,
  builtinByName,
  signal,
  firstIndex,
}) {
  const byQualifiedName = new Map(tools.map((tool) => [tool.qualifiedName, tool]))
  let index = firstIndex
  for (let position = 0; position < toolUses.length; position += 1) {
    const toolUse = toolUses[position]
    const result = toolResults[position]
    const builtin = builtinByName?.get(toolUse.block.name)
    if (builtin) {
      const input = toolUse.block.input ?? {}
      if (toolUse.block.name === 'web_search') {
        const queries = typeof input.query === 'string' && input.query ? [input.query] : []
        await writeActivityBlock(
          reply,
          index++,
          {
            type: 'server_tool_use',
            id: toolUse.block.id,
            name: 'deepseek_web_search',
            input: { action: 'search', queries },
            caller: { type: 'direct' },
            kind: 'search',
            backend: result?.backend ?? 'deepseek',
          },
          signal
        )
        const content = result?.error
          ? [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }]
          : (result?.display?.results ?? []).map((item) => ({
              type: 'web_search_result',
              title: item.title ?? '',
              url: item.url ?? '',
              snippet: item.snippet ?? '',
              site_name: item.site_name ?? null,
              site_icon: item.site_icon ?? null,
              page_age: item.page_age ?? null,
              encrypted_content: '',
            }))
        await writeActivityBlock(
          reply,
          index++,
          {
            type: 'web_search_tool_result',
            tool_use_id: toolUse.block.id,
            content,
            kind: 'search',
            backend: result?.backend ?? 'deepseek',
            // 该结果由服务端按 [n] 编号，前端据此把正文里的 [n] 映射为来源引用。
            numbered: true,
          },
          signal
        )
      } else if (toolUse.block.name === 'read_url') {
        await writeActivityBlock(
          reply,
          index++,
          {
            type: 'server_tool_use',
            id: toolUse.block.id,
            name: 'deepseek_read_url',
            input: { action: 'read_link', url: input.url },
            caller: { type: 'direct' },
            kind: 'read_link',
            backend: result?.backend ?? 'deepseek',
          },
          signal
        )
        const content = result?.error
          ? { type: 'web_fetch_tool_result_error', error_code: 'unavailable' }
          : {
              type: 'web_fetch_result',
              url: result?.display?.url ?? input.url,
              content: {
                type: 'document',
                source: { type: 'text', media_type: 'text/plain', data: '' },
                title: result?.display?.title ?? null,
              },
              published_at: null,
            }
        await writeActivityBlock(
          reply,
          index++,
          {
            type: 'web_fetch_tool_result',
            tool_use_id: toolUse.block.id,
            content,
            kind: 'read_link',
          },
          signal
        )
      } else {
        await writeActivityBlock(
          reply,
          index++,
          {
            type: 'mcp_tool_activity',
            id: toolUse.block.id,
            serverName: builtin?.serverName || 'Built-in tool',
            toolName: toolUse.block.name,
            status: result?.error ? 'error' : 'done',
          },
          signal
        )
      }
      continue
    }

    const qualifiedName = qualifiedNames.get(toolUse.block.name)
    const metadata = qualifiedName ? byQualifiedName.get(qualifiedName) : undefined
    await writeActivityBlock(
      reply,
      index++,
      {
        type: 'mcp_tool_activity',
        id: toolUse.block.id,
        serverName: metadata?.serverName ?? metadata?.serverId ?? 'MCP server',
        toolName: metadata?.name ?? qualifiedName ?? toolUse.block.name,
        status: result?.is_error === true ? 'error' : 'done',
      },
      signal
    )
  }
  return index
}

/**
 * Streams a DeepSeek Messages request with enabled MCP tools and a bounded client-tool loop.
 *
 * DeepSeek server-side tools and normal thinking/text/citation events are forwarded unchanged.
 * Internal MCP tool blocks and intermediate tool-use message_stop events are withheld from the
 * browser; only the final model response emits message_stop. MCP errors are returned to the model
 * as paired is_error tool_result blocks so it can recover without fabricated answer content.
 *
 * @param {object} options
 * @param {string} options.apiKey - DeepSeek API key.
 * @param {object} options.body - Anthropic-compatible Messages request body.
 * @param {AbortSignal} [options.signal] - Cancellation signal for fetches and MCP calls.
 * @param {import('fastify').FastifyReply} options.reply - Fastify reply to stream to.
 * @param {string} options.userId - Authenticated user whose enabled MCP tools may be used.
 * @param {(event: object) => void} [options.onEvent] - Best-effort callback for every parsed DeepSeek SSE event, including internal tool rounds.
 * @param {(durationMs: number) => void} [options.onToolTime] - Best-effort callback with each tool execution's wall time.
 * @param {(requestBody: object) => void} [options.onContext] - Best-effort callback with each upstream request body, for context-size accounting.
 * @param {number} [options.maxToolRounds] - Tool rounds allowed for this answer; defaults to the user setting or deployment default.
 * @returns {Promise<{status: 'completed' | 'aborted' | 'error'}>}
 */
export async function streamDeepSeekWithMcp({
  apiKey,
  body,
  signal,
  reply,
  userId,
  onEvent,
  onToolTime,
  onContext,
  openStream,
  builtinTools = [],
  builtinRunner = null,
  maxToolRounds,
}) {
  if (signal?.aborted) {
    return { status: 'aborted' }
  }
  const toolRoundLimit = readToolRoundLimit(maxToolRounds)

  const open =
    openStream ??
    ((requestBody, requestSignal) => openDeepSeekStream(apiKey, requestBody, requestSignal))

  let mcpTools
  try {
    mcpTools = await listMcpTools(userId, true)
  } catch (error) {
    if (signal?.aborted) {
      return { status: 'aborted' }
    }
    await sendPreStreamError(
      reply,
      502,
      error instanceof Error
        ? `MCP tool discovery failed: ${error.message}`
        : 'MCP tool discovery failed.',
      'mcp_tool_discovery_failed'
    )
    return { status: 'error' }
  }
  if (signal?.aborted) {
    return { status: 'aborted' }
  }

  const originalTools = Array.isArray(body?.tools) ? body.tools : []
  const builtinApiTools = builtinTools.map((tool) => ({
    name: tool.name,
    description: typeof tool.description === 'string' ? tool.description : '',
    input_schema: isPlainObject(tool.input_schema)
      ? tool.input_schema
      : { type: 'object', properties: {} },
  }))
  const { apiTools, qualifiedNames } = makeMcpToolBindings(mcpTools ?? [], [
    ...originalTools,
    ...builtinApiTools,
  ])
  const builtinByName = new Map(builtinTools.map((tool) => [tool.name, tool]))
  const addedTools = [...apiTools, ...builtinApiTools]

  const baseMessages = Array.isArray(body?.messages) ? body.messages : []
  const messages = [...baseMessages]
  let toolRounds = 0
  let recoveryAfterLimitUsed = false
  let includeTools = true
  let streamStarted = false
  let activityIndex = MCP_ACTIVITY_INDEX_START
  const usageTotals = {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
  }

  for (;;) {
    if (signal?.aborted) {
      if (streamStarted && reply.raw.writable) {
        reply.raw.end()
      }
      return { status: 'aborted' }
    }

    const requestBody = {
      ...body,
      messages,
      tools: includeTools ? [...originalTools, ...addedTools] : originalTools,
      stream: true,
    }
    if (typeof onContext === 'function') {
      try {
        onContext(requestBody)
      } catch {
        // Context accounting must not interrupt the stream.
      }
    }

    let round
    try {
      round = await streamOneRound({
        openStream: open,
        body: requestBody,
        signal,
        reply,
        onEvent,
        includeTools,
        usageTotals,
        startBrowserStream: () => {
          if (streamStarted) {
            return false
          }
          streamStarted = true
          return true
        },
      })
    } catch (error) {
      if (signal?.aborted) {
        if (streamStarted && reply.raw.writable) {
          reply.raw.end()
        }
        return { status: 'aborted' }
      }
      if (streamStarted) {
        await sendStreamError(
          reply,
          error instanceof Error ? error.message : 'Model request failed.',
          signal
        )
      } else {
        await sendPreStreamError(
          reply,
          502,
          error instanceof Error ? error.message : 'Model request failed.',
          'model_request_failed'
        )
      }
      return { status: 'error' }
    }

    if (round.error) {
      if (streamStarted) {
        await sendStreamError(reply, round.error.message, signal)
      } else {
        await sendPreStreamError(
          reply,
          round.error.status,
          round.error.message,
          'model_request_failed'
        )
      }
      return { status: 'error' }
    }

    if (!round.toolUseRound) {
      if (reply.raw.writable) {
        reply.raw.end()
      }
      return { status: 'completed' }
    }

    messages.push({ role: 'assistant', content: round.assistantContent })
    toolRounds += 1
    const mayExecute = toolRounds <= toolRoundLimit && includeTools
    let toolResults
    try {
      toolResults = await runToolCalls({
        userId,
        toolUses: round.toolUses,
        qualifiedNames,
        builtinByName,
        builtinRunner,
        signal,
        mayExecute,
        maxToolRounds: toolRoundLimit,
        onToolTime,
      })
    } catch (error) {
      if (signal?.aborted) {
        if (reply.raw.writable) {
          reply.raw.end()
        }
        return { status: 'aborted' }
      }
      toolResults = round.toolUses.map((toolUse) =>
        toolErrorResult(toolUse, error instanceof Error ? error.message : 'The tool call failed.')
      )
    }
    activityIndex = await writeToolActivityBlocks({
      reply,
      toolUses: round.toolUses,
      toolResults,
      qualifiedNames,
      tools: mcpTools ?? [],
      builtinByName,
      signal,
      firstIndex: activityIndex,
    })
    messages.push({ role: 'user', content: toolResults })

    if (toolRounds >= toolRoundLimit && includeTools) {
      includeTools = false
      // 工具预算用尽后必须继续给出正文回答，明确告诉模型不要用工具调用标记代替回答。
      messages.push({
        role: 'user',
        content: [
          {
            type: 'text',
            text: `The tool budget for this answer is exhausted (${toolRoundLimit} rounds). Do not call any tool and do not write tool-call markup. Answer now with the information already gathered.`,
          },
        ],
      })
    }
    if (!includeTools && !mayExecute) {
      // One bounded recovery request lets the model explain tool failures/limits. It cannot
      // execute more tools; if it asks again, return an error rather than inventing content.
      if (recoveryAfterLimitUsed) {
        await sendStreamError(reply, 'Tool round limit reached before a final answer.', signal)
        return { status: 'error' }
      }
      recoveryAfterLimitUsed = true
    }
  }
}
