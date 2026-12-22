import { randomUUID } from 'node:crypto'
import { apiEndpoint, assertSafeBaseUrl } from '../providers.js'
import { fetchWithRetry } from '../upstream-retry.js'
import {
  combineSignal,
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
      .map((part) => (part?.type === 'text' ? (part.text ?? '') : part?.type ? `[${part.type}]` : ''))
      .join('\n')
  }
  return typeof block?.content === 'string' ? block.content : ''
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
      name: tool.name,
      description: typeof tool.description === 'string' ? tool.description : '',
      parameters:
        tool.input_schema && typeof tool.input_schema === 'object'
          ? tool.input_schema
          : { type: 'object', properties: {} },
    }))

const reasoningConfig = (body, model) => {
  if (body?.thinking?.type === 'disabled' || body?.output_config?.effort === 'off') {
    return model.reasoning.includes('off') ? { effort: 'none' } : null
  }
  const effort = body?.output_config?.effort
  if (!effort || effort === 'off') {
    return null
  }
  return { effort: effort === 'max' ? 'high' : effort }
}

const toInput = async (body, { loadFile, model }) => {
  const input = []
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
          input.push({
            type: 'function_call_output',
            call_id: block.tool_use_id,
            output: toolResultText(block),
          })
        }
      }
      const content = []
      for (const block of blocks) {
        if (block?.type === 'text') {
          content.push({ type: 'input_text', text: block.text ?? '' })
        } else if (block?.type === 'image') {
          if (!model.vision) {
            throw new Error('The selected model does not accept images.')
          }
          if (
            block.source?.type === 'base64' &&
            typeof block.source.media_type === 'string' &&
            typeof block.source.data === 'string'
          ) {
            content.push({
              type: 'input_image',
              image_url: `data:${block.source.media_type};base64,${block.source.data}`,
            })
          } else {
            const file = await loadFile(block.source?.file_id)
            if (!file) {
              throw new Error('An attached image is no longer available.')
            }
            content.push({ type: 'input_image', image_url: dataUrl(file) })
          }
        } else if (block?.type === 'document') {
          if (!model.nativeDocuments) {
            throw new Error('The selected model does not accept document attachments.')
          }
          const file = await loadFile(block.source?.file_id)
          if (!file) {
            throw new Error('An attached document is no longer available.')
          }
          content.push({
            type: 'input_file',
            filename: file.filename,
            file_data: dataUrl(file),
          })
        }
      }
      if (content.length > 0) {
        if (reminder && content[0]?.type === 'input_text') {
          content[0] = { type: 'input_text', text: withReminder(content[0].text, reminder) }
        } else if (reminder) {
          content.unshift({ type: 'input_text', text: `[Context: ${reminder}]\n\n` })
        }
        input.push({ role: 'user', content })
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
      if (text) {
        input.push({ role: 'assistant', content: [{ type: 'output_text', text }] })
      }
      for (const block of blocks) {
        if (block?.type === 'tool_use') {
          input.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          })
        }
      }
    }
  }
  return input
}

