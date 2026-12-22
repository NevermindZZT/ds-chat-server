import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import settingStyles from './Settings.module.css'
import { SettingSlider } from './SettingSlider.js'
import styles from './RequestRetrySetting.module.css'

/** 与 server/upstream-retry.js 的取值范围保持一致。 */
const MIN_RETRIES = 0
const MAX_RETRIES = 5
const DEFAULT_RETRIES = 2

export const RequestRetrySetting = () => {
  const t = useTranslate()
  const [retries, setRetries] = useState(DEFAULT_RETRIES)
  const [status, setStatus] = useState('')
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveController = useRef<AbortController | null>(null)
  const revision = useRef(0)

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/v1/settings', { credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error('Unable to load request retries.')
        }
        const result = await response.json()
        if (Number.isInteger(result.requestRetries)) {
          setRetries(result.requestRetries)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setStatus(error instanceof Error ? error.message : t('requestRetrySaveFailed'))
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
    setRetries(next)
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
        const response = await fetch('/api/v1/settings/request-retries', {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ retries: next }),
          signal: controller.signal,
        })
        const result = await response.json()
        if (!response.ok) {
          throw new Error(result.error?.message ?? t('requestRetrySaveFailed'))
        }
        if (currentRevision === revision.current) {
          if (Number.isInteger(result.requestRetries)) {
            setRetries(result.requestRetries)
          }
          setStatus(t('requestRetrySaved'))
        }
      } catch (error) {
        if (!controller.signal.aborted && currentRevision === revision.current) {
          setStatus(error instanceof Error ? error.message : t('requestRetrySaveFailed'))
        }
      } finally {
        if (saveController.current === controller) {
          saveController.current = null
        }
      }
    }, 450)
  }

  return (
    <div className={styles.list} aria-labelledby="request-retries-title">
      <div className={settingStyles.cell}>
        <div className={settingStyles.label} id="request-retries-title">
          {t('requestRetrySettings')}
        </div>
        <div className={settingStyles.description}>{t('requestRetryDescription')}</div>
      </div>
      <SettingSlider
        label={t('requestRetryLimit')}
        value={retries}
        min={MIN_RETRIES}
        max={MAX_RETRIES}
        step={1}
        display={String(retries)}
        onChange={update}
      />
      {status ? (
        <div className={`${settingStyles.cell} ${styles.status}`} role="status" aria-live="polite">
          {status}
        </div>
      ) : null}
    </div>
  )
}
