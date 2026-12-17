import clsx from 'clsx'
import { WhaleMark } from './WhaleMark.js'
import styles from './BrandLoading.module.css'

/** 启动与加载阶段共用的品牌加载画面：大号动态鲸鱼 + 站点名 + 状态提示。 */
export const BrandLoading = ({
  message,
  fullscreen = false,
  className,
}: {
  message: string
  fullscreen?: boolean
  className?: string
}) => (
  <div
    className={clsx(fullscreen ? styles.fullscreen : styles.inline, className)}
    role="status"
    aria-live="polite"
  >
    <div className={styles.loadingScreen}>
      <span className={styles.loadingMark}>
        <span className={styles.markGlow} aria-hidden="true" />
        <WhaleMark size={140} animated decorative />
      </span>
      <p className={styles.loadingTitle}>DeepSeek Chat</p>
      <p className={styles.loadingText}>{message}</p>
      <span className={styles.loadingDots} aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </div>
  </div>
)
