import type { CSSProperties } from 'react'
import clsx from 'clsx'
import settingStyles from './Settings.module.css'
import styles from './SettingSlider.module.css'

/** 设置页通用滑块：品牌色进度轨道 + 统一圆形手柄。 */
export const SettingSlider = ({
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  display: string
  onChange: (value: number) => void
}) => {
  const ratio = max > min ? (value - min) / (max - min) : 0
  const fill = `${Math.min(100, Math.max(0, ratio * 100))}%`
  return (
    <div className={clsx(settingStyles.cell, styles.cell)}>
      <div className={styles.head}>
        <span className={styles.label}>{label}</span>
        <span className={styles.value}>{display}</span>
      </div>
      <input
        className={styles.range}
        type="range"
        aria-label={label}
        aria-valuetext={display}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        style={{ '--range-fill': fill } as CSSProperties}
      />
    </div>
  )
}
