import { useTranslate } from '../../i18n/index.js'
import { setGenui, useSettings } from '../../services/settings.js'
import styles from './GenuiSetting.module.css'

/** 账号级 GenUI 开关；默认开启，部署级 GENUI_ENABLED 关闭时仅展示状态。 */
export const GenuiSetting = () => {
  const t = useTranslate()
  const genui = useSettings((state) => state.genui)
  const available = useSettings((state) => state.genuiAvailable)
  return (
    <div className={styles.setting} aria-labelledby="genui-setting-title">
      <div className={styles.row}>
        <div className={styles.text}>
          <div className={styles.label} id="genui-setting-title">
            {t('genuiSettings')}
          </div>
          <div className={styles.description}>
            {t(available ? 'genuiDescription' : 'genuiUnavailable')}
          </div>
        </div>
        <label className={styles.toggle}>
          <input
            type="checkbox"
            checked={available && genui}
            disabled={!available}
            onChange={(event) => setGenui(event.target.checked)}
          />
          <span>{t('genuiEnabled')}</span>
        </label>
      </div>
    </div>
  )
}
