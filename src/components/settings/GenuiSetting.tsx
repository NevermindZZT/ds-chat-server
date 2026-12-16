import { useTranslate } from '../../i18n/index.js'
import { setGenui, useSettings } from '../../services/settings.js'
import { SettingSwitch } from './SettingSwitch.js'

/** 账号级 GenUI 开关；默认开启，部署级 GENUI_ENABLED 关闭时仅展示状态。 */
export const GenuiSetting = () => {
  const t = useTranslate()
  const genui = useSettings((state) => state.genui)
  const available = useSettings((state) => state.genuiAvailable)
  return (
    <SettingSwitch
      id="genui-setting-title"
      label={t('genuiSettings')}
      description={t(available ? 'genuiDescription' : 'genuiUnavailable')}
      checked={available && genui}
      disabled={!available}
      onChange={setGenui}
    />
  )
}
