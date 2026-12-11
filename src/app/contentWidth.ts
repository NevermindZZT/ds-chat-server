/**
 * 内容宽度档位：控制聊天内容列、欢迎页与输入框的最大宽度。
 * 「自动」沿用 global.css 的响应式默认值，其余档位把宽度写到根元素变量上。
 */
export type ContentWidth = 'auto' | 'compact' | 'standard' | 'wide' | 'xwide' | 'full'

export const CONTENT_WIDTHS: readonly ContentWidth[] = [
  'auto',
  'compact',
  'standard',
  'wide',
  'xwide',
  'full',
]

export const CONTENT_WIDTH_KEY = 'chat-demo:content-width'

/** 与 global.css 中的 --message-list-max-width 对应；auto 表示交给 CSS 媒体查询。 */
export const CONTENT_WIDTH_VALUES: Record<ContentWidth, string | null> = {
  auto: null,
  compact: '720px',
  standard: '840px',
  wide: '1080px',
  xwide: '1320px',
  full: 'calc(100% - 96px)',
}

/** 移动端布局不跟随档位，避免把窄屏排版拉坏。 */
const NARROW_QUERY = '(max-width: 767px)'

export const isContentWidth = (value: unknown): value is ContentWidth =>
  typeof value === 'string' && (CONTENT_WIDTHS as readonly string[]).includes(value)

export const applyContentWidth = (value: ContentWidth) => {
  const root = document.documentElement
  const width = CONTENT_WIDTH_VALUES[value] ?? null
  if (!width || window.matchMedia(NARROW_QUERY).matches) {
    root.style.removeProperty('--message-list-max-width')
    return
  }
  root.style.setProperty('--message-list-max-width', width)
}

/** 视口跨过窄屏断点时重新应用当前档位。 */
export const watchContentWidth = (getValue: () => ContentWidth) => {
  const query = window.matchMedia(NARROW_QUERY)
  const listener = () => applyContentWidth(getValue())
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}
