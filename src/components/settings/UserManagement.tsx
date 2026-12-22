import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { showToast } from '../base/toastState.js'
import { useTranslate } from '../../i18n/index.js'
import accountStyles from './AccountSetting.module.css'
import { SettingsGroup } from './SettingsGroup.js'
import styles from './UserManagement.module.css'

type Account = {
  id: string
  username: string
  role: 'admin' | 'user'
  disabled: boolean
  createdAt: string
  sessionCount: number
}

type Dialog =
  | { kind: 'create' }
  | { kind: 'reset'; user: Account }
  | { kind: 'toggle'; user: Account }
  | { kind: 'delete'; user: Account }
  | null

const readError = async (response: Response) => {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
  return body?.error?.message ?? `Request failed (${response.status})`
}

export const UserManagement = () => {
  const t = useTranslate()
  const [users, setUsers] = useState<Account[] | null>(null)
  const [error, setError] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [dialogError, setDialogError] = useState('')
  const [busy, setBusy] = useState(false)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/v1/users', { credentials: 'same-origin' })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      const body = (await response.json()) as { users?: Account[] }
      setUsers(Array.isArray(body.users) ? body.users : [])
      setError('')
    } catch (reason) {
      setError(
        t('userListFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
    }
  }, [t])

  useEffect(() => {
    void load()
  }, [load])

  const closeDialog = (force = false) => {
    if (busy && !force) {
      return
    }
    setDialog(null)
    setDialogError('')
    setUsername('')
    setPassword('')
  }

  const openCreate = () => {
    setUsername('')
    setPassword('')
    setDialogError('')
    setDialog({ kind: 'create' })
  }

  const openReset = (user: Account) => {
    setPassword('')
    setDialogError('')
    setDialog({ kind: 'reset', user })
  }

  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) {
      return
    }
    setBusy(true)
    setDialogError('')
    try {
      const response = await fetch('/api/v1/users', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      closeDialog(true)
      setBusy(false)
      await load()
      showToast(t('userCreated'))
    } catch (reason) {
      setDialogError(
        t('userCreateFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
      setBusy(false)
    }
  }

  const reset = async (event: FormEvent) => {
    event.preventDefault()
    if (!dialog || dialog.kind !== 'reset' || busy) {
      return
    }
    setBusy(true)
    setDialogError('')
    try {
      const response = await fetch(`/api/v1/users/${encodeURIComponent(dialog.user.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      closeDialog(true)
      setBusy(false)
      await load()
      showToast(t('userPasswordReset'))
    } catch (reason) {
      setDialogError(
        t('userPasswordResetFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
      setBusy(false)
    }
  }

  const toggle = async () => {
    if (!dialog || dialog.kind !== 'toggle' || busy) {
      return
    }
    setBusy(true)
    setDialogError('')
    try {
      const response = await fetch(`/api/v1/users/${encodeURIComponent(dialog.user.id)}`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disabled: !dialog.user.disabled }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      closeDialog(true)
      setBusy(false)
      await load()
      showToast(t(dialog.user.disabled ? 'userEnabledToast' : 'userDisabledToast'))
    } catch (reason) {
      setDialogError(
        t('userStateFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!dialog || dialog.kind !== 'delete' || busy) {
      return
    }
    setBusy(true)
    setDialogError('')
    try {
      const response = await fetch(`/api/v1/users/${encodeURIComponent(dialog.user.id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      closeDialog(true)
      setBusy(false)
      await load()
      showToast(t('userDeleted'))
    } catch (reason) {
      setDialogError(
        t('userDeleteFailed', {
          message: reason instanceof Error ? reason.message : String(reason),
        })
      )
      setBusy(false)
    }
  }

  return (
    <>
      <SettingsGroup title={t('userManagement')}>
        <div className={styles.body}>
          <div className={styles.toolbar}>
            <p className={styles.description}>{t('userManagementDescription')}</p>
            <Button variant="outlined" size="m" onClick={openCreate}>
              {t('addUser')}
            </Button>
          </div>
          {error ? (
            <p className={`${accountStyles.error} ${styles.error}`} role="alert">
              {error}
            </p>
          ) : null}
          <div className={styles.list}>
            {users === null ? (
              <p className={styles.empty}>{t('userListLoading')}</p>
            ) : users.length === 0 ? (
              <p className={styles.empty}>{t('userListEmpty')}</p>
            ) : (
              users.map((user) => (
                <div key={user.id} className={styles.row}>
                  <div className={styles.main}>
                    <div className={styles.nameRow}>
                      <span className={styles.name}>{user.username}</span>
                      <span className={styles.badge}>
                        {t(user.role === 'admin' ? 'userRoleAdmin' : 'userRoleUser')}
                      </span>
                      {user.disabled ? (
                        <span className={styles.badgeDisabled}>{t('userDisabledBadge')}</span>
                      ) : null}
                    </div>
                    <div className={styles.meta}>
                      {t('userSessions', { count: user.sessionCount })} ·{' '}
                      {t('userCreatedAt', {
                        date: new Date(user.createdAt).toLocaleDateString(),
                      })}
                    </div>
                  </div>
                  {user.role === 'admin' ? null : (
                    <div className={styles.actions}>
                      <Button variant="outlined" size="s" onClick={() => openReset(user)}>
                        {t('resetUserPassword')}
                      </Button>
                      <Button
                        variant="outlined"
                        size="s"
                        onClick={() => {
                          setDialogError('')
                          setDialog({ kind: 'toggle', user })
                        }}
                      >
                        {t(user.disabled ? 'enableUser' : 'disableUser')}
                      </Button>
                      <Button
                        variant="dangerOutlined"
                        size="s"
                        onClick={() => {
                          setDialogError('')
                          setDialog({ kind: 'delete', user })
                        }}
                      >
                        {t('deleteUser')}
                      </Button>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      </SettingsGroup>

      {dialog?.kind === 'create' ? (
        <Modal
          title={t('addUserTitle')}
          onClose={() => closeDialog()}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => closeDialog()} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="m"
                onClick={() => {
                  const form = document.getElementById('create-user-form') as HTMLFormElement | null
                  form?.requestSubmit()
                }}
                disabled={busy}
              >
                {t(busy ? 'working' : 'createUser')}
              </Button>
            </>
          }
        >
          <form id="create-user-form" className={styles.modalForm} onSubmit={create}>
            <label className={accountStyles.field}>
              {t('newUserUsername')}
              <input
                autoComplete="off"
                maxLength={64}
                minLength={3}
                required
                value={username}
                onChange={(event) => setUsername(event.target.value)}
              />
              <span className={accountStyles.hint}>{t('usernameHint')}</span>
            </label>
            <label className={accountStyles.field}>
              {t('newUserPassword')}
              <input
                autoComplete="new-password"
                minLength={8}
                required
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <span className={accountStyles.hint}>{t('newUserPasswordHint')}</span>
            </label>
            {dialogError ? (
              <p className={accountStyles.error} role="alert">
                {dialogError}
              </p>
            ) : null}
          </form>
        </Modal>
      ) : null}

      {dialog?.kind === 'reset' ? (
        <Modal
          title={t('resetUserPasswordTitle', { name: dialog.user.username })}
          onClose={() => closeDialog()}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => closeDialog()} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                size="m"
                onClick={() => {
                  const form = document.getElementById('reset-user-form') as HTMLFormElement | null
                  form?.requestSubmit()
                }}
                disabled={busy}
              >
                {t(busy ? 'working' : 'resetUserPasswordAction')}
              </Button>
            </>
          }
        >
          <form id="reset-user-form" className={styles.modalForm} onSubmit={reset}>
            <label className={accountStyles.field}>
              {t('newUserPassword')}
              <input
                autoComplete="new-password"
                minLength={8}
                required
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
              <span className={accountStyles.hint}>{t('resetUserPasswordHint')}</span>
            </label>
            {dialogError ? (
              <p className={accountStyles.error} role="alert">
                {dialogError}
              </p>
            ) : null}
          </form>
        </Modal>
      ) : null}

      {dialog?.kind === 'toggle' ? (
        <Modal
          title={t(dialog.user.disabled ? 'enableUserTitle' : 'disableUserTitle', {
            name: dialog.user.username,
          })}
          onClose={() => closeDialog()}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => closeDialog()} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button variant="primary" size="m" onClick={() => void toggle()} disabled={busy}>
                {t(busy ? 'working' : dialog.user.disabled ? 'enableUser' : 'disableUser')}
              </Button>
            </>
          }
        >
          <p className={styles.confirmText}>
            {t(dialog.user.disabled ? 'enableUserDescription' : 'disableUserDescription', {
              name: dialog.user.username,
            })}
          </p>
          {dialogError ? (
            <p className={accountStyles.error} role="alert">
              {dialogError}
            </p>
          ) : null}
        </Modal>
      ) : null}

      {dialog?.kind === 'delete' ? (
        <Modal
          title={t('deleteUserTitle', { name: dialog.user.username })}
          onClose={() => closeDialog()}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => closeDialog()} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button variant="danger" size="m" onClick={() => void remove()} disabled={busy}>
                {t(busy ? 'working' : 'deleteUser')}
              </Button>
            </>
          }
        >
          <p className={styles.confirmText}>
            {t('deleteUserDescription', { name: dialog.user.username })}
          </p>
          {dialogError ? (
            <p className={accountStyles.error} role="alert">
              {dialogError}
            </p>
          ) : null}
        </Modal>
      ) : null}
    </>
  )
}
