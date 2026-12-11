import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import settingStyles from './Settings.module.css'
import styles from './ToolLimitSetting.module.css'

/** 与 server/tooling.js 的取值范围保持一致；默认值由部署侧 MAX_TOOL_ROUNDS 决定。 */
const MIN_ROUNDS = 1
const MAX_ROUNDS = 40
const DEFAULT_ROUNDS = 16

export const ToolLimitSetting = () => {
  const t = useTranslate()
  const [rounds, setRounds] = useState(DEFAULT_ROUNDS)
  const [status, setStatus] = useState('')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveController = useRef<AbortController | null>(null)
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/v1/settings', { credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error('Unable to load tool rounds.')
        }
        const result = await response.json()
        if (Number.isInteger(result.toolRounds)) {
          setRounds(result.toolRounds)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setStatus(error instanceof Error ? error.message : t('toolRoundSaveFailed'))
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

  const update = (next: number) => {
    setRounds(next)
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
        const response = await fetch('/api/v1/settings/tool-rounds', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rounds: next }),
          signal: controller.signal,
        })
        const result = await response.json()
        if (!response.ok) {
          throw new Error(result.error?.message ?? t('toolRoundSaveFailed'))
        }
        if (currentRevision === revision.current) {
          if (Number.isInteger(result.toolRounds)) {
            setRounds(result.toolRounds)
          }
          setStatus(t('toolRoundSaved'))
        }
      } catch (error) {
        if (!controller.signal.aborted && currentRevision === revision.current) {
          setStatus(error instanceof Error ? error.message : t('toolRoundSaveFailed'))
        }
      } finally {
        if (saveController.current === controller) {
          saveController.current = null
        }
      }
    }, 450)
  }

  return (
    <div className={styles.list} aria-labelledby="tool-rounds-title">
      <div className={settingStyles.cell}>
        <div className={settingStyles.label} id="tool-rounds-title">
          {t('toolRoundSettings')}
        </div>
        <div className={settingStyles.description}>{t('toolRoundDescription')}</div>
      </div>
      <div className={`${settingStyles.cell} ${styles.rangeCell}`}>
        <div className={styles.rangeLabel}>
          <span className={settingStyles.label}>{t('toolRoundLimit')}</span>
          <b>{rounds}</b>
        </div>
        <input
          aria-label={t('toolRoundLimit')}
          type="range"
          min={MIN_ROUNDS}
          max={MAX_ROUNDS}
          step={1}
          value={rounds}
          onChange={(event) => update(Number(event.target.value))}
        />
      </div>
      <div className={`${settingStyles.cell} ${styles.status}`} role="status" aria-live="polite">
        {status}
      </div>
    </div>
  )
}
