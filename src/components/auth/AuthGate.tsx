import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { loadUserPreferences, setApiKey, setGenuiAvailable } from '../../services/settings.js'
import { setBrowserToken } from '../../services/browserToken.js'
import { WhaleMark } from '../base/WhaleMark.js'
import styles from './AuthGate.module.css'

type User = { id: string; username: string; mustChangePassword: boolean }
type Phase = 'loading' | 'login' | 'password' | 'ready' | 'unavailable'

const chinese =
  typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')
const text = (zh: string, en: string) => (chinese ? zh : en)

/** 登录后立刻确认浏览器是否真的保存了会话 Cookie。 */
async function sessionCookieAccepted() {
  try {
    const response = await fetch('/api/v1/auth/me', { credentials: 'same-origin' })
    if (!response.ok) {
      return false
    }
    const result = await response.json()
    return Boolean(result.authenticated)
  } catch {
    return false
  }
}

const embedded = () => {
  try {
    return window.top !== window.self
  } catch {
    return true
  }
}

/** Cookie 不可用时按场景给出可执行的下一步，避免只看到一句 401。 */
const sessionUnavailable = () =>
  embedded()
    ? text(
        '登录成功，但浏览器拦下了这个内嵌页面的会话（401）。请在新标签页打开站点，或在 DSH 插件里重新配对。',
        'Signed in, but the browser blocked the session for this embedded page (401). Open the site in a new tab, or re-pair the DSH plugin.'
      )
    : text(
        '登录成功，但浏览器没有保存会话 Cookie（401）。请用当前地址直接访问站点，检查反向代理是否转发了 Set-Cookie，或把 COOKIE_SECURE 设为 false 后重启服务。',
        'Signed in, but the browser did not store the session cookie (401). Check that the reverse proxy forwards Set-Cookie, or set COOKIE_SECURE=false and restart the server.'
      )

async function loadServerSettings() {
  const response = await fetch('/api/v1/settings', { credentials: 'same-origin' })
  if (!response.ok) {
    throw new Error(`Settings request failed (${response.status})`)
  }
  const value = await response.json()
  setApiKey(value.apiKeyConfigured ? 'configured' : null)
  if (typeof value.genuiAvailable === 'boolean') {
    setGenuiAvailable(value.genuiAvailable)
  }
}

