import clsx from 'clsx'
import styles from './Switch.module.css'

/** 通用开关：视觉与 aria-checked 状态保持一致。 */
export const Switch = ({
  checked,
  onChange,
  label,
  disabled = false,
  className,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
  className?: string
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    className={clsx(styles.switch, className)}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.thumb} />
  </button>
)
