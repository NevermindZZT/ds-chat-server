import clsx from 'clsx'
import { useEffect, useState } from 'react'
import type { ReasoningEffort } from '../../services/api/types.js'
import { DOCUMENT_MODES, loadModels, type DocumentMode } from '../../services/models.js'
import { useTranslate, type TranslationKey } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { IconButton } from '../base/IconButton.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { Switch } from '../base/Switch.js'
import { IconChevronDownOutline14, IconTrashOutline16 } from '../base/icons.js'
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
  nativeDocuments: boolean
  documentMode: DocumentMode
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
  nativeDocuments: boolean
  documentMode: DocumentMode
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

const DOCUMENT_MODE_LABELS: Record<DocumentMode, TranslationKey> = {
  auto: 'providerDocumentModeAuto',
  text: 'providerDocumentModeText',
  images: 'providerDocumentModeImages',
  retrieval: 'providerDocumentModeRetrieval',
  none: 'providerDocumentModeNone',
}

const emptyModel = (): ModelDraft => ({
  id: '',
  name: '',
  contextWindow: '128000',
  maxTokens: '8192',
  vision: false,
  nativeDocuments: false,
  documentMode: 'auto',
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
          nativeDocuments: model.nativeDocuments,
          documentMode: model.documentMode,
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

const fetchedToDraft = (model: ProviderModel): ModelDraft => ({
  id: model.id,
  name: model.name === model.id ? '' : model.name,
  contextWindow: String(model.contextWindow),
  maxTokens: String(model.maxTokens),
  vision: model.vision === true,
  nativeDocuments: model.nativeDocuments === true,
  documentMode: DOCUMENT_MODES.includes(model.documentMode) ? model.documentMode : 'auto',
  thinking: Array.isArray(model.reasoning) && model.reasoning.some((level) => level !== 'off'),
  search: model.search === 'none' ? 'none' : 'client',
  prefix: model.prefix === true,
})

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
    nativeDocuments: model.nativeDocuments,
    documentMode: model.documentMode,
    reasoning: model.thinking ? ['off', 'low', 'high', 'max'] : ['off'],
    search: model.search,
    prefix: model.prefix,
  })),
})

