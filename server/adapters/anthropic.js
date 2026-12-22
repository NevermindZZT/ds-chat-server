import { apiEndpoint, assertSafeBaseUrl } from '../providers.js'
import { fetchWithRetry } from '../upstream-retry.js'
import {
  combineSignal,
  errorFromText,
  eventStream,
  maybeTitle,
  readSse,
  sseFrame,
  withReminder,
} from './common.js'

const NATIVE_TOOLS = new Set(['deepseek_web_search', 'deepseek_read_url'])

const dataBlock = (file) => ({
  type: 'base64',
  media_type: file.mediaType,
  data: file.buffer.toString('base64'),
})

const toMessages = async (body, { loadFile, model }) => {
  const messages = []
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
      const converted = []
      for (const block of blocks) {
        if (block?.type === 'text') {
          converted.push({ type: 'text', text: block.text ?? '' })
        } else if (block?.type === 'image' || block?.type === 'document') {
          if (block.type === 'image' && !model.vision) {
            throw new Error('The selected model does not accept images.')
          }
          if (block.type === 'document' && !model.nativeDocuments) {
            throw new Error('The selected model does not accept document attachments.')
          }
          if (
            block.source?.type === 'base64' &&
            typeof block.source.media_type === 'string' &&
            typeof block.source.data === 'string'
          ) {
            converted.push({
              type: block.type,
              source: {
                type: 'base64',
                media_type: block.source.media_type,
                data: block.source.data,
              },
            })
          } else {
            const file = await loadFile(block.source?.file_id)
            if (!file) {
              throw new Error('An attached file is no longer available.')
            }
            converted.push({ type: block.type, source: dataBlock(file) })
          }
        } else if (block?.type === 'tool_result') {
          converted.push({
            type: 'tool_result',
            tool_use_id: block.tool_use_id,
            ...(block.is_error === true ? { is_error: true } : {}),
            content: Array.isArray(block.content) ? block.content : [],
          })
        }
      }
      if (converted.length > 0) {
        if (reminder && converted[0].type === 'text') {
          converted[0] = { type: 'text', text: withReminder(converted[0].text, reminder) }
        } else if (reminder) {
          converted.unshift({ type: 'text', text: `[Context: ${reminder}]\n\n` })
        }
        messages.push({ role: 'user', content: converted })
      }
      reminder = ''
      continue
    }
    if (message?.role === 'assistant') {
      const blocks = (Array.isArray(message.content) ? message.content : []).filter(
        (block) =>
          block &&
          (block.type === 'text' || block.type === 'tool_use' || block.type === 'thinking')
      )
      if (blocks.length > 0) {
        messages.push({ role: 'assistant', content: blocks })
      }
    }
  }
  return messages
}

const thinkingConfig = (body, model, maxTokens) => {
  if (body?.thinking?.type === 'disabled' || body?.output_config?.effort === 'off') {
    return { type: 'disabled' }
  }
  const effort = body?.output_config?.effort
  if (!effort || effort === 'off' || !model.reasoning.includes(effort)) {
    return { type: 'disabled' }
  }
  const budgets = { low: 1024, high: 4096, max: 8192 }
  const budget = Math.max(1024, Math.min(budgets[effort] ?? 4096, maxTokens - 1024))
  return { type: 'enabled', budget_tokens: budget }
}

const buildPayload = async (body, provider, model) => {
  const messages = await toMessages(body, { loadFile: provider.loadFile, model })
  const maxTokens =
    Number.isInteger(body.max_tokens) && body.max_tokens > 0
      ? body.max_tokens
      : Math.min(model.maxTokens, 8192)
  const tools = (Array.isArray(body.tools) ? body.tools : []).filter(
    (tool) => tool && typeof tool.name === 'string' && !NATIVE_TOOLS.has(tool.name)
  )
  return {
    model: model.id,
    max_tokens: Math.max(1024, maxTokens),
    ...(typeof body.system === 'string' && body.system.trim() ? { system: body.system } : {}),
    messages,
    thinking: thinkingConfig(body, model, Math.max(1024, maxTokens)),
    ...(tools.length > 0 ? { tools } : {}),
    ...(body.stream === false ? {} : { stream: true }),
  }
}

const textFromContent = (content) =>
  (Array.isArray(content) ? content : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
    .trim()

/** Anthropic Messages 兼容供应商：请求转换后直接转发 SSE，仅补充标题。 */
export const createAnthropicAdapter = (provider, model, retryOptions = {}) => {
  const endpoint = apiEndpoint(provider.baseUrl, provider.kind)
  const { retryCount, onRetry } = retryOptions
  const headers = {
    'x-api-key': provider.apiKey,
    'anthropic-version': '2023-06-01',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }

  const complete = async (body, signal) => {
    await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
    const payload = await buildPayload(body, provider, model)
    payload.stream = false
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
    return textFromContent((await response.json())?.content)
  }

  const translate = (upstream, titlePromise) =>
    (async function* () {
      let startUsage = null
      for await (const frame of readSse(upstream.body)) {
        let event
        try {
          event = JSON.parse(frame.data)
        } catch {
          continue
        }
        if (event?.type === 'message_start' && event.message?.usage) {
          startUsage = { ...event.message.usage }
        }
        if (event?.type === 'message_delta') {
          // Anthropic 的 message_delta.usage 只带输出 token；补齐输入与缓存用量，
          // 避免浏览器端把整轮用量记成 0。
          if (startUsage) {
            event.usage = { ...startUsage, ...(event.usage ?? {}) }
          }
          const title = titlePromise ? await titlePromise : null
          if (title) {
            event.delta = { ...(event.delta ?? {}), title }
          }
        }
        yield sseFrame(frame.event === 'message' ? 'message' : frame.event, event)
      }
    })()

  const openStream = async (body, signal) => {
    try {
      await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
      const payload = await buildPayload(body, provider, model)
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