const buildPayload = async (body, provider, model, stream) => {
  const input = await toInput(body, { loadFile: provider.loadFile, model })
  const tools = toTools(body.tools)
  const reasoning = reasoningConfig(body, model)
  return {
    model: model.id,
    input,
    ...(typeof body.system === 'string' && body.system.trim()
      ? { instructions: body.system }
      : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(body.max_tokens ? { max_output_tokens: body.max_tokens } : {}),
    store: false,
    stream,
  }
}

const responseText = (result) => {
  if (typeof result?.output_text === 'string') {
    return result.output_text
  }
  const parts = []
  for (const item of result?.output ?? []) {
    if (item?.type !== 'message') {
      continue
    }
    for (const part of item.content ?? []) {
      if (part?.type === 'output_text' && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
  }
  return parts.join('')
}

/** OpenAI Responses API 适配器 */
export const createResponsesAdapter = (provider, model, retryOptions = {}) => {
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
    return responseText(await response.json())
  }

  const translate = (upstream, titlePromise, messageId) =>
    (async function* () {
      let blockIndex = 0
      let current = null
      let usage = emptyUsage()
      let finishReason = null
      const items = new Map()

      const closeCurrent = () => {
        if (!current) {
          return null
        }
        const frame = sseFrame('message', { type: 'content_block_stop', index: current.index })
        current = null
        return frame
      }

      const openBlock = (type, itemId = null) => {
        const index = blockIndex
        blockIndex += 1
        current = { type, index, itemId }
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
          let event
          try {
            event = JSON.parse(frame.data)
          } catch {
            continue
          }
          const type = event.type ?? frame.event
          if (type === 'response.failed' || type === 'error') {
            yield sseFrame('error', {
              type: 'error',
              error: {
                type: 'api_error',
                message:
                  event.error?.message ?? event.response?.error?.message ?? 'The provider failed.',
              },
            })
            return
          }
          if (type === 'response.output_item.added') {
            const item = event.item
            if (item?.type === 'function_call') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              const index = blockIndex
              blockIndex += 1
              items.set(item.id ?? item.call_id, { index, type: 'function_call' })
              current = null
              yield sseFrame('message', {
                type: 'content_block_start',
                index,
                content_block: {
                  type: 'tool_use',
                  id: item.call_id ?? item.id ?? `tool_${index}`,
                  name: item.name ?? 'tool',
                  input: {},
                },
              })
            } else if (item?.type === 'message') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              items.set(item.id, { type: 'message' })
              yield openBlock('text', item.id)
            } else if (item?.type === 'reasoning') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              items.set(item.id, { type: 'reasoning' })
              yield openBlock('thinking', item.id)
            }
            continue
          }
          if (type === 'response.output_text.delta' && typeof event.delta === 'string') {
            if (current?.type !== 'text') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              yield openBlock('text', event.item_id)
            }
            yield sseFrame('message', {
              type: 'content_block_delta',
              index: current.index,
              delta: { type: 'text_delta', text: event.delta },
            })
            continue
          }
          if (
            (type === 'response.reasoning_summary_text.delta' ||
              type === 'response.reasoning_text.delta') &&
            typeof event.delta === 'string'
          ) {
            if (current?.type !== 'thinking') {
              const close = closeCurrent()
              if (close) {
                yield close
              }
              yield openBlock('thinking', event.item_id)
            }
            yield sseFrame('message', {
              type: 'content_block_delta',
              index: current.index,
              delta: { type: 'thinking_delta', thinking: event.delta },
            })
            continue
          }
          if (
            type === 'response.function_call_arguments.delta' &&
            typeof event.delta === 'string'
          ) {
            const state = items.get(event.item_id)
            if (state) {
              yield sseFrame('message', {
                type: 'content_block_delta',
                index: state.index,
                delta: { type: 'input_json_delta', partial_json: event.delta },
              })
            }
            continue
          }
          if (type === 'response.output_item.done') {
            const item = event.item
            const state = items.get(item?.id)
            if (state?.type === 'function_call') {
              state.closed = true
              yield sseFrame('message', { type: 'content_block_stop', index: state.index })
            } else if (current?.itemId === item?.id) {
              const close = closeCurrent()
              if (close) {
                yield close
              }
            }
            continue
          }
          if (type === 'response.completed') {
            const result = event.response
            if (result?.usage) {
              usage = normalizeUsage(result.usage)
            }
            const output = Array.isArray(result?.output) ? result.output : []
            if (output.some((item) => item?.type === 'function_call')) {
              finishReason = 'tool_calls'
            }
            continue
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
      for (const state of items.values()) {
        if (state.type === 'function_call' && !state.closed) {
          state.closed = true
          yield sseFrame('message', { type: 'content_block_stop', index: state.index })
        }
      }
      const title = titlePromise ? await titlePromise : null
      yield sseFrame('message', {
        type: 'message_delta',
        delta: {
          stop_reason: stopReason(finishReason ?? 'stop'),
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
        response: new Response(
          eventStream(translate(response, titlePromise, randomUUID())),
          {
            status: 200,
            headers: { 'content-type': 'text/event-stream; charset=utf-8' },
          }
        ),
      }
    } catch (error) {
      return {
        error: errorFromText(error instanceof Error ? error.message : String(error), 502),
      }
    }
  }

  return { openStream, complete }
}
