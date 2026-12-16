import { Fragment, memo, type ReactNode } from 'react'
import type { PhrasingContent } from 'mdast'
import { toMdAst } from '../../services/markdown/parse.js'
import { safeHref } from '../../services/genui/parse.js'

const renderPhrasing = (node: PhrasingContent, key: number): ReactNode => {
  switch (node.type) {
    case 'text':
      return node.value
    case 'strong':
      return <strong key={key}>{node.children.map(renderPhrasing)}</strong>
    case 'emphasis':
      return <em key={key}>{node.children.map(renderPhrasing)}</em>
    case 'delete':
      return <del key={key}>{node.children.map(renderPhrasing)}</del>
    case 'inlineCode':
      return <code key={key}>{node.value}</code>
    case 'break':
      return <br key={key} />
    case 'html':
      // 模型文本字段中的 HTML 按字面文本展示，不交给浏览器解析。
      return node.value
    case 'link': {
      const href = safeHref(node.url)
      const children = node.children.map(renderPhrasing)
      return href ? (
        <a key={key} href={href} target="_blank" rel="noreferrer">
          {children}
        </a>
      ) : (
        <Fragment key={key}>{children}</Fragment>
      )
    }
    default:
      return null
  }
}

const renderLine = (line: string, key: number): ReactNode => {
  if (!line.trim()) {
    return null
  }
  const ast = toMdAst(line, { sources: undefined, disableLink: false })
  const nodes: ReactNode[] = []
  for (const child of ast.children) {
    if (child.type === 'paragraph' || child.type === 'heading') {
      nodes.push(...child.children.map(renderPhrasing))
    }
  }
  return nodes.length > 0 ? <Fragment key={key}>{nodes}</Fragment> : line
}

/** 行内富文本：仅处理文本字段中的加粗、斜体、删除线、行内代码与安全链接。 */
export const RichText = memo(function RichText({ text }: { text: string }) {
  const lines = text.split(/\r?\n/)
  return (
    <>
      {lines.map((line, index) => (
        <Fragment key={index}>
          {renderLine(line, index)}
          {index < lines.length - 1 ? <br /> : null}
        </Fragment>
      ))}
    </>
  )
})
