const STORAGE_KEY = 'dsh-chat-browser-token'

let token: string | null = null
let installed = false

/**
 * 有 token 时给同源 /api 请求补上 Authorization；没有就原样放行。
 * fetch 只替换一次，token 在调用时读取，登录后新拿到的 token 立刻生效。
 */
function installFetchWrapper() {
  if (installed || typeof window === 'undefined') {
    return
  }
  installed = true
  const originalFetch = window.fetch.bind(window)
  window.fetch = (input, init) => {
    if (!token) {
      return originalFetch(input, init)
    }
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) {
      return originalFetch(input, init)
    }
    const headers = new Headers(init?.headers)
    if (!headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    return originalFetch(input, { ...init, headers })
  }
}

/** 保存 Bearer token 并开始携带它；登录时 Cookie 没能写入的兜底路径。 */
export function setBrowserToken(value: string) {
  token = value
  try {
    sessionStorage.setItem(STORAGE_KEY, value)
  } catch {
    // 隐私模式可能禁用 sessionStorage，token 仍在本页内存里生效。
  }
  installFetchWrapper()
}

export function clearBrowserToken() {
  token = null
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // 同上。
  }
}

/**
 * DSH 嵌入 iframe 时，跨站 Cookie 可能被浏览器拦截。Host 会签发一个短期
 * Bearer token，通过 URL fragment 传入；随后所有同源 /api 请求自动携带它。
 * fragment 不会发送给服务器，也不会出现在 Referer 中，读取后立即从地址栏移除。
 */
export function initBrowserToken() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''))
  const fromHash = hash.get('dshToken')
  if (fromHash) {
    setBrowserToken(fromHash)
    history.replaceState(null, '', `${location.pathname}${location.search}`)
    return
  }
  let stored: string | null = null
  try {
    stored = sessionStorage.getItem(STORAGE_KEY)
  } catch {
    stored = null
  }
  if (stored) {
    setBrowserToken(stored)
  }
}

export const hasBrowserToken = () => Boolean(token)
