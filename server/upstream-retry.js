/** 单次模型请求允许的额外重试次数；用户设置覆盖默认值。 */
export const REQUEST_RETRY_MIN = 0
export const REQUEST_RETRY_MAX = 5
export const REQUEST_RETRY_DEFAULT = 2

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529])
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
])
const RETRYABLE_TLS_CODES = /CERT|SELF_SIGNED/i
const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 8_000
const MAX_RETRY_AFTER_MS = 30_000
const RETRY_WAIT_BUDGET_MS = 30_000

export const normalizeRequestRetries = (value) =>
  Number.isInteger(value) && value >= REQUEST_RETRY_MIN && value <= REQUEST_RETRY_MAX
    ? value
    : null

export const isRetryableStatus = (status) => RETRYABLE_STATUS.has(status)

const errorCodes = (error) => {
  const codes = new Set()
  const visit = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 3) {
      return
    }
    if (typeof value.code === 'string') {
      codes.add(value.code)
    }
    if (Array.isArray(value.errors)) {
      for (const item of value.errors) {
        visit(item, depth + 1)
      }
    }
    if (value.cause) {
      visit(value.cause, depth + 1)
    }
  }
  visit(error)
  return codes
}

/** 只重试可能瞬时的网络错误；证书、URL 格式和请求取消不重试。 */
export const isRetryableNetworkError = (error) => {
  if (!error || typeof error !== 'object' || error.name === 'AbortError') {
    return false
  }
  if (error.name === 'TimeoutError') {
    return true
  }
  const codes = errorCodes(error)
  if ([...codes].some((code) => RETRYABLE_NETWORK_CODES.has(code))) {
    return true
  }
  if ([...codes].some((code) => RETRYABLE_TLS_CODES.test(code))) {
    return false
  }
  if (error instanceof TypeError) {
    const causeMessage = String(error.cause?.message ?? '')
    const message = `${String(error.message ?? '')} ${causeMessage}`
    return !/bad port|invalid url|redirect|scheme/i.test(message)
  }
  return false
}

/** 支持秒数和 HTTP 日期两种 Retry-After 格式。 */
export const parseRetryAfter = (value, now = Date.now()) => {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }
  const text = value.trim()
  if (/^\d+$/.test(text)) {
    return Number(text) * 1000
  }
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

const abortReason = (signal) =>
  signal?.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted.', 'AbortError')

const waitForRetry = (ms, signal) => {
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal))
  }
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const backoffDelay = (attempt, random) =>
  Math.min(MAX_DELAY_MS, Math.round(BASE_DELAY_MS * 2 ** attempt * (0.8 + random() * 0.4)))

const notifyRetry = (onRetry, info) => {
  try {
    onRetry?.(info)
  } catch {
    // 重试日志不能影响原请求。
  }
}

/**
 * 对一次上游 HTTP 请求做有限次数的重试，覆盖建立响应前的网络错误和可重试状态码。
 * 请求已返回 2xx 后，后续流中断不在本函数范围内处理。
 */
export async function fetchWithRetry({
  retries = REQUEST_RETRY_DEFAULT,
  signal,
  request,
  onRetry,
  sleep = waitForRetry,
  random = Math.random,
  now = Date.now,
}) {
  const maxRetries = normalizeRequestRetries(retries) ?? REQUEST_RETRY_DEFAULT
  let waits = 0
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) {
      throw abortReason(signal)
    }
    try {
      const response = await request()
      if (response.ok || !isRetryableStatus(response.status) || attempt >= maxRetries) {
        return response
      }
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'), now())
      const retryableAfter =
        retryAfter === null || retryAfter <= MAX_RETRY_AFTER_MS
      const waitMs = retryAfter === null ? backoffDelay(attempt, random) : retryAfter
      if (!retryableAfter || waits + waitMs > RETRY_WAIT_BUDGET_MS) {
        return response
      }
      await response.body?.cancel().catch(() => {})
      notifyRetry(onRetry, {
        retry: attempt + 1,
        retries: maxRetries,
        delayMs: waitMs,
        status: response.status,
      })
      waits += waitMs
      await sleep(waitMs, signal)
      if (signal?.aborted) {
        throw abortReason(signal)
      }
    } catch (error) {
      if (signal?.aborted) {
        throw abortReason(signal)
      }
      if (attempt >= maxRetries || !isRetryableNetworkError(error)) {
        throw error
      }
      const waitMs = backoffDelay(attempt, random)
      if (waits + waitMs > RETRY_WAIT_BUDGET_MS) {
        throw error
      }
      notifyRetry(onRetry, {
        retry: attempt + 1,
        retries: maxRetries,
        delayMs: waitMs,
        error,
      })
      waits += waitMs
      await sleep(waitMs, signal)
      if (signal?.aborted) {
        throw abortReason(signal)
      }
    }
  }
}

