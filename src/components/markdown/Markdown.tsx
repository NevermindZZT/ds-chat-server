import { memo, useMemo } from 'react'
import type { Source } from '../../services/chat/view.js'
import { toMdAst } from '../../services/markdown/parse.js'
import { useScrollToBottom } from '../messages/scrollContext.js'
import { GenuiHostProvider, useGenuiHost } from '../genui/GenuiHostContext.js'
import { MarkdownAstRenderer } from './MarkdownAstRenderer.js'
import { useThrottleMarkdownRender } from './useThrottleMarkdownRender.js'
import './markdown.css'
import './highlight.css'

/**
 * 渲染链路：节流 → 解析 AST → 渲染。
 * 传入 sources 时把正文里的 [citation:N] 渲染为角标。
 */
export const Markdown = memo(function Markdown({
  content,
  loading,
  cacheKey,
  className,
  disableLink,
  sources,
  onGenuiAction,
  stateBase,
  disableGenui,
}: {
  content: string
  loading: boolean
  cacheKey: string
  className?: string
  disableLink: boolean
  sources?: Source[]
  onGenuiAction?: (action: string, payload: Record<string, unknown>) => void
  stateBase?: string
  disableGenui?: boolean
}) {
  const scrollToBottom = useScrollToBottom()
  const parentHost = useGenuiHost()
  const throttledMarkdown = useThrottleMarkdownRender(content, loading)
  const ast = useMemo(
    () => (throttledMarkdown ? toMdAst(throttledMarkdown, { sources, disableLink }) : null),
    [throttledMarkdown, sources, disableLink]
  )
  const genuiHost = useMemo(
    () => ({
      action: onGenuiAction ?? parentHost.action,
      stateBase: stateBase ?? (parentHost.stateBase ? `${parentHost.stateBase}:${cacheKey}` : cacheKey),
      disabled: disableGenui === true || parentHost.disabled === true,
    }),
    [
      onGenuiAction,
      parentHost.action,
      parentHost.stateBase,
      parentHost.disabled,
      stateBase,
      cacheKey,
      disableGenui,
    ]
  )
  return ast ? (
    <GenuiHostProvider value={genuiHost}>
      <MarkdownAstRenderer
        key={cacheKey}
        className={className}
        ast={ast}
        loading={loading}
        onUpdate={scrollToBottom}
      />
    </GenuiHostProvider>
  ) : null
})
