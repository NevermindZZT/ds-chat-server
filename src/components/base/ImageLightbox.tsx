import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { IconCloseOutline16 } from './icons.js'
import styles from './ImageLightbox.module.css'

/**
 * 全屏图片预览：图片按比例放大并居中显示，点击遮罩、右上角关闭按钮或按 Esc 关闭。
 * 通过 portal 挂到 body，避免受消息列表的 overflow 和 stacking context 影响。
 */
export const ImageLightbox = ({
  src,
  alt,
  onClose,
}: {
  src: string
  alt: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const closeRef = useRef<HTMLButtonElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    const previouslyFocused = document.activeElement
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCloseRef.current()
      } else if (event.key === 'Tab') {
        // 弹窗内只有一个可聚焦控件，把焦点留在关闭按钮上
        event.preventDefault()
        closeRef.current?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [])

  return createPortal(
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label={alt || t('viewImage')}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <img className={styles.image} src={src} alt={alt} draggable={false} />
      <button
        ref={closeRef}
        type="button"
        className={styles.close}
        aria-label={t('close')}
        title={t('close')}
        onClick={onClose}
      >
        <IconCloseOutline16 />
      </button>
    </div>,
    document.body
  )
}
