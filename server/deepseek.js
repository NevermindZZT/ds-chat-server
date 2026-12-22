import { readSse } from './adapters/common.js'
import { fetchWithRetry } from './upstream-retry.js'

const API_ORIGIN = 'https://api.deepseek.com'
const FILES_BETA = 'files-api-2025-04-14'

const deepseekHeaders = (apiKey, extra = {}) => ({
  'x-api-key': apiKey,
  'anthropic-version': '2023-06-01',
  ...extra,
})

export async function verifyDeepSeekKey(apiKey, signal) {
  const response = await fetch(`${API_ORIGIN}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(body || `DeepSeek API returned ${response.status}`)
  }
}

export async function uploadDeepSeekFile(apiKey, file, purpose, signal) {
  const form = new FormData()
  if (purpose) {
    form.append('purpose', purpose)
  }
  form.append('file', new Blob([file.buffer], { type: file.mimetype }), file.filename)
  const response = await fetch(`${API_ORIGIN}/anthropic/v1/files`, {
    method: 'POST',
    headers: deepseekHeaders(apiKey, { 'anthropic-beta': FILES_BETA }),
    body: form,
    signal,
  })
  if (!response.ok) {
    throw new Error(await response.text().catch(() => `DeepSeek API returned ${response.status}`))
  }
  return response.json()
}

export async function deleteDeepSeekFile(apiKey, fileId, signal) {
  const response = await fetch(`${API_ORIGIN}/anthropic/v1/files/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: deepseekHeaders(apiKey, { 'anthropic-beta': FILES_BETA }),
    signal,
  })
  if (!response.ok) {
    throw new Error(await response.text().catch(() => `DeepSeek API returned ${response.status}`))
  }
}

export async function streamDeepSeekMessage({
  apiKey,
  body,
  signal,
  output,
  onEvent,
  retryCount,
  onRetry,
}) {
  const hasFiles = body.messages?.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )
  const upstream = await fetchWithRetry({
    retries: retryCount,
    signal,
    onRetry,
    request: () =>
      fetch(`${API_ORIGIN}/anthropic/v1/messages`, {
        method: 'POST',
        headers: deepseekHeaders(apiKey, {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(hasFiles ? { 'anthropic-beta': FILES_BETA } : {}),
        }),
        body: JSON.stringify({ ...body, stream: true }),
        signal,
      }),
  })
  if (!upstream.ok || !upstream.body) {
    const errorText = await upstream.text().catch(() => '')
    const message = errorText || 'DeepSeek request failed.'
    await output.preStreamError(upstream.status || 502, message)
    return { status: 'error', error: { status: upstream.status || 502, message } }
  }

  output.begin(upstream)
  let apiError
  try {
    for await (const frame of readSse(upstream.body)) {
      if (signal?.aborted) {
        break
      }
      let data = frame.data
      try {
        const parsed = JSON.parse(data)
        data = parsed
        if (typeof onEvent === 'function') {
          try {
            onEvent(parsed)
          } catch {
            // Metrics callbacks must not interrupt the stream.
          }
        }
        if (
          frame.event === 'error' ||
          parsed.type === 'error' ||
          (parsed.error && !parsed.type)
        ) {
          apiError = parsed.error?.message ?? 'DeepSeek streaming request failed.'
        }
      } catch {
        // Preserve malformed upstream frames for the browser; metrics are best-effort.
      }
      await output.write(frame.event, data, signal)
      if (apiError) {
        break
      }
    }
    output.end()
  } catch (error) {
    if (signal?.aborted) {
      return { status: 'aborted' }
    }
    const message = error instanceof Error ? error.message : 'DeepSeek stream failed.'
    await output.streamError(message, signal)
    return { status: 'error', error: { status: 502, message } }
  } finally {
    if (signal.aborted) {
      upstream.body.cancel(signal.reason).catch(() => {})
    }
  }
  if (apiError) {
    return { status: 'error', error: { status: 502, message: String(apiError) } }
  }
  return { status: signal.aborted ? 'aborted' : 'completed' }
}

export async function completeDeepSeekMessage(apiKey, body, signal) {
  const response = await fetch(`${API_ORIGIN}/anthropic/v1/messages`, {
    method: 'POST',
    headers: deepseekHeaders(apiKey, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...body, stream: false }),
    signal,
  })
  if (!response.ok) {
    throw new Error(await response.text().catch(() => `DeepSeek API returned ${response.status}`))
  }
  const result = await response.json()
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\\n')
    .trim()
}

export async function transcribeDeepSeek(apiKey, file, signal) {
  const form = new FormData()
  form.append('file', new Blob([file.buffer], { type: file.mimetype }), file.filename)
  const response = await fetch(`${API_ORIGIN}/v1/tools/asr`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
    signal,
  })
  if (!response.ok) {
    throw new Error(await response.text().catch(() => `DeepSeek API returned ${response.status}`))
  }
  return response.json()
}

export async function synthesizeDeepSeek(apiKey, body, signal) {
  const response = await fetch(`${API_ORIGIN}/v1/tools/tts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok || !response.body) {
    throw new Error(await response.text().catch(() => `DeepSeek API returned ${response.status}`))
  }
  return response.body
}
