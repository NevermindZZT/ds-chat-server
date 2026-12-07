/**
 * 关闭 index.html 内联的首屏骨架。
 *
 * 骨架在 HTML 里就可见，因此脚本下载、解析、React 首次渲染这段时间不再是一片空白。
 * 这里等两个动画帧后再淡出：此时 React 首帧已经提交，淡出过程不会露出空白。
 */
const SPLASH_ID = 'boot-splash'
const FADE_FALLBACK_MS = 400

export function dismissBootSplash() {
  if (typeof document === 'undefined') {
    return
  }
  const splash = document.getElementById(SPLASH_ID)
  if (!splash) {
    return
  }
  const remove = () => splash.remove()
  const nextFrame = (callback: () => void) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(callback)
      return
    }
    setTimeout(callback, 16)
  }
  nextFrame(() =>
    nextFrame(() => {
      splash.dataset.hidden = 'true'
      splash.addEventListener('transitionend', remove, { once: true })
      // 减少动效或动画被跳过时 transitionend 不会触发，用定时器兜底。
      setTimeout(remove, FADE_FALLBACK_MS)
    })
  )
}