const formatTokens = (value: string) => {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number.toLocaleString() : value
}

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
  const [pulling, setPulling] = useState(false)
  const [pullError, setPullError] = useState<string | null>(null)
  const [pullNote, setPullNote] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<number | null>(null)
  const [filter, setFilter] = useState('')
  const [candidates, setCandidates] = useState<ProviderModel[] | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [candidateFilter, setCandidateFilter] = useState('')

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
    setExpanded((current) =>
      current === index ? null : current !== null && current > index ? current - 1 : current
    )
  }

  const addModel = () => {
    setFilter('')
    setExpanded(draft.models.length)
    setDraft((current) => ({ ...current, models: [...current.models, emptyModel()] }))
  }

  /** 拉取只生成候选列表，由用户勾选需要添加的模型。 */
  const pullModels = async () => {
    if (pulling) {
      return
    }
    if (!draft.baseUrl.trim()) {
      setPullError(t('providerBaseUrlRequired'))
      return
    }
    if (!provider && !draft.apiKey.trim()) {
      setPullError(t('providerApiKeyRequired'))
      return
    }
    setPulling(true)
    setPullError(null)
    setPullNote(null)
    try {
      const response = await fetch('/api/v1/providers/models', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: provider?.id,
          kind: draft.kind,
          baseUrl: draft.baseUrl,
          apiKey: draft.apiKey,
          allowPrivateNetwork: draft.allowPrivateNetwork,
        }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      const body = (await response.json()) as {
        models?: ProviderModel[]
        truncated?: boolean
        skipped?: number
      }
      const fetched = Array.isArray(body.models) ? body.models : []
      if (fetched.length === 0) {
        throw new Error(t('providerPullEmpty'))
      }
      setCandidates(fetched)
      setSelected(new Set())
      setCandidateFilter('')
      setExpanded(null)
      setFilter('')
      setPullNote(
        t(
          body.truncated
            ? 'providerPulledTruncated'
            : body.skipped
              ? 'providerPulledSkipped'
              : 'providerPulled',
          { count: fetched.length, skipped: body.skipped ?? 0 }
        )
      )
    } catch (reason) {
      setPullError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPulling(false)
    }
  }

  const toggleCandidate = (id: string) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) {
        next.delete(id)
      } else {
        next.add(id)
      }
      return next
    })
  }

  const selectVisibleCandidates = () => {
    setSelected((current) => {
      const next = new Set(current)
      for (const model of visibleCandidates) {
        next.add(model.id)
      }
      return next
    })
  }

  const clearCandidates = () => setSelected(new Set())

  const cancelCandidates = () => {
    setCandidates(null)
    setSelected(new Set())
    setCandidateFilter('')
  }

  const addSelected = () => {
    if (!candidates) {
      return
    }
    const chosen = candidates.filter((model) => selected.has(model.id))
    const kept = draft.models.filter((model) => model.id.trim())
    const existing = new Set(kept.map((model) => model.id.trim()))
    const additions = chosen
      .filter((model) => !existing.has(model.id))
      .map(fetchedToDraft)
    setDraft({ ...draft, models: [...kept, ...additions] })
    setExpanded(null)
    setFilter('')
    setPullNote(
      additions.length > 0
        ? t('providerAddedSelected', { count: additions.length })
        : t('providerAddedNone')
    )
    cancelCandidates()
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

  const loweredFilter = filter.trim().toLowerCase()
  const visibleModels = draft.models
    .map((model, index) => ({ model, index }))
    .filter(
      ({ model }) =>
        !loweredFilter || `${model.id} ${model.name}`.toLowerCase().includes(loweredFilter)
    )
  const loweredCandidateFilter = candidateFilter.trim().toLowerCase()
  const visibleCandidates = (candidates ?? []).filter(
    (model) =>
      !loweredCandidateFilter ||
      `${model.id} ${model.name}`.toLowerCase().includes(loweredCandidateFilter)
  )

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
          <Button
            variant="primary"
            size="m"
            onClick={() => void save()}
            disabled={busy || pulling || candidates !== null}
          >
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
                  ...(kind === 'openai-chat' ? { nativeDocuments: false } : {}),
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
        <div className={styles.switchRow}>
          <div className={styles.switchText}>
            <span className={styles.switchLabel}>{t('providerAllowPrivate')}</span>
            <span className={styles.hint}>{t('providerAllowPrivateHint')}</span>
          </div>
          <Switch
            checked={draft.allowPrivateNetwork}
            onChange={(allowPrivateNetwork) => setDraft({ ...draft, allowPrivateNetwork })}
            label={t('providerAllowPrivate')}
          />
        </div>

        <div className={styles.modelsHeader}>
          <span>
            {t('providerModels')}
            {draft.models.length > 0 ? ` · ${draft.models.length}` : ''}
          </span>
          <div className={styles.modelsTools}>
            <Button
              variant="outlined"
              size="s"
              disabled={pulling}
              onClick={() => void pullModels()}
            >
              {t(pulling ? 'providerPulling' : 'providerPullModels')}
            </Button>
            <Button variant="outlined" size="s" onClick={addModel}>
              {t('providerAddModel')}
            </Button>
          </div>
        </div>
        <p className={styles.hint}>{t('providerPullHint')}</p>
        <p className={styles.hint}>{t('providerDocumentModeHint')}</p>
        {pullError ? (
          <p className={styles.error} role="alert">
            {pullError}
          </p>
        ) : null}
        {pullNote ? <p className={styles.pullNote}>{pullNote}</p> : null}
        {candidates ? (
          <div
            className={styles.candidates}
            role="group"
            aria-label={t('providerCandidatesTitle')}
          >
            <div className={styles.candidatesHeader}>
              <span className={styles.candidatesTitle}>{t('providerCandidatesTitle')}</span>
              <div className={styles.modelsTools}>
                <Button variant="outlined" size="s" onClick={selectVisibleCandidates}>
                  {t('providerSelectAll')}
                </Button>
                <Button variant="outlined" size="s" onClick={clearCandidates}>
                  {t('providerSelectNone')}
                </Button>
              </div>
            </div>
            <p className={styles.hint}>{t('providerCandidatesHint')}</p>
            {candidates.length > 8 ? (
              <input
                className={styles.filterInput}
                value={candidateFilter}
                placeholder={t('providerFilterModels')}
                aria-label={t('providerFilterModels')}
                onChange={(event) => setCandidateFilter(event.target.value)}
              />
            ) : null}
            <div className={styles.candidateList}>
              {visibleCandidates.map((model) => {
                const capabilities = [
                  model.vision ? t('providerVision') : null,
                  model.nativeDocuments ? t('providerNativeDocuments') : null,
                  t(DOCUMENT_MODE_LABELS[model.documentMode]),
                  model.reasoning.some((level) => level !== 'off')
                    ? t('providerThinking')
                    : null,
                  model.prefix ? t('providerPrefix') : null,
                  model.search === 'none' ? t('providerSearchNone') : null,
                ]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <label key={model.id} className={styles.candidate}>
                    <input
                      type="checkbox"
                      checked={selected.has(model.id)}
                      onChange={() => toggleCandidate(model.id)}
                    />
                    <span className={styles.candidateMain}>
                      <span className={styles.modelTitle}>{model.name}</span>
                      <span className={styles.modelMeta}>
                        {[
                          model.id,
                          `${formatTokens(String(model.contextWindow))} tokens`,
                          capabilities,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                  </label>
                )
              })}
              {visibleCandidates.length === 0 ? (
                <p className={styles.empty}>{t('providerFilterEmpty')}</p>
              ) : null}
            </div>
            <div className={styles.candidatesFooter}>
              <Button
                variant="primary"
                size="s"
                disabled={selected.size === 0}
                onClick={addSelected}
              >
                {t('providerAddSelected', { count: selected.size })}
              </Button>
              <Button variant="outlined" size="s" onClick={cancelCandidates}>
                {t('cancel')}
              </Button>
            </div>
          </div>
        ) : null}
        {draft.models.length > 6 ? (
          <input
            className={styles.filterInput}
            value={filter}
            placeholder={t('providerFilterModels')}
            aria-label={t('providerFilterModels')}
            onChange={(event) => setFilter(event.target.value)}
          />
        ) : null}
        {draft.models.length === 0 ? (
          <p className={styles.empty}>{t('providerNoModels')}</p>
        ) : null}
        {draft.models.length > 0 && visibleModels.length === 0 ? (
          <p className={styles.empty}>{t('providerFilterEmpty')}</p>
        ) : null}

        <div className={styles.modelList}>
          {visibleModels.map(({ model, index }) => {
            const open = expanded === index
            const capabilities = [
              model.vision ? t('providerVision') : null,
              model.nativeDocuments ? t('providerNativeDocuments') : null,
              t(DOCUMENT_MODE_LABELS[model.documentMode]),
              model.thinking ? t('providerThinking') : null,
              model.prefix ? t('providerPrefix') : null,
              model.search === 'none' ? t('providerSearchNone') : null,
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <div key={index} className={styles.modelRow}>
                <button
                  type="button"
                  className={styles.modelSummary}
                  aria-expanded={open}
                  aria-label={t(open ? 'providerCollapseModel' : 'providerExpandModel', {
                    name: model.name.trim() || model.id.trim() || t('providerModelUntitled'),
                  })}
                  onClick={() => setExpanded(open ? null : index)}
                >
                  <span className={styles.modelSummaryMain}>
                    <span className={styles.modelTitle}>
                      {model.name.trim() || model.id.trim() || t('providerModelUntitled')}
                    </span>
                    <span className={styles.modelMeta}>
                      {[
                        model.id.trim() || t('providerModelIdMissing'),
                        `${formatTokens(model.contextWindow)} tokens`,
                        capabilities,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                  <span
                    className={clsx(styles.modelChevron, open && styles.modelChevronOpen)}
                  >
                    <IconChevronDownOutline14 />
                  </span>
                </button>
                {open ? (
                  <div className={styles.modelDetails}>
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
                <div className={styles.flagRow}>
                  <span>{t('providerVision')}</span>
                  <Switch
                    checked={model.vision}
                    onChange={(vision) =>
                      updateModel(index, {
                        vision,
                        ...(!vision && model.documentMode === 'images'
                          ? { documentMode: 'auto' }
                          : {}),
                      })
                    }
                    label={t('providerVision')}
                  />
                </div>
                <div className={styles.flagRow}>
                  <span>{t('providerNativeDocuments')}</span>
                  <Switch
                    checked={model.nativeDocuments}
                    onChange={(nativeDocuments) => updateModel(index, { nativeDocuments })}
                    disabled={draft.kind === 'openai-chat'}
                    label={t('providerNativeDocuments')}
                  />
                </div>
                <label className={styles.inlineField}>
                  {t('providerDocumentMode')}
                  <Select
                    ariaLabel={t('providerDocumentMode')}
                    value={model.documentMode}
                    options={DOCUMENT_MODES.map((mode) => ({
                      value: mode,
                      label: t(DOCUMENT_MODE_LABELS[mode]),
                      disabled: mode === 'images' && !model.vision,
                    }))}
                    onChange={(documentMode) => updateModel(index, { documentMode })}
                  />
                </label>
                <div className={styles.flagRow}>
                  <span>{t('providerThinking')}</span>
                  <Switch
                    checked={model.thinking}
                    onChange={(thinking) => updateModel(index, { thinking })}
                    label={t('providerThinking')}
                  />
                </div>
                <div className={styles.flagRow}>
                  <span>{t('providerPrefix')}</span>
                  <Switch
                    checked={model.prefix}
                    onChange={(prefix) => updateModel(index, { prefix })}
                    disabled={draft.kind !== 'anthropic'}
                    label={t('providerPrefix')}
                  />
                </div>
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
                ) : null}
              </div>
            )
          })}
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
