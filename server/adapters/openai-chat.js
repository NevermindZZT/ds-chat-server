import { randomUUID } from 'node:crypto'
import { apiEndpoint, assertSafeBaseUrl } from '../providers.js'
import { fetchWithRetry } from '../upstream-retry.js'
import { combineSignal } from './common.js'
import {
  emptyUsage,
  errorFromText,
  eventStream,
  maybeTitle,
  normalizeUsage,
  readSse,
  sseFrame,
  stopReason,
  withReminder,
} from './common.js'

const NATIVE_TOOLS = new Set(['deepseek_web_search', 'deepseek_read_url'])

const dataUrl = (file) => `data:${file.mediaType};base64,${file.buffer.toString('base64')}`

const toolResultText = (block) => {
  if (Array.isArray(block?.content)) {
    return block.content
      .map((part) => {
        if (part?.type === 'text') {
          return part.text ?? ''
        }
        return part?.type ? `[${part.type}]` : ''
      })
      .join('\n')
  }
  return typeof block?.content === 'string' ? block.content : ''
}

const userContent = async (blocks, { loadFile, model }) => {
  const parts = []
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text ?? '' })
      continue
    }
      if (block.type === 'image') {
        if (!model.vision) {
          throw new Error('The selected model does not accept images.')
        }
        if (
          block.source?.type === 'base64' &&
          typeof block.source.media_type === 'string' &&
          typeof block.source.data === 'string'
        ) {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${block.source.media_type};base64,${block.source.data}`,
            },
          })
        } else {
          const file = await loadFile(block.source?.file_id)
          if (!file) {
            throw new Error('An attached image is no longer available.')
          }
          parts.push({ type: 'image_url', image_url: { url: dataUrl(file) } })
        }
      continue
    }
    if (block.type === 'document') {
      throw new Error('Chat Completions providers do not accept document attachments.')
    }
  }
  if (parts.every((part) => part.type === 'text')) {
    return parts.map((part) => part.text).join('\n')
  }
  return parts
}

const toMessages = async (body, options) => {
  const messages = []
  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system })
  }
  let reminder = ''
  for (const message of body.messages ?? []) {
    if (message?.role === 'latest_reminder') {
      reminder = typeof message.content === 'string' ? message.content : ''
      continue
    }
    if (message?.role === 'user') {
      const blocks =
        typeof message.content === 'string'
          ? [{ type: 'text', text: message.content }]
          : (message.content ?? [])
      for (const block of blocks) {
        if (block?.type === 'tool_result') {
          messages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: toolResultText(block),
          })
        }
      }
      const contentBlocks = blocks.filter(
        (block) => block?.type === 'text' || block?.type === 'image' || block?.type === 'document'
      )
      if (contentBlocks.length > 0) {
        const content = await userContent(contentBlocks, options)
        if (typeof content === 'string') {
          messages.push({ role: 'user', content: withReminder(content, reminder) })
        } else {
          messages.push({
            role: 'user',
            content: reminder
              ? [{ type: 'text', text: `[Context: ${reminder}]\n\n` }, ...content]
              : content,
          })
        }
      }
      reminder = ''
      continue
    }
    if (message?.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : []
      const text = blocks
        .filter((block) => block?.type === 'text')
        .map((block) => block.text ?? '')
        .join('')
      const toolCalls = blocks
        .filter((block) => block?.type === 'tool_use')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        }))
      if (!text && toolCalls.length === 0) {
        continue
      }
      const converted = { role: 'assistant', content: text || null }
      if (toolCalls.length > 0) {
        converted.tool_calls = toolCalls
      }
      messages.push(converted)
    }
  }
  return messages
}

const toTools = (tools) =>
  (Array.isArray(tools) ? tools : [])
    .filter(
      (tool) =>
        tool &&
        typeof tool.name === 'string' &&
        !NATIVE_TOOLS.has(tool.name) &&
        tool.name.length > 0
    )
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters:
          tool.input_schema && typeof tool.input_schema === 'object'
            ? tool.input_schema
            : { type: 'object', properties: {} },
      },
    }))

/**
 * 思考等级：主对话关闭思考时不发送该字段，避免严格的网关拒绝未知取值；
 * 标题这类辅助请求单独发送 none，让思考型模型把预算留给正文。
 */
const reasoningEffort = (body, model) => {
  const effort = body?.output_config?.effort
  if (!effort || effort === 'off' || body?.thinking?.type === 'disabled') {
    return body?.title?.enabled === true && model.reasoning.includes('off') ? 'none' : null
  }
  return effort === 'max' ? 'high' : effort
}

const buildPayload = async (body, provider, model, stream) => {
  const messages = await toMessages(body, {
    loadFile: provider.loadFile,
    model,
  })
  const tools = toTools(body.tools)
  const effort = reasoningEffort(body, model)
  return {
    model: model.id,
    messages,
    stream,
    ...(tools.length > 0 ? { tools } : {}),
    ...(effort ? { reasoning_effort: effort } : {}),
    ...(body.max_tokens ? { max_tokens: body.max_tokens } : {}),
  }
}

const chatText = (message) => {
  if (typeof message?.content === 'string') {
    return message.content
  }
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

/**
 * OpenAI Chat Completions 适配器：把 Anthropic 形状的请求转成 chat/completions，
 * 再把流式 chunk 转回 Anthropic 事件，供现有 MCP 工具循环与浏览器消费。
 */
export const createChatAdapter = (provider, model, retryOptions = {}) => {
  const endpoint = apiEndpoint(provider.baseUrl, provider.kind)
  const { retryCount, onRetry } = retryOptions
  const headers = {
    Authorization: `Bearer ${provider.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }

  const complete = async (body, signal) => {
    await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
    const payload = await buildPayload(body, provider, model, false)
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { ...headers, Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: combineSignal(signal, 120_000),
      redirect: 'error',
    })
    if (!response.ok) {
      throw new Error(errorFromText(await response.text().catch(() => ''), response.status).message)
    }
    const result = await response.json()
    return chatText(result?.choices?.[0]?.message)
  }

  const translate = (upstream, titlePromise) =>
    (async function* () {
      let blockIndex = 0
      let current = null
      let usage = emptyUsage()
      let finishReason = null
      const toolCalls = new Map()
      const messageId = randomUUID()

      const closeCurrent = () => {
        if (!current) {
          return null
        }
        const frame = sseFrame('message', { type: 'content_block_stop', index: current.index })
        current = null
        return frame
      }

      const openCurrent = (type) => {
        const index = blockIndex
        blockIndex += 1
        current = { type, index }
        return sseFrame('message', {
          type: 'content_block_start',
          index,
          content_block:
            type === 'text'
              ? { type: 'text', text: '' }
              : { type: 'thinking', thinking: '', signature: '' },
        })
      }

      yield sseFrame('message', {
        type: 'message_start',
        message: { id: messageId, model: model.id, usage: emptyUsage() },
      })

      try {
        for await (const frame of readSse(upstream.body)) {
          if (frame.data === '[DONE]') {
            break
          }
          let chunk
          try {
            chunk = JSON.parse(frame.data)
          } catch {
            continue
          }
          if (chunk?.error) {
            yield sseFrame('error', {
              type: 'error',
              error: {
                type: 'api_error',
                message: chunk.error.message ?? 'The provider returned an error.',
              },
            })
            return
          }
          if (chunk.usage) {
            usage = normalizeUsage(chunk.usage)
          }
          const choice = chunk.choices?.[0]
          if (!choice) {
            continue
          }
          const delta = choice.delta ?? {}
          const reasoning =
            typeof delta.reasoning_content === 'string'
              ? delta.reasoning_content
              : typeof delta.reasoning === 'string'
                ? delta.reasoning
                : ''
          if (reasoning) {
            if (current?.type !== 'thinking') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              yield openCurrent('thinking')
            }
            yield sseFrame('message', {
              type: 'content_block_delta',
              index: current.index,
              delta: { type: 'thinking_delta', thinking: reasoning },
            })
          }
          if (typeof delta.content === 'string' && delta.content) {
            if (current?.type !== 'text') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              yield openCurrent('text')
            }
            yield sseFrame('message', {
              type: 'content_block_delta',
              index: current.index,
              delta: { type: 'text_delta', text: delta.content },
            })
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const call of delta.tool_calls) {
              const index = Number.isInteger(call.index) ? call.index : 0
              const state = toolCalls.get(index) ?? {
                id: '',
                name: '',
                arguments: '',
              }
              if (typeof call.id === 'string' && call.id) {
                state.id = call.id
              }
              if (typeof call.function?.name === 'string' && call.function.name) {
                state.name = call.function.name
              }
              if (typeof call.function?.arguments === 'string') {
                state.arguments += call.function.arguments
              }
              toolCalls.set(index, state)
            }
          }
          if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
            finishReason = choice.finish_reason
          }
        }
      } catch (error) {
        yield sseFrame('error', {
          type: 'error',
          error: {
            type: 'api_error',
            message: error instanceof Error ? error.message : 'The provider stream failed.',
          },
        })
        return
      }

      const close = closeCurrent()
      if (close) {
        yield close
      }
      for (const [index, state] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
        const id = state.id || `tool_${messageId}_${index}`
        let input = {}
        if (state.arguments) {
          try {
            input = JSON.parse(state.arguments)
          } catch {
            input = {}
          }
        }
        const toolIndex = blockIndex
        blockIndex += 1
        yield sseFrame('message', {
          type: 'content_block_start',
          index: toolIndex,
          content_block: { type: 'tool_use', id, name: state.name || 'tool', input },
        })
        yield sseFrame('message', { type: 'content_block_stop', index: toolIndex })
      }

      const title = titlePromise ? await titlePromise : null
      const finalReason =
        finishReason ?? (toolCalls.size > 0 ? 'tool_calls' : 'stop')
      yield sseFrame('message', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason(finalReason),
          stop_sequence: null,
          ...(title ? { title } : {}),
        },
        usage,
      })
      yield sseFrame('message', { type: 'message_stop' })
    })()

  const openStream = async (body, signal) => {
    try {
      await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
      const payload = await buildPayload(body, provider, model, true)
      const titlePromise = maybeTitle(body, complete)
      const response = await fetchWithRetry({
        retries: retryCount,
        signal,
        onRetry,
        request: async () => {
          await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
          return fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: combineSignal(signal, 10 * 60_000),
            redirect: 'error',
          })
        },
      })
      if (!response.ok || !response.body) {
        return { error: errorFromText(await response.text().catch(() => ''), response.status) }
      }
      return {
        response: new Response(eventStream(translate(response, titlePromise)), {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        }),
      }
    } catch (error) {
      return {
        error: errorFromText(error instanceof Error ? error.message : String(error), 502),
      }
    }
  }

  return { openStream, complete }
}
