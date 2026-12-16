import { useState, type ReactNode } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { copyText } from '../../utils/clipboard.js'
import { CodeBlock as ChatCodeBlock } from '../markdown/CodeBlock.js'
import styles from './dshPrimitivesShim.module.css'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 兼容 DSH UI primitives 的剪贴板接口，供 GenUI 内嵌按钮直接使用。 */
export const writeClipboard = (text: string): Promise<boolean> => copyText(text)

/** 兼容 DSH CodeBlock：复用站点自身的代码高亮与复制按钮。 */
export function CodeBlock({ code, lang }: { code?: unknown; lang?: unknown }): ReactNode {
  const source = typeof code === 'string' ? code : String(code ?? '')
  const info = typeof lang === 'string' && lang.trim() ? lang.trim() : 'text'
  return <ChatCodeBlock code={source} infostring={info} />
}

type ShimDiff = { path: string; oldText: string | null; newText: string }

/** 兼容 DSH DiffBlock：展示 GenUI `diff` 节点的路径、删除行与新增行。 */
export function DiffBlock({ diffs }: { diffs?: unknown }): ReactNode {
  const t = useTranslate()
  const [copied, setCopied] = useState<number | null>(null)
  const list: ShimDiff[] = Array.isArray(diffs)
    ? diffs.flatMap((item) => {
        if (!isRecord(item) || typeof item.path !== 'string') {
          return []
        }
        return [
          {
            path: item.path,
            oldText: typeof item.oldText === 'string' ? item.oldText : null,
            newText: typeof item.newText === 'string' ? item.newText : '',
          },
        ]
      })
    : []
  if (list.length === 0) {
    return null
  }
  return (
    <div className={styles.diff}>
      {list.map((diff, index) => {
        const oldLines = diff.oldText === null ? [] : diff.oldText.replace(/\r\n?/g, '\n').split('\n')
        const newLines = diff.newText ? diff.newText.replace(/\r\n?/g, '\n').split('\n') : []
        const copySource = [
          ...oldLines.map((line) => `- ${line}`),
          ...newLines.map((line) => `+ ${line}`),
        ].join('\n')
        return (
          <div key={index} className={styles.diffFile}>
            <div className={styles.diffHeader}>
              <span className={styles.diffPath}>{diff.path}</span>
              <button
                type="button"
                className={styles.copyButton}
                onClick={() => {
                  void writeClipboard(copySource).then((ok) => {
                    if (ok) {
                      setCopied(index)
                      window.setTimeout(() => setCopied(null), 1500)
                    }
                  })
                }}
              >
                {copied === index ? t('copied') : t('copy')}
              </button>
            </div>
            {oldLines.map((line, lineIndex) => (
              <div key={`old-${lineIndex}`} className={styles.diffOldLine}>
                <span className={styles.diffMark}>-</span>
                <span>{line || ' '}</span>
              </div>
            ))}
            {newLines.map((line, lineIndex) => (
              <div key={`new-${lineIndex}`} className={styles.diffNewLine}>
                <span className={styles.diffMark}>+</span>
                <span>{line || ' '}</span>
              </div>
            ))}
          </div>
        )
      })}
    </div>
  )
}

/** 兼容 DSH JsonTree：提供格式化 JSON 与复制按钮，避免依赖 DSH 的宿主交互。 */
export function JsonTree({
  data,
  label,
  copyable,
}: {
  data?: unknown
  label?: unknown
  copyable?: unknown
}): ReactNode {
  const t = useTranslate()
  const [copied, setCopied] = useState(false)
  let json: string
  try {
    json = JSON.stringify(data, null, 2) ?? 'null'
  } catch {
    json = String(data)
  }
  return (
    <div className={styles.json}>
      <div className={styles.jsonHeader}>
        <span className={styles.jsonLabel}>{typeof label === 'string' ? label : 'JSON'}</span>
        {copyable ? (
          <button
            type="button"
            className={styles.copyButton}
            onClick={() => {
              void writeClipboard(json).then((ok) => {
                if (ok) {
                  setCopied(true)
                  window.setTimeout(() => setCopied(false), 1500)
                }
              })
            }}
          >
            {copied ? t('copied') : t('copy')}
          </button>
        ) : null}
      </div>
      <div className={styles.jsonBody}>{json}</div>
    </div>
  )
}
