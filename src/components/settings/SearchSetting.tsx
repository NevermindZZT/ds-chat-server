import { useEffect, useState } from 'react'
import { loadModels } from '../../services/models.js'
import { useTranslate } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import styles from './Settings.module.css'
import local from './SearchSetting.module.css'

type Backend = 'auto' | 'deepseek' | 'tavily'
type Depth = 'basic' | 'advanced'

type SearchConfig = {
  backend: Backend
  depth: Depth
  chinesePriority: boolean
  deepseekConfigured: boolean
  tavilyConfigured: boolean
  tavilyFromEnv: boolean
  activeBackend: 'deepseek' | 'tavily' | null
  username: string
}

type TestResult = {
  plan: string | null
  used: number
  limit: number | null
  remaining: number | null
  searchUsage: number
  extractUsage: number
}

const readError = async (response: Response) => {
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
  return body?.error?.message ?? `Request failed (${response.status})`
}

const formatNumber = (value: number) => value.toLocaleString()

export const SearchSetting = () => {
  const t = useTranslate()
  const [config, setConfig] = useState<SearchConfig | null>(null)
  const [backend, setBackend] = useState<Backend>('auto')
  const [depth, setDepth] = useState<Depth>('basic')
  const [chinesePriority, setChinesePriority] = useState(true)
  const [apiKey, setApiKey] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [probing, setProbing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [testStatus, setTestStatus] = useState<string | null>(null)
  const [probeStatus, setProbeStatus] = useState<string | null>(null)

  const applyConfig = (next: SearchConfig) => {
    setConfig(next)
    setBackend(next.backend)
    setDepth(next.depth)
    setChinesePriority(next.chinesePriority)
    setApiKey('')
  }

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch('/api/v1/settings/search', {
          credentials: 'same-origin',
        })
        if (!response.ok) {
          throw new Error(await readError(response))
        }
        if (active) {
          applyConfig((await response.json()) as SearchConfig)
        }
      } catch (reason) {
        if (active) {
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    })()
    return () => {
      active = false
    }
  }, [])

  const dirty =
    config !== null &&
    (backend !== config.backend ||
      depth !== config.depth ||
      chinesePriority !== config.chinesePriority ||
      apiKey.trim().length > 0)

  const save = async (clearTavilyKey = false) => {
    if (saving) {
      return
    }
    setSaving(true)
    setError(null)
    try {
      const response = await fetch('/api/v1/settings/search', {
        method: 'PUT',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          backend,
          depth,
          chinesePriority,
          apiKey: clearTavilyKey ? '' : apiKey,
          clearTavilyKey,
        }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      applyConfig((await response.json()) as SearchConfig)
      await loadModels(true)
      setTestStatus(null)
      setProbeStatus(null)
      showToast(t('searchSaved'))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    if (testing) {
      return
    }
    setTesting(true)
    setError(null)
    setTestStatus(null)
    setProbeStatus(null)
    try {
      const response = await fetch('/api/v1/settings/search/test', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey }),
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      const result = (await response.json()) as TestResult
      const used = formatNumber(result.used)
      const base =
        result.limit === null
          ? t('searchTestOkUnlimited', { used })
          : `${t('searchTestOk', { used, limit: formatNumber(result.limit) })} · ${t(
              'searchCreditsLeft',
              {
                count: formatNumber(
                  result.remaining ?? Math.max(0, result.limit - result.used)
                ),
              }
            )}`
      setTestStatus(dirty ? `${base} · ${t('searchTestNotSaved')}` : base)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setTesting(false)
    }
  }

  const probe = async () => {
    if (probing) {
      return
    }
    setProbing(true)
    setError(null)
    setTestStatus(null)
    setProbeStatus(null)
    try {
      const response = await fetch('/api/v1/settings/search/probe', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (!response.ok) {
        throw new Error(await readError(response))
      }
      const result = (await response.json()) as {
        backend: 'deepseek' | 'tavily'
        count: number
        results?: { title?: string; url?: string }[]
      }
      const backendName = result.backend === 'tavily' ? 'Tavily' : 'DeepSeek'
      const title = result.results?.[0]?.title
      setProbeStatus(
        title
          ? `${t('searchProbeOk', {
              backend: backendName,
              count: result.count,
            })} · ${t('searchProbeFirst', { title })}`
          : t('searchProbeOk', { backend: backendName, count: result.count })
      )
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setProbing(false)
    }
  }

  if (loading) {
    return (
      <div className={styles.cell}>
        <div className={styles.label}>{t('searchSettings')}</div>
        <div className={styles.description}>{t('searchLoading')}</div>
      </div>
    )
  }

  const activeLabel =
    config?.activeBackend === 'deepseek'
      ? t('searchActiveDeepSeek')
      : config?.activeBackend === 'tavily'
        ? t('searchActiveTavily')
        : t('searchNotConfigured')

  return (
    <>
      <div className={styles.cell}>
        <div className={styles.label}>{t('searchSettings')}</div>
        <div className={styles.description}>{t('searchSettingsDescription')}</div>
        <div className={local.active}>{activeLabel}</div>
        <div className={local.account}>
          {t('searchAccount', { username: config?.username ?? '—' })}
        </div>
        {backend === 'auto' &&
        config?.deepseekConfigured &&
        (config.tavilyConfigured || apiKey.trim()) ? (
          <div className={local.autoNote}>{t('searchAutoUsesDeepSeek')}</div>
        ) : null}
      </div>

      <div className={styles.cell}>
        <div className={styles.row}>
          <div className={styles.text}>
            <div className={styles.label}>{t('searchBackend')}</div>
            <div className={styles.description}>{t('searchBackendHint')}</div>
          </div>
          <Select
            ariaLabel={t('searchBackend')}
            value={backend}
            options={[
              { value: 'auto', label: t('searchBackendAuto') },
              { value: 'deepseek', label: t('searchBackendDeepSeek') },
              { value: 'tavily', label: t('searchBackendTavily') },
            ]}
            onChange={(value) => setBackend(value as Backend)}
          />
        </div>
        <div className={local.meta}>
          {config?.deepseekConfigured
            ? t('searchDeepSeekConfigured')
            : t('searchDeepSeekNotConfigured')}
        </div>
      </div>

      {backend !== 'deepseek' ? (
        <div className={styles.cell}>
          <div className={styles.label}>{t('searchTavilyKey')}</div>
          <div className={local.keyRow}>
            <input
              className={local.keyInput}
              type="password"
              autoComplete="off"
              value={apiKey}
              placeholder={
                config?.tavilyConfigured
                  ? config.tavilyFromEnv
                    ? t('searchTavilyKeyEnv')
                    : t('searchTavilyKeyKeep')
                  : 'tvly-...'
              }
              onChange={(event) => setApiKey(event.target.value)}
            />
            {config?.tavilyConfigured && !config.tavilyFromEnv ? (
              <Button
                variant="outlined"
                size="m"
                disabled={saving}
                onClick={() => void save(true)}
              >
                {t('searchClearKey')}
              </Button>
            ) : null}
          </div>
          <div className={styles.description}>{t('searchTavilyFree')}</div>
        </div>
      ) : null}

      {backend !== 'deepseek' ? (
        <div className={styles.cell}>
          <div className={styles.row}>
            <div className={styles.text}>
              <div className={styles.label}>{t('searchDepth')}</div>
              <div className={styles.description}>{t('searchDepthHint')}</div>
            </div>
            <Select
              ariaLabel={t('searchDepth')}
              value={depth}
              options={[
                { value: 'basic', label: t('searchDepthBasic') },
                { value: 'advanced', label: t('searchDepthAdvanced') },
              ]}
              onChange={(value) => setDepth(value as Depth)}
            />
          </div>
          <label className={local.toggle}>
            <input
              type="checkbox"
              checked={chinesePriority}
              onChange={(event) => setChinesePriority(event.target.checked)}
            />
            {t('searchChinesePriority')}
          </label>
          <div className={styles.description}>{t('searchChinesePriorityHint')}</div>
        </div>
      ) : null}

      <div className={styles.cell}>
        {dirty ? <div className={local.unsaved}>{t('searchUnsaved')}</div> : null}
        <div className={local.actions}>
          <Button
            variant="outlined"
            size="m"
            disabled={testing || (!apiKey.trim() && !config?.tavilyConfigured)}
            onClick={() => void test()}
          >
            {t(testing ? 'searchTesting' : 'searchTest')}
          </Button>
          <Button
            variant="outlined"
            size="m"
            disabled={probing || dirty || !config?.activeBackend}
            onClick={() => void probe()}
          >
            {t(probing ? 'searchProbing' : 'searchProbe')}
          </Button>
          <Button variant="primary" size="m" disabled={saving} onClick={() => void save()}>
            {t(saving ? 'searchSaving' : 'searchSave')}
          </Button>
        </div>
        <div className={styles.description}>{t('searchProbeHint')}</div>
        {testStatus ? <div className={local.status}>{testStatus}</div> : null}
        {probeStatus ? <div className={local.status}>{probeStatus}</div> : null}
        {error ? (
          <div className={styles.error} role="alert">
            {error}
          </div>
        ) : null}
      </div>
    </>
  )
}
