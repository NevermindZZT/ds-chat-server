import { useId } from 'react'
import { WHALE_MARK } from './whaleArt.js'
import styles from './WhaleMark.module.css'

type Props = {
  /** 绘制尺寸（正方形，像素） */
  size?: number
  /** 载入动画：鲸鱼起伏游动，尾部冒出气泡 */
  animated?: boolean
  className?: string
  /** 纯装饰时不要进入辅助技术树，由外层文字承担语义 */
  decorative?: boolean
}

/** DeepSeek 鲸鱼标志；图标、登录页和加载动画共用同一份轮廓。 */
export const WhaleMark = ({
  size = 96,
  animated = false,
  className,
  decorative = false,
}: Props) => {
  const gradientId = useId()
  return (
    <span
      className={[styles.root, animated ? styles.animated : '', className]
        .filter(Boolean)
        .join(' ')}
      style={{ width: size, height: size }}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : 'DeepSeek'}
      aria-hidden={decorative || undefined}
    >
      <svg className={styles.art} viewBox="0 0 128 128" aria-hidden="true">
        <defs>
          <linearGradient id={gradientId} x1="0.15" y1="0" x2="0.75" y2="1">
            <stop offset="0" stopColor="#6E8CFF" />
            <stop offset="0.5" stopColor="#4A67FA" />
            <stop offset="1" stopColor="#2238CE" />
          </linearGradient>
        </defs>
        <path d={WHALE_MARK} fill={`url(#${gradientId})`} fillRule="evenodd" />
      </svg>
      {animated ? (
        <span className={styles.bubbles} aria-hidden="true">
          <span />
          <span />
          <span />
        </span>
      ) : null}
    </span>
  )
}
