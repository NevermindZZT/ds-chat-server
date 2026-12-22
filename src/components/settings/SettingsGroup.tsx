import { useId, type ReactNode } from 'react'
import styles from './Settings.module.css'

/** 设置页分组：分组标题 + 圆角卡片，卡片内的行沿用设置页的通用分隔样式。 */
export const SettingsGroup = ({ title, children }: { title: string; children: ReactNode }) => {
  const headingId = useId()
  return (
    <section className={styles.group} aria-labelledby={headingId}>
      <h3 id={headingId} className={styles.groupTitle}>
        {title}
      </h3>
      <div className={styles.groupCard}>{children}</div>
    </section>
  )
}
