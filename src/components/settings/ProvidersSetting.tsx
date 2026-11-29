import { useEffect, useState } from 'react'
import type { ReasoningEffort } from '../../services/api/types.js'
import { loadModels } from '../../services/models.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { IconTrashOutline16 } from '../base/icons.js'
import { showToast } from '../base/toastState.js'
import styles from './ProvidersSetting.module.css'

type ProviderKind = 'openai-chat' | 'openai-responses' | 'anthropic'
type ProviderSearch = 'client' | 'none'

type ProviderModel = {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  vision: boolean
  documents: boolean
  reasoning: ReasoningEffort[]
  search: ProviderSearch
  prefix: boolean
}

type Provider = {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  allowPrivateNetwork: boolean
  models: ProviderModel[]
}

type ModelDraft = {
  id: string
  name: string
  contextWindow: string
  maxTokens: string
  vision: boolean
  documents: boolean
  thinking: boolean
  search: ProviderSearch
  prefix: boolean
}

type Draft = {
  name: string
  kind: ProviderKind
  baseUrl: string
  apiKey: string
  allowPrivateNetwork: boolean
  models: ModelDraft[]
}

const KIND_LABELS: Record<ProviderKind, TranslationKey> = {
  'openai-chat': 'providerKindChat',
  'openai-responses': 'providerKindResponses',
  anthropic: 'providerKindAnthropic',
}

const KIND_PLACEHOLDERS: Record<ProviderKind, string> = {
  'openai-chat': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
}

const emptyModel = (): ModelDraft => ({
  id: '',
  name: '',
  contextWindow: '128000',
  maxTokens: '8192',
  vision: false,
  documents: false,
  thinking: true,
  search: 'client',
  prefix: false,
})

const toDraft = (provider?: Provider): Draft =>
  provider
    ? {
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        apiKey: '',
        allowPrivateNetwork: provider.allowPrivateNetwork,
        models: provider.models.map((model) => ({
          id: model.id,
          name: model.name,
          contextWindow: String(model.contextWindow),
          maxTokens: String(model.maxTokens),
          vision: model.vision,
          documents: model.documents,
          thinking: model.reasoning.some((level) => level !== 'off'),
          search: model.search,
          prefix: model.prefix,
        })),
      }
    : {
        name: '',
        kind: 'openai-chat',
        baseUrl: '',
        apiKey: '',
        allowPrivateNetwork: false,
        models: [emptyModel()],
      }

const toPayload = (draft: Draft) => ({
  name: draft.name,
  kind: draft.kind,
  baseUrl: draft.baseUrl,
  apiKey: draft.apiKey,
  allowPrivateNetwork: draft.allowPrivateNetwork,
  models: draft.models.map((model) => ({
    id: model.id,
    name: model.name,
    contextWindow: Number(model.contextWindow),
    maxTokens: Number(model.maxTokens),
    vision: model.vision,
    documents: model.documents,
    reasoning: model.thinking ? ['off', 'low', 'high', 'max'] : ['off'],
    search: model.search,
    prefix: model.prefix,
  })),
})

const readError = async (response: Response) => {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
  return body?.error?.message ?? `Request failed (${response.status})`
}