export const AuthGate = ({ children }: { children: ReactNode }) => {
  const [phase, setPhase] = useState<Phase>('loading')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [user, setUser] = useState<User | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const check = async () => {
    setPhase('loading')
    setError('')
    try {
      const response = await fetch('/api/v1/auth/me', { credentials: 'same-origin' })
      if (!response.ok) {
        throw new Error(`Sign-in check failed (${response.status})`)
      }
      const result = await response.json()
      if (!result.authenticated) {
        setPhase('login')
        return
      }
      setUser(result.user)
      if (result.user.mustChangePassword) {
        setPhase('password')
        return
      }
      await loadServerSettings()
      await loadUserPreferences(result.user)
      setPhase('ready')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setPhase('unavailable')
    }
  }

  useEffect(() => {
    void check()
  }, [])

  const submitLogin = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/v1/auth/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error?.message ?? `Sign-in failed (${response.status})`)
      }
      setUser(result.user)
      // 浏览器可能根本存不下 Cookie：跨站 iframe、阻止第三方 Cookie、代理丢弃 Set-Cookie，
      // 或者 HTTP 下发了 Secure Cookie。登录接口同时给了短期 token，这里确认 Cookie 没生效就改用它。
      if (!(await sessionCookieAccepted()) && typeof result.browserToken?.token === 'string') {
        setBrowserToken(result.browserToken.token)
      }
      if (result.user.mustChangePassword) {
        setPhase('password')
      } else {
        try {
          await loadServerSettings()
          await loadUserPreferences(result.user)
        } catch (reason) {
          if (String(reason).includes('(401)')) {
            throw new Error(sessionUnavailable())
          }
          throw reason
        }
        setPhase('ready')
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/v1/auth/change-password', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: password, newPassword }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error?.message ?? `Password change failed (${response.status})`)
      }
      setUser((current) => (current ? { ...current, mustChangePassword: false } : current))
      setPassword('')
      setNewPassword('')
      await loadServerSettings()
      if (user) {
        await loadUserPreferences(user)
      }
      setPhase('ready')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  if (phase === 'ready') {
    return <>{children}</>
  }
  // 连接阶段是整页加载动画：与首屏骨架用同一只鲸鱼，进入登录表单前不间断。
  if (phase === 'loading') {
    return (
      <main className={styles.page}>
        <div className={styles.loadingScreen} role="status" aria-live="polite">
          <span className={styles.loadingMark}>
            <span className={styles.markGlow} aria-hidden="true" />
            <WhaleMark size={140} animated decorative />
          </span>
          <p className={styles.loadingTitle}>{text('DeepSeek Chat', 'DeepSeek Chat')}</p>
          <p className={styles.loadingText}>{text('正在连接服务…', 'Connecting to the server…')}</p>
          <span className={styles.loadingDots} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
      </main>
    )
  }
  const subtitle =
    phase === 'unavailable'
      ? text('暂时无法连接服务', 'The server is unreachable')
      : phase === 'password'
        ? text('设置新密码后继续', 'Set a new password to continue')
        : text('登录后继续与 DeepSeek 对话', 'Sign in to continue with DeepSeek')
  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="auth-title">
        <header className={styles.hero}>
          <span className={styles.markWrap}>
            <span className={styles.markGlow} aria-hidden="true" />
            <WhaleMark size={116} animated decorative />
          </span>
          <h1 id="auth-title">{text('DeepSeek Chat', 'DeepSeek Chat')}</h1>
          <p className={styles.subtitle}>{subtitle}</p>
        </header>
        {phase === 'unavailable' ? (
          <>
            <p role="alert">{error}</p>
            <button className={styles.primary} type="button" onClick={() => void check()}>
              {text('重试', 'Retry')}
            </button>
          </>
        ) : null}
        {phase === 'login' ? (
          <form onSubmit={submitLogin} className={styles.form}>
            <label>
              {text('用户名', 'Username')}
              <input
                autoComplete="username"
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                required
              />
            </label>
            <label>
              {text('密码', 'Password')}
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </label>
            {error ? (
              <p className={styles.error} role="alert">
                {error}
              </p>
            ) : null}
            <button className={styles.primary} disabled={busy} type="submit">
              {busy ? text('正在登录…', 'Signing in…') : text('登录', 'Sign in')}
            </button>
          </form>
        ) : null}
        {phase === 'password' ? (
          <form onSubmit={submitPassword} className={styles.form}>
            <p>
              {text(
                '首次登录必须设置新密码。新密码至少 8 个字符。',
                'Set a new password before continuing. Use at least 8 characters.'
              )}
            </p>
            <label>
              {text('当前密码', 'Current password')}
              <input
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
              />
            </label>
            <label>
              {text('新密码', 'New password')}
              <input
                type="password"
                autoComplete="new-password"
                minLength={8}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                required
              />
            </label>
            {error ? (
              <p className={styles.error} role="alert">
                {error}
              </p>
            ) : null}
            <button className={styles.primary} disabled={busy} type="submit">
              {busy
                ? text('正在保存…', 'Saving…')
                : text('修改密码并继续', 'Change password and continue')}
            </button>
          </form>
        ) : null}
        {phase === 'login' ? (
          <p className={styles.hint}>
            {text(
              '使用部署时创建的账号登录；首次登录后需要修改密码。',
              'Sign in with an account created at deployment; change the password after the first sign-in.'
            )}
          </p>
        ) : null}
        {user && phase === 'password' ? (
          <p className={styles.hint}>
            {text(`正在为 ${user.username} 更新密码。`, `Changing password for ${user.username}.`)}
          </p>
        ) : null}
      </section>
    </main>
  )
}
