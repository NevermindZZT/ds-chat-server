import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useAnchoredPosition, useDismiss } from './anchored.js'
import styles from './StatPill.module.css'

/** 浮窗明细的一行；value 为 null 时整行省略。 */
export type StatDetail = { label: string; value: ReactNode | null }

/**
 * 统计胶囊：点击后在触发元素上方打开明细浮窗，点外部或 Esc 关闭。
 * 胶囊与浮窗共用同一份图标和标题，保证会话级与轮次级样式一致。
 */
export const StatPill = ({
  icon,
  label,
  ariaLabel,
  title,
  titleValue,
  panelClassName,
  children,
}: {
  icon: ReactNode
  label: ReactNode
  ariaLabel: string
  title: string
  titleValue?: ReactNode
  panelClassName?: string
  children: ReactNode
}) => {
  const [open, setOpen] = useState(false)
  const { anchorRef, floatingRef, position } = useAnchoredPosition<HTMLSpanElement, HTMLDivElement>(
    open,
    { side: 'top', align: 'start', offset: 8 }
  )
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false))

  return (
    <>
      <span ref={anchorRef} className={styles.anchor}>
        <button
          type="button"
          className={styles.trigger}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {icon}
          <span className={styles.label}>{label}</span>
        </button>
      </span>
      {open
        ? createPortal(
            <div
              ref={floatingRef}
              className={panelClassName ? `${styles.panel} ${panelClassName}` : styles.panel}
              role="dialog"
              aria-label={title}
              style={position ?? { top: 0, left: 0, visibility: 'hidden' }}
            >
              <div className={styles.title}>
                <span className={styles.titleLabel}>
                  {icon}
                  {title}
                </span>
                {titleValue === undefined ? null : (
                  <span className={styles.titleValue}>{titleValue}</span>
                )}
              </div>
              <div className={styles.titleRule} aria-hidden="true" />
              {children}
            </div>,
            document.body
          )
        : null}
    </>
  )
}

/** 浮窗里的两列明细；null 值行直接跳过，缺数据的指标不会留下空行。 */
export const StatDetails = ({ rows }: { rows: StatDetail[] }) => {
  const visible = rows.filter((row) => row.value !== null)
  if (visible.length === 0) {
    return null
  }
  return (
    <dl className={styles.details}>
      {visible.map((row) => (
        <div key={row.label} className={styles.row}>
          <dt>{row.label}</dt>
          <dd>{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}
