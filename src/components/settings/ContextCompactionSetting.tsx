import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import settingStyles from './Settings.module.css'
import { SettingSlider } from './SettingSlider.js'
import { SettingSwitch } from './SettingSwitch.js'
import styles from './ContextCompactionSetting.module.css'

type Settings = {
  autoEnabled: boolean
  triggerRatio: number
  targetRatio: number
  retainRecentTurns: number
}

const DEFAULTS: Settings = {
  autoEnabled: true,
  triggerRatio: 0.8,
  targetRatio: 0.55,
  retainRecentTurns: 4,
}

export const ContextCompactionSetting = () => {
  const t = useTranslate()
  const [settings, setSettings] = useState(DEFAULTS)
  const [status, setStatus] = useState('')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveController = useRef<AbortController | null>(null)
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/v1/settings', { credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error('Unable to load compaction settings.')
        }
        const result = await response.json()
        setSettings({ ...DEFAULTS, ...result.compaction })
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setStatus(error instanceof Error ? error.message : t('contextCompactionFailed'))
        }
      })
    return () => {
      controller.abort()
      if (saveTimer.current) {
        clearTimeout(saveTimer.current)
      }
      saveController.current?.abort()
    }
  }, [t])

  const update = (next: Settings) => {
    setSettings(next)
    setStatus(t('contextSaving'))
    const currentRevision = ++revision.current
    if (saveTimer.current) {
      clearTimeout(saveTimer.current)
    }
    saveController.current?.abort()
    saveTimer.current = setTimeout(async () => {
      const controller = new AbortController()
      saveController.current = controller
      try {
        const response = await fetch('/api/v1/settings/compaction', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(next),
          signal: controller.signal,
        })
        const result = await response.json()
        if (!response.ok) {
          throw new Error(result.error?.message ?? t('contextCompactionFailed'))
        }
        if (currentRevision === revision.current) {
          setSettings(result.compaction)
          setStatus(t('contextSaved'))
        }
      } catch (error) {
        if (!controller.signal.aborted && currentRevision === revision.current) {
          setStatus(error instanceof Error ? error.message : t('contextCompactionFailed'))
        }
      } finally {
        if (saveController.current === controller) {
          saveController.current = null
        }
      }
    }, 450)
  }

  return (
    <div className={styles.list} aria-labelledby="context-compaction-title">
      <SettingSwitch
        id="context-compaction-title"
        label={t('contextCompactionSettings')}
        description={t('contextCompactionDescription')}
        checked={settings.autoEnabled}
        onChange={(autoEnabled) => update({ ...settings, autoEnabled })}
      />
      <SettingSlider
        label={t('contextTriggerRatio')}
        value={Math.round(settings.triggerRatio * 100)}
        min={50}
        max={95}
        step={1}
        display={`${Math.round(settings.triggerRatio * 100)}%`}
        onChange={(value) => update({ ...settings, triggerRatio: value / 100 })}
      />
      <SettingSlider
        label={t('contextTargetRatio')}
        value={Math.round(settings.targetRatio * 100)}
        min={25}
        max={75}
        step={1}
        display={`${Math.round(settings.targetRatio * 100)}%`}
        onChange={(value) => update({ ...settings, targetRatio: value / 100 })}
      />
      <SettingSlider
        label={t('contextRecentTurns')}
        value={settings.retainRecentTurns}
        min={1}
        max={12}
        step={1}
        display={String(settings.retainRecentTurns)}
        onChange={(value) => update({ ...settings, retainRecentTurns: value })}
      />
      {status ? (
        <div className={`${settingStyles.cell} ${styles.status}`} role="status" aria-live="polite">
          {status}
        </div>
      ) : null}
    </div>
  )
}
