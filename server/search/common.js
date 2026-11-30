/** 搜索工具结果的长度上限 */
export const MAX_PAGE_CHARS = 40_000
export const MAX_SNIPPET_CHARS = 1_500

export const truncate = (value, limit) => {
  const text = typeof value === 'string' ? value : ''
  return text.length > limit ? text.slice(0, limit) : text
}

export const isHttpUrl = (value) => {
  if (typeof value !== 'string') {
    return false
  }
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export const hostnameOf = (value) => {
  try {
    return new URL(value).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

export const combineSignal = (signal, timeoutMs) =>
  signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs)

/** 读取上游响应；错误时抛出带状态码的可读消息。 */
export const readJsonResponse = async (response, fallbackMessage) => {
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    let message = text
    try {
      const body = JSON.parse(text)
      message =
        body?.detail?.error ??
        (typeof body?.detail === 'string' ? body.detail : null) ??
        body?.error?.message ??
        body?.message ??
        text
    } catch {
      // 保持原始文本
    }
    const error = new Error(String(message || fallbackMessage).slice(0, 600))
    error.status = response.status
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(fallbackMessage)
  }
}
