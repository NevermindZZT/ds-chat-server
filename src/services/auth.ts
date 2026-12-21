import { clearBrowserToken } from './browserToken.js'
import { clearLocalHistory, reportStorageError } from './chat/db.js'

/**
 * 退出当前账号：通知服务端撤销 Bearer token 并清除 Cookie，
 * 同时删除浏览器里的登录凭据和会话缓存，然后重新载入到登录页。
 */
export async function signOut(): Promise<void> {
  const response = await fetch('/api/v1/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
  })
  // 会话已过期时服务端返回 401，本地仍应完成退出清理。
  if (!response.ok && response.status !== 401) {
    const text = await response.text().catch(() => '')
    let message = text || response.statusText
    try {
      const body = JSON.parse(text) as { error?: { message?: string } }
      message = body.error?.message ?? message
    } catch {
      // 保留原始响应作为错误信息。
    }
    throw new Error(message || `Sign out failed (${response.status})`)
  }
  clearBrowserToken()
  await clearLocalHistory().catch(reportStorageError('clear local history after sign out'))
  window.location.reload()
}
