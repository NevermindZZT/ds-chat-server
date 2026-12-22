import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { useTranslate } from '../../i18n/index.js'
import { signOut } from '../../services/auth.js'
import { SettingsGroup } from './SettingsGroup.js'
import { UserManagement } from './UserManagement.js'
import settingStyles from './Settings.module.css'
import styles from './AccountSetting.module.css'

type MeResponse = {
  authenticated?: boolean
  user?: { username?: string; role?: 'admin' | 'user' } | null
}

export const AccountSetting = () => {
  const t = useTranslate()
  const [username, setUsername] = useState('')
  const [role, setRole] = useState<'admin' | 'user'>('user')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [signOutOpen, setSignOutOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState('')

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const response = await fetch('/api/v1/auth/me', { credentials: 'same-origin' })
        const result = (await response.json()) as MeResponse
        if (!cancelled && result.user?.username) {
          setUsername(result.user.username)
          setRole(result.user.role === 'admin' ? 'admin' : 'user')
        }
      } catch {
        /* The section stays editable; the server reports the real error on save. */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/v1/auth/change-credentials', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          currentPassword,
          username,
          newPassword: newPassword || undefined,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error?.message ?? `HTTP ${response.status}`)
      }
      setCurrentPassword('')
      setNewPassword('')
      if (result.user?.username) {
        setUsername(result.user.username)
      }
      showToast(t('accountUpdated'))
    } catch (reason) {
      setError(
        t('accountUpdateFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
    } finally {
      setBusy(false)
    }
  }

  const confirmSignOut = async () => {
    if (signingOut) {
      return
    }
    setSigningOut(true)
    setSignOutError('')
    try {
      await signOut()
    } catch (reason) {
      setSignOutError(
        t('signOutFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
      setSigningOut(false)
    }
  }

  return (
    <section className={settingStyles.section}>
      <div className={styles.heading}>
        <h2 className={settingStyles.sectionTitle}>{t('account')}</h2>
        <p className={styles.description}>{t('accountDescription')}</p>
      </div>
      <SettingsGroup title={t('accountCredentials')}>
        <form className={styles.form} onSubmit={submit}>
          <label className={styles.field}>
            {t('username')}
            <input
              autoComplete="username"
              disabled={role === 'admin'}
              maxLength={64}
              minLength={3}
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
            <span className={styles.hint}>
              {t(role === 'admin' ? 'adminUsernameFixed' : 'usernameHint')}
            </span>
          </label>
          <label className={styles.field}>
            {t('currentPassword')}
            <input
              autoComplete="current-password"
              required
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
            />
          </label>
          <label className={styles.field}>
            {t('newPasswordOptional')}
            <input
              autoComplete="new-password"
              minLength={8}
              type="password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
            <span className={styles.hint}>{t('passwordHint')}</span>
          </label>
          {error ? (
            <p className={styles.error} role="alert">
              {error}
            </p>
          ) : null}
          <div>
            <Button disabled={busy} type="submit">
              {busy ? t('working') : t('accountSave')}
            </Button>
          </div>
        </form>
      </SettingsGroup>
      <SettingsGroup title={t('sessionStatus')}>
        <div className={styles.session}>
          <div className={styles.sessionText}>
            <p className={styles.sessionDescription}>{t('signOutDescription')}</p>
          </div>
          <Button
            variant="outlined"
            size="m"
            disabled={busy}
            onClick={() => {
              setSignOutError('')
              setSignOutOpen(true)
            }}
          >
            {t('signOut')}
          </Button>
        </div>
      </SettingsGroup>
      {role === 'admin' ? <UserManagement /> : null}
      {signOutOpen ? (
        <Modal
          title={t('signOut')}
          onClose={() => {
            if (!signingOut) {
              setSignOutOpen(false)
            }
          }}
          footer={
            <>
              <Button
                variant="outlined"
                autoFocus
                disabled={signingOut}
                onClick={() => setSignOutOpen(false)}
              >
                {t('cancel')}
              </Button>
              <Button disabled={signingOut} onClick={() => void confirmSignOut()}>
                {signingOut ? t('signingOut') : t('signOut')}
              </Button>
            </>
          }
        >
          <p className={styles.confirmDescription}>{t('signOutConfirmDescription')}</p>
          {signOutError ? (
            <p className={styles.error} role="alert">
              {signOutError}
            </p>
          ) : null}
        </Modal>
      ) : null}
    </section>
  )
}
