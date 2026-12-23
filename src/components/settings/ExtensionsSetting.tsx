import { useCallback, useEffect, useRef, useState } from 'react'
import { zipSync } from 'fflate'
import { useTranslate } from '../../i18n/index.js'
import { createId } from '../../utils/id.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import styles from './ExtensionsSetting.module.css'

type Section = 'mcp' | 'skills' | 'dsh'
type McpServer = {
  id: string
  name: string
  transport: string
  config: { url?: string; command?: string; args?: string[]; cwd?: string }
  enabled: boolean
}
type Skill = { name: string; description: string; source: string }

const requestJson = async (url: string, init: RequestInit = {}) => {
  const hasBody = init.body !== undefined && init.body !== null
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
  })
  const result = await response.json()
  if (!response.ok) {
    throw new Error(result.error?.message ?? `Request failed (${response.status})`)
  }
  return result
}

export const ExtensionsSetting = ({ section }: { section: Section }) => {
  const t = useTranslate()
  const [servers, setServers] = useState<McpServer[]>([])
  const [skills, setSkills] = useState<Skill[]>([])
  const [probes, setProbes] = useState<
    Record<
      string,
      { serverInfo?: { name: string }; tools: { name: string; description?: string }[] }
    >
  >({})
  const [pairCode, setPairCode] = useState('')
  const [pairExpiresAt, setPairExpiresAt] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [editingServer, setEditingServer] = useState<McpServer | null | undefined>(undefined)
  const [deletingServer, setDeletingServer] = useState<McpServer | null>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  const refresh = useCallback(async () => {
    if (section === 'mcp') {
      setServers(await requestJson('/api/v1/mcp/servers'))
    }
    if (section === 'skills') {
      setSkills(await requestJson('/api/v1/skills'))
    }
  }, [section])

  useEffect(() => {
    void refresh().catch((error) => setStatus(error.message))
  }, [refresh])

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '')
    folderInput.current?.setAttribute('directory', '')
  }, [])

  const run = async (work: () => Promise<void>) => {
    if (busy) {
      return false
    }
    setBusy(true)
    setStatus('')
    try {
      await work()
      return true
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Request failed.')
      return false
    } finally {
      setBusy(false)
    }
  }

  const generatePairCode = () =>
    run(async () => {
      const result = await requestJson('/api/v1/dsh/pair-codes', { method: 'POST', body: '{}' })
      setPairCode(result.pairCode)
      setPairExpiresAt(result.expiresAt)
    })

  const toggleServer = (server: McpServer) =>
    run(async () => {
      await requestJson(`/api/v1/mcp/servers/${encodeURIComponent(server.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !server.enabled }),
      })
      await refresh()
    })

  const removeServer = (server: McpServer) =>
    run(async () => {
      await requestJson(`/api/v1/mcp/servers/${encodeURIComponent(server.id)}`, {
        method: 'DELETE',
      })
      setProbes((current) =>
        Object.fromEntries(Object.entries(current).filter(([key]) => key !== server.id))
      )
      await refresh()
    })

  const confirmRemoveServer = async () => {
    if (!deletingServer) {
      return
    }
    if (await removeServer(deletingServer)) {
      setDeletingServer(null)
    }
  }

  const probeServer = (server: McpServer) =>
    run(async () => {
      const result = await requestJson(
        `/api/v1/mcp/servers/${encodeURIComponent(server.id)}/probe`,
        { method: 'POST', body: '{}' }
      )
      setProbes((current) => ({ ...current, [server.id]: result }))
    })

  const importSkillFolder = (files: File[]) =>
    run(async () => {
      if (!files.length) {
        return
      }
      if (files.length > 256) {
        throw new Error('Skill folder contains too many files (maximum 256).')
      }
      const entries: Record<string, Uint8Array> = {}
      let totalBytes = 0
      for (const file of files) {
        const relativePath =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
        const safePath = relativePath.replaceAll('\\', '/').replace(/^\.\//, '')
        if (
          !safePath ||
          safePath.startsWith('/') ||
          safePath.split('/').some((part) => part === '..')
        ) {
          throw new Error('Skill folder contains an invalid path.')
        }
        const parts = safePath.split('/')
        if (
          parts.some(
            (part) => part.startsWith('.') || part === 'node_modules' || part === '__MACOSX'
          )
        ) {
          continue
        }
        totalBytes += file.size
        if (totalBytes > 25 * 1024 * 1024) {
          throw new Error('Skill folder exceeds 25 MB.')
        }
        entries[safePath] = new Uint8Array(await file.arrayBuffer())
      }
      if (Object.keys(entries).length === 0) {
        throw new Error(t('skillFolderEmpty'))
      }
      const archive = zipSync(entries, { level: 6 })
      const form = new FormData()
      form.append('file', new Blob([archive], { type: 'application/zip' }), 'skills-folder.zip')
      const response = await fetch('/api/v1/skills/import', {
        method: 'POST',
        credentials: 'same-origin',
        body: form,
      })
      const result = await response.json()
      if (!response.ok) {
        const code = result.error?.code
        if (code === 'skill_folder_missing_manifest' || code === 'skill_folder_empty') {
          throw new Error(t('skillFolderEmpty'))
        }
        throw new Error(
          t('skillFolderFailed', {
            message: result.error?.message ?? `Request failed (${response.status})`,
          })
        )
      }
      setStatus(t('skillsImported', { count: result.imported?.length ?? 0 }))
      await refresh()
    })

  const removeSkill = (skill: Skill) =>
    run(async () => {
      await requestJson(`/api/v1/skills/${encodeURIComponent(skill.name)}`, { method: 'DELETE' })
      await refresh()
    })

  const addressOf = (server: McpServer) =>
    server.config.url ??
    [server.config.command, ...(server.config.args ?? [])].filter(Boolean).join(' ')

  return (
    <div className={styles.root}>
      {section === 'mcp' ? (
        <section className={styles.group} aria-labelledby="mcp-title">
          <div className={styles.heading}>
            <div className={styles.headingRow}>
              <h3 id="mcp-title">{t('mcpServers')}</h3>
              <Button
                variant="primary"
                size="s"
                disabled={busy}
                onClick={() => setEditingServer(null)}
              >
                {t('mcpAddServer')}
              </Button>
            </div>
            <p>{t('mcpSettingsDescription')}</p>
          </div>
          {servers.length === 0 ? <p className={styles.description}>{t('mcpNoServers')}</p> : null}
          {servers.map((server) => (
            <div className={styles.serverItem} key={server.id}>
              <div className={styles.row}>
                <div className={styles.itemText}>
                  <div className={styles.itemTitle}>
                    <strong>{server.name}</strong>
                    <span className={styles.transportBadge}>
                      {server.transport === 'stdio' ? 'stdio' : 'HTTP'}
                    </span>
                  </div>
                  <span className={styles.address} title={addressOf(server)}>
                    {addressOf(server) || server.transport}
                  </span>
                </div>
                <Switch
                  checked={server.enabled}
                  onChange={() => void toggleServer(server)}
                  disabled={busy}
                  label={server.name}
                />
                <Button
                  variant="outlined"
                  size="s"
                  disabled={busy}
                  onClick={() => setEditingServer(server)}
                >
                  {t('mcpEditServer')}
                </Button>
                <Button
                  variant="outlined"
                  size="s"
                  disabled={busy}
                  onClick={() => void probeServer(server)}
                >
                  {t('mcpProbe')}
                </Button>
                <Button
                  variant="dangerOutlined"
                  size="s"
                  disabled={busy}
                  onClick={() => setDeletingServer(server)}
                >
                  {t('mcpRemoveServer')}
                </Button>
              </div>
              {probes[server.id] ? (
                <div className={styles.tools}>
                  {probes[server.id].serverInfo?.name ? (
                    <strong>{probes[server.id].serverInfo?.name}</strong>
                  ) : null}
                  {probes[server.id].tools.map((tool) => (
                    <span key={tool.name}>{tool.name}</span>
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </section>
      ) : null}
      {section === 'skills' ? (
        <section className={styles.group} aria-labelledby="skills-title">
          <div className={styles.heading}>
            <h3 id="skills-title">{t('skills')}</h3>
            <p>{t('skillFolderHint')}</p>
          </div>
          {skills.length === 0 ? <p className={styles.description}>{t('noSkills')}</p> : null}
          {skills.map((skill) => (
            <div className={styles.row} key={skill.name}>
              <div className={styles.itemText}>
                <strong>{skill.name}</strong>
                <span>{skill.description}</span>
              </div>
              <Button
                variant="dangerOutlined"
                size="s"
                disabled={busy}
                onClick={() => void removeSkill(skill)}
              >
                {t('skillRemove')}
              </Button>
            </div>
          ))}
          <input
            ref={folderInput}
            className={styles.hiddenInput}
            type="file"
            multiple
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? [])
              event.currentTarget.value = ''
              void importSkillFolder(files)
            }}
          />
          <Button
            variant="outlined"
            size="m"
            disabled={busy}
            onClick={() => folderInput.current?.click()}
          >
            {busy ? t('working') : t('skillFolderImport')}
          </Button>
        </section>
      ) : null}
      {section === 'dsh' ? (
        <section className={styles.group} aria-labelledby="dsh-pairing-title">
          <div className={styles.heading}>
            <h3 id="dsh-pairing-title">{t('dshPairing')}</h3>
            <p>{t('dshPairingDescription')}</p>
          </div>
          <div className={styles.row}>
            <Button
              variant="outlined"
              size="m"
              disabled={busy}
              onClick={() => void generatePairCode()}
            >
              {busy ? t('working') : t('dshGeneratePairingCode')}
            </Button>
            {pairCode ? <code className={styles.pairCode}>{pairCode}</code> : null}
          </div>
          {pairExpiresAt ? (
            <small className={styles.description}>
              {t('dshPairingExpires', {
                time: new Intl.DateTimeFormat().format(new Date(pairExpiresAt)),
              })}
            </small>
          ) : null}
        </section>
      ) : null}
      {status ? (
        <p className={styles.status} role="status">
          {status}
        </p>
      ) : null}
      {editingServer !== undefined ? (
        <McpServerDialog
          key={editingServer?.id ?? 'new'}
          server={editingServer ?? undefined}
          onClose={() => setEditingServer(undefined)}
          onSaved={refresh}
        />
      ) : null}
      {deletingServer ? (
        <Modal
          title={t('mcpRemoveTitle')}
          onClose={() => setDeletingServer(null)}
          footer={
            <>
              <Button
                variant="outlined"
                size="m"
                disabled={busy}
                onClick={() => setDeletingServer(null)}
              >
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                size="m"
                disabled={busy}
                onClick={() => void confirmRemoveServer()}
              >
                {t('mcpRemoveServer')}
              </Button>
            </>
          }
        >
          <p className={styles.confirmText}>
            {t('mcpRemoveDescription', { name: deletingServer.name })}
          </p>
        </Modal>
      ) : null}
    </div>
  )
}

const McpServerDialog = ({
  server,
  onClose,
  onSaved,
}: {
  server?: McpServer
  onClose: () => void
  onSaved: () => Promise<void>
}) => {
  const t = useTranslate()
  const [name, setName] = useState(server?.name ?? '')
  const [transport, setTransport] = useState<'streamable-http' | 'stdio'>(
    server?.transport === 'stdio' ? 'stdio' : 'streamable-http'
  )
  const [url, setUrl] = useState(server?.config.url ?? '')
  const [command, setCommand] = useState(server?.config.command ?? '')
  const [args, setArgs] = useState((server?.config.args ?? []).join('\n'))
  const [envJson, setEnvJson] = useState('')
  const [token, setToken] = useState('')
  const [clearSecrets, setClearSecrets] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canSave =
    Boolean(name.trim()) &&
    (transport === 'streamable-http' ? Boolean(url.trim()) : Boolean(command.trim()))

  const save = async () => {
    if (busy || !canSave) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      const transportChanged = Boolean(server && server.transport !== transport)
      let secrets: Record<string, unknown> | undefined
      if (transport === 'streamable-http' && token) {
        secrets = { headers: { Authorization: `Bearer ${token}` } }
      }
      if (transport === 'stdio' && envJson.trim()) {
        const parsed: unknown = JSON.parse(envJson)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('stdio secrets must be a JSON object.')
        }
        secrets = { env: parsed }
      }
      const config =
        transport === 'streamable-http'
          ? { url: url.trim() }
          : {
              command: command.trim(),
              args: args
                .split(/\r?\n/)
                .map((arg) => arg.trim())
                .filter(Boolean),
              cwd:
                server?.transport === 'stdio' && server.config.cwd
                  ? server.config.cwd
                  : '/data',
            }
      await requestJson('/api/v1/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          id: server?.id ?? createId(),
          name: name.trim(),
          transport,
          config,
          ...(server ? {} : { enabled: false }),
          ...(secrets
            ? { secrets }
            : clearSecrets || transportChanged
              ? { secrets: null }
              : {}),
        }),
      })
      await onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t(server ? 'mcpEditTitle' : 'mcpAddTitle')}
      className={styles.dialog}
      mainClassName={styles.dialogMain}
      onClose={onClose}
      footer={
        <>
          <Button variant="outlined" size="m" onClick={onClose} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            size="m"
            onClick={() => void save()}
            disabled={busy || !canSave}
          >
            {t(busy ? 'working' : 'save')}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <label className={styles.field}>
          {t('mcpServerName')}
          <input
            aria-label={t('mcpServerName')}
            placeholder={t('mcpServerName')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className={styles.field}>
          {t('mcpTransport')}
          <Select
            ariaLabel={t('mcpTransport')}
            value={transport}
            options={[
              { value: 'streamable-http', label: t('mcpStreamableHttp') },
              { value: 'stdio', label: t('mcpStdio') },
            ]}
            onChange={setTransport}
            className={styles.formSelect}
          />
        </label>
        {transport === 'streamable-http' ? (
          <>
            <label className={styles.field}>
              {t('mcpServerUrl')}
              <input
                aria-label={t('mcpServerUrl')}
                placeholder="https://mcp.example.com/mcp"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              Bearer token
              <input
                aria-label="Bearer token"
                type="password"
                autoComplete="new-password"
                placeholder={server ? t('mcpTokenKeep') : t('mcpTokenOptional')}
                value={token}
                disabled={clearSecrets}
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
          </>
        ) : (
          <>
            <label className={styles.field}>
              {t('mcpCommand')}
              <input
                aria-label={t('mcpCommand')}
                placeholder="uvx"
                value={command}
                onChange={(event) => setCommand(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              {t('mcpArgs')}
              <textarea
                aria-label={t('mcpArgs')}
                placeholder={t('mcpArgs')}
                rows={3}
                value={args}
                onChange={(event) => setArgs(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              {t('mcpEnv')}
              <textarea
                aria-label={t('mcpEnv')}
                placeholder={server ? t('mcpEnvKeep') : '{"KEY":"value"}'}
                rows={3}
                value={envJson}
                disabled={clearSecrets}
                onChange={(event) => setEnvJson(event.target.value)}
              />
            </label>
            <small className={styles.description}>{t('mcpStdioHint')}</small>
          </>
        )}
        {server ? (
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={clearSecrets}
              onChange={(event) => {
                const checked = event.target.checked
                setClearSecrets(checked)
                if (checked) {
                  setToken('')
                  setEnvJson('')
                }
              }}
            />
            {t('mcpClearSecrets')}
          </label>
        ) : null}
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
