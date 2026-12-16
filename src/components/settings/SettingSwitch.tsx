import { Switch } from '../base/Switch.js'
import settingStyles from './Settings.module.css'
import styles from './SettingSwitch.module.css'

/** 设置页通用开关行：左侧标题与说明，右侧 Switch。 */
export const SettingSwitch = ({
  label,
  description,
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  id,
}: {
  label: string
  description?: string
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  ariaLabel?: string
  id?: string
}) => (
  <div className={settingStyles.cell}>
    <div className={styles.row}>
      <div className={styles.text}>
        <div className={settingStyles.label} id={id}>
          {label}
        </div>
        {description ? <div className={settingStyles.description}>{description}</div> : null}
      </div>
      <Switch
        checked={checked}
        onChange={onChange}
        label={ariaLabel ?? label}
        disabled={disabled}
      />
    </div>
  </div>
)