export const ProvidersSetting = () => {
  const t = useTranslate()
  const [providers, setProviders] = useState<Provider[] | null>(null)
  const [deepseekConfigured, setDeepseekConfigured] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Provider | null | undefined>(undefined)
  const [deleting, setDeleting] = useState<Provider | null>(null)
  const [testing, setTesting] = useState<string | null>(null)

  const refresh = async () => {
    try {
      const [listResponse, settingsResponse] = await Promise.all([
        fetch('/api/v1/providers', { credentials: 'same-origin' }),
        fetch('/api/v1/settings', { credentials: 'same-origin' }),
      ])
      if (!listResponse.ok) {
        throw new Error(await readError(listResponse))
      }
      const body = (await listResponse.json()) as { providers?: Provider[] }
      setProviders(Array.isArray(body.providers) ? body.providers : [])
      if (settingsResponse.ok) {
        const settings = (await settingsResponse.json()) as {
          deepseekConfigured?: boolean
        }
        setDeepseekConfigured(settings.deepseekConfigured === true)
      }
      setError(null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setProviders([])
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  const test = async (provider: Provider) => {
    setTesting(provider.id)
    try {
      const response = await fetch(
        `/api/v1/providers/${encodeURIComponent(provider.id)}/test`,
        { method: 'POST', credentials: 'same-origin' }
      )
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      const result = (await response.json()) as { models?: string[] }
      showToast({
        key: 'providerTestOk',
        params: { count: result.models?.length ?? 0 },
      })
    } catch (reason) {
      showToast({
        key: 'providerTestFailed',
        params: { message: reason instanceof Error ? reason.message : String(reason) },
        type: 'error',
      })
    } finally {
      setTesting(null)
    }
  }

  const remove = async () => {
    if (!deleting) {
      return
    }
    try {
      const response = await fetch(
        `/api/v1/providers/${encodeURIComponent(deleting.id)}`,
        { method: 'DELETE', credentials: 'same-origin' }
      )
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      setDeleting(null)
      await loadModels(true)
      await refresh()
      showToast(t('providerDeleted'))
    } catch (reason) {
      showToast({
        key: 'providerDeleteFailed',
        params: { message: reason instanceof Error ? reason.message : String(reason) },
        type: 'error',
      })
    }
  }

  return (
    <section className={styles.root}>
      <div className={styles.heading}>
        <h3>{t('modelProviders')}</h3>
        <p>{t('modelProvidersDescription')}</p>
      </div>

      <div className={styles.builtin}>
        <div>
          <div className={styles.name}>DeepSeek</div>
          <div className={styles.meta}>
            {t('providerBuiltinNote')} ·{' '}
            {deepseekConfigured ? t('providerConfigured') : t('providerNotConfigured')}
          </div>
        </div>
        <span className={styles.kindBadge}>{t('providerBuiltin')}</span>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}

      {providers === null ? (
        <p className={styles.empty}>{t('providerLoading')}</p>
      ) : providers.length === 0 ? (
        <p className={styles.empty}>{t('providerEmpty')}</p>
      ) : (
        <div className={styles.list}>
          {providers.map((provider) => (
            <div key={provider.id} className={styles.provider}>
              <div className={styles.providerMain}>
                <div className={styles.providerTitle}>
                  <span className={styles.name}>{provider.name}</span>
                  <span className={styles.kindBadge}>{t(KIND_LABELS[provider.kind])}</span>
                </div>
                <div className={styles.meta}>{provider.baseUrl}</div>
                <div className={styles.chips}>
                  {provider.models.map((model) => (
                    <span key={model.id} className={styles.chip}>
                      {model.name}
                    </span>
                  ))}
                </div>
              </div>
              <div className={styles.actions}>
                <Button
                  variant="outlined"
                  size="s"
                  disabled={testing === provider.id}
                  onClick={() => void test(provider)}
                >
                  {t(testing === provider.id ? 'providerTesting' : 'providerTest')}
                </Button>
                <Button variant="outlined" size="s" onClick={() => setEditing(provider)}>
                  {t('edit')}
                </Button>
                <Button variant="dangerOutlined" size="s" onClick={() => setDeleting(provider)}>
                  {t('delete')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className={styles.footer}>
        <Button variant="primary" size="m" onClick={() => setEditing(null)}>
          {t('providerAdd')}
        </Button>
      </div>

      {editing !== undefined ? (
        <ProviderDialog
          provider={editing ?? undefined}
          onClose={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined)
            await loadModels(true)
            await refresh()
          }}
        />
      ) : null}

      {deleting ? (
        <Modal
          title={t('providerDeleteTitle')}
          onClose={() => setDeleting(null)}
          footer={
            <>
              <Button variant="outlined" size="m" onClick={() => setDeleting(null)}>
                {t('cancel')}
              </Button>
              <Button variant="danger" size="m" onClick={() => void remove()}>
                {t('delete')}
              </Button>
            </>
          }
        >
          <p className={styles.confirmText}>
            {t('providerDeleteDescription', { name: deleting.name })}
          </p>
        </Modal>
      ) : null}
    </section>
  )
}

const ProviderDialog = ({
  provider,
  onClose,
  onSaved,
}: {
  provider?: Provider
  onClose: () => void
  onSaved: () => Promise<void>
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState<Draft>(() => toDraft(provider))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const updateModel = (index: number, patch: Partial<ModelDraft>) => {
    setDraft((current) => ({
      ...current,
      models: current.models.map((model, position) =>
        position === index ? { ...model, ...patch } : model
      ),
    }))
  }

  const removeModel = (index: number) => {
    setDraft((current) => ({
      ...current,
      models: current.models.filter((_model, position) => position !== index),
    }))
  }

  const save = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(
        provider
          ? `/api/v1/providers/${encodeURIComponent(provider.id)}`
          : '/api/v1/providers',
        {
          method: provider ? 'PUT' : 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toPayload(draft)),
        }
      )
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      await onSaved()
      showToast(t('providerSaved'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={provider ? t('providerEditTitle') : t('providerAddTitle')}
      className={styles.dialog}
      mainClassName={styles.dialogMain}
      onClose={onClose}
      footer={
        <>
          <Button variant="outlined" size="m" onClick={onClose} disabled={busy}>
            {t('cancel')}
          </Button>
          <Button variant="primary" size="m" onClick={() => void save()} disabled={busy}>
            {t(busy ? 'providerSaving' : 'save')}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <label className={styles.field}>
          {t('providerName')}
          <input
            value={draft.name}
            maxLength={64}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
        </label>
        <label className={styles.field}>
          {t('providerProtocol')}
          <Select
            ariaLabel={t('providerProtocol')}
            value={draft.kind}
            options={(Object.keys(KIND_LABELS) as ProviderKind[]).map((kind) => ({
              value: kind,
              label: t(KIND_LABELS[kind]),
            }))}
            onChange={(kind) =>
              setDraft({
                ...draft,
                kind,
                models: draft.models.map((model) => ({
                  ...model,
                  ...(kind === 'openai-chat' ? { documents: false } : {}),
                  ...(kind === 'anthropic' ? {} : { prefix: false }),
                })),
              })
            }
          />
        </label>
        <label className={styles.field}>
          {t('providerBaseUrl')}
          <input
            value={draft.baseUrl}
            placeholder={KIND_PLACEHOLDERS[draft.kind]}
            onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
          />
          <span className={styles.hint}>{t('providerBaseUrlHint')}</span>
        </label>
        <label className={styles.field}>
          {t('providerApiKey')}
          <input
            type="password"
            autoComplete="off"
            value={draft.apiKey}
            placeholder={provider ? t('providerApiKeyKeep') : ''}
            onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
          />
        </label>
        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={draft.allowPrivateNetwork}
            onChange={(event) =>
              setDraft({ ...draft, allowPrivateNetwork: event.target.checked })
            }
          />
          {t('providerAllowPrivate')}
          <span className={styles.hint}>{t('providerAllowPrivateHint')}</span>
        </label>

        <div className={styles.modelsHeader}>
          <span>{t('providerModels')}</span>
          <Button
            variant="outlined"
            size="s"
            onClick={() => setDraft({ ...draft, models: [...draft.models, emptyModel()] })}
          >
            {t('providerAddModel')}
          </Button>
        </div>

        <div className={styles.modelList}>
          {draft.models.map((model, index) => (
            <div key={index} className={styles.modelRow}>
              <div className={styles.modelGrid}>
                <label className={styles.field}>
                  {t('providerModelId')}
                  <input
                    value={model.id}
                    placeholder="gpt-4o"
                    onChange={(event) => updateModel(index, { id: event.target.value })}
                  />
                </label>
                <label className={styles.field}>
                  {t('providerModelName')}
                  <input
                    value={model.name}
                    placeholder={t('providerModelNamePlaceholder')}
                    onChange={(event) => updateModel(index, { name: event.target.value })}
                  />
                </label>
                <label className={styles.field}>
                  {t('providerContextWindow')}
                  <input
                    type="number"
                    min={1024}
                    value={model.contextWindow}
                    onChange={(event) =>
                      updateModel(index, { contextWindow: event.target.value })
                    }
                  />
                </label>
                <label className={styles.field}>
                  {t('providerMaxTokens')}
                  <input
                    type="number"
                    min={1}
                    value={model.maxTokens}
                    onChange={(event) => updateModel(index, { maxTokens: event.target.value })}
                  />
                </label>
              </div>
              <div className={styles.modelFlags}>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={model.vision}
                    onChange={(event) => updateModel(index, { vision: event.target.checked })}
                  />
                  {t('providerVision')}
                </label>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={model.documents}
                    disabled={draft.kind === 'openai-chat'}
                    onChange={(event) => updateModel(index, { documents: event.target.checked })}
                  />
                  {t('providerDocuments')}
                </label>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={model.thinking}
                    onChange={(event) => updateModel(index, { thinking: event.target.checked })}
                  />
                  {t('providerThinking')}
                </label>
                <label className={styles.checkbox}>
                  <input
                    type="checkbox"
                    checked={model.prefix}
                    disabled={draft.kind !== 'anthropic'}
                    onChange={(event) => updateModel(index, { prefix: event.target.checked })}
                  />
                  {t('providerPrefix')}
                </label>
                <label className={styles.inlineField}>
                  {t('providerSearch')}
                  <Select
                    ariaLabel={t('providerSearch')}
                    value={model.search}
                    options={[
                      { value: 'client', label: t('providerSearchClient') },
                      { value: 'none', label: t('providerSearchNone') },
                    ]}
                    onChange={(search) => updateModel(index, { search })}
                  />
                </label>
                <IconButton
                  size="xs"
                  icon={<IconTrashOutline16 />}
                  tooltip={t('delete')}
                  onClick={() => removeModel(index)}
                />
              </div>
            </div>
          ))}
        </div>

        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}
