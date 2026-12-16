import { memo, useMemo, type CSSProperties, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  parseGenuiSpec,
  type GenuiAlign,
  type GenuiBadgeNode,
  type GenuiBadgeTone,
  type GenuiCalloutTone,
  type GenuiCardTone,
  type GenuiGridNode,
  type GenuiLayoutNode,
  type GenuiNode,
  type GenuiTextNode,
  type GenuiTextSize,
  type GenuiTone,
} from '../../services/genui/parse.js'
import { useSettings } from '../../services/settings.js'
import { CodeBlock } from '../markdown/CodeBlock.js'
import { GenUIChart } from './GenUIChart.js'
import { RichText } from './RichText.js'
import styles from './GenUIBlock.module.css'

const TEXT_SIZE_CLASS: Record<GenuiTextSize, string> = {
  display: styles.textDisplay,
  h1: styles.textH1,
  h2: styles.textH2,
  h3: styles.textH3,
  body: styles.textBody,
  muted: styles.textMuted,
  caption: styles.textCaption,
}

const TEXT_TONE_CLASS: Record<GenuiTone, string> = {
  info: styles.textInfo,
  success: styles.textSuccess,
  warning: styles.textWarning,
  danger: styles.textDanger,
  muted: styles.textMuted,
}

const ALIGN_CLASS: Record<GenuiAlign, string> = {
  left: styles.alignLeft,
  center: styles.alignCenter,
  right: styles.alignRight,
}

const BADGE_TONE_CLASS: Record<GenuiBadgeTone, string> = {
  success: styles.badgeSuccess,
  warning: styles.badgeWarning,
  danger: styles.badgeDanger,
  accent: styles.badgeAccent,
  info: styles.badgeInfo,
  muted: styles.badgeMuted,
}

const CARD_TONE_CLASS: Record<GenuiCardTone, string> = {
  info: styles.cardInfo,
  success: styles.cardSuccess,
  warning: styles.cardWarning,
  danger: styles.cardDanger,
}

const CALLOUT_TONE_CLASS: Record<GenuiCalloutTone, string> = {
  info: styles.calloutInfo,
  success: styles.calloutSuccess,
  warning: styles.calloutWarning,
  error: styles.calloutError,
}

const justifyClass = (justify?: GenuiLayoutNode['justify']): string | undefined => {
  if (justify === 'center') {
    return styles.justifyCenter
  }
  if (justify === 'end') {
    return styles.justifyEnd
  }
  if (justify === 'between') {
    return styles.justifyBetween
  }
  return undefined
}

const deltaClass = (delta?: string): string | undefined => {
  if (!delta) {
    return undefined
  }
  const trimmed = delta.trim()
  if (trimmed.startsWith('+')) {
    return styles.deltaUp
  }
  if (trimmed.startsWith('-')) {
    return styles.deltaDown
  }
  return styles.deltaNeutral
}

const Sparkline = ({ values }: { values: number[] }) => {
  const min = Math.min(...values)
  const max = Math.max(...values)
  const range = max - min || 1
  const points = values
    .map((value, index) => {
      const x = (index / Math.max(1, values.length - 1)) * 72
      const y = 20 - ((value - min) / range) * 18
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
  return (
    <svg className={styles.spark} viewBox="0 0 72 22" aria-hidden="true">
      <polyline points={points} className={styles.sparkLine} />
    </svg>
  )
}

const TextNodeView = ({ node }: { node: GenuiTextNode }) => (
  <div
    className={clsx(
      styles.text,
      TEXT_SIZE_CLASS[node.size],
      node.tone ? TEXT_TONE_CLASS[node.tone] : undefined,
      node.align ? ALIGN_CLASS[node.align] : undefined,
      node.mono ? styles.mono : undefined
    )}
  >
    <RichText text={node.content} />
  </div>
)

const LayoutNodeView = ({ node }: { node: GenuiLayoutNode }) => {
  const style: CSSProperties = {}
  if (node.gap !== undefined) {
    style.gap = node.gap
  }
  if (node.width !== undefined) {
    style.width = `${node.width}%`
  }
  return (
    <div
      className={clsx(
        node.type === 'row' ? styles.row : styles.col,
        node.type === 'row' && node.wrap && styles.rowWrap,
        node.type === 'row' && justifyClass(node.justify),
        node.type === 'col' && node.width !== undefined && styles.fixedWidth
      )}
      style={style}
    >
      <Nodes nodes={node.items} />
    </div>
  )
}

const GridNodeView = ({ node }: { node: GenuiGridNode }) => (
  <div
    className={styles.grid}
    style={{ gridTemplateColumns: `repeat(${node.cols}, minmax(0, 1fr))` }}
  >
    {node.items.map((child, index) => (
      <div
        key={index}
        className={styles.gridCell}
        style={child.span ? { gridColumn: `span ${Math.min(node.cols, child.span)}` } : undefined}
      >
        <NodeView node={child} />
      </div>
    ))}
  </div>
)

const CardNodeView = ({ node }: { node: Extract<GenuiNode, { type: 'card' }> }) => (
  <div
    className={clsx(
      styles.card,
      node.tone ? CARD_TONE_CLASS[node.tone] : undefined,
      node.flat && styles.cardFlat
    )}
  >
    {node.title ? (
      <div className={styles.cardTitle}>
        <RichText text={node.title} />
      </div>
    ) : null}
    <div className={styles.cardBody}>
      <Nodes nodes={node.items} />
    </div>
  </div>
)

const BadgeNodeView = ({ node }: { node: GenuiBadgeNode }) => (
  <span className={clsx(styles.badge, BADGE_TONE_CLASS[node.tone])}>
    <RichText text={node.label} />
  </span>
)

const ProgressNodeView = ({ node }: { node: Extract<GenuiNode, { type: 'progress' }> }) => (
  <div className={styles.progress}>
    {node.label || node.valueLabel ? (
      <div className={styles.progressHead}>
        <span>{node.label ? <RichText text={node.label} /> : null}</span>
        <span className={styles.progressValue}>
          {node.valueLabel ?? `${Math.round(node.value)}%`}
        </span>
      </div>
    ) : null}
    <div
      className={styles.progressTrack}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(node.value)}
      aria-label={node.label || undefined}
    >
      <span className={styles.progressFill} style={{ width: `${node.value}%` }} />
    </div>
  </div>
)

const TableNodeView = ({ node }: { node: Extract<GenuiNode, { type: 'table' }> }) => (
  <div className={styles.tableWrap}>
    <table className={styles.table}>
      <thead>
        <tr>
          {node.columns.map((column, index) => (
            <th key={index} scope="col">
              <RichText text={column} />
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {node.rows.map((row, rowIndex) => (
          <tr key={rowIndex}>
            {row.map((cell, cellIndex) => {
              const type = node.types[cellIndex] ?? 'text'
              if (type === 'num') {
                return (
                  <td key={cellIndex} className={styles.cellNum}>
                    {cell}
                  </td>
                )
              }
              if (type === 'badge') {
                return (
                  <td key={cellIndex}>
                    <span className={clsx(styles.badge, styles.badgeMuted)}>
                      <RichText text={cell} />
                    </span>
                  </td>
                )
              }
              if (type === 'delta') {
                return (
                  <td key={cellIndex} className={clsx(styles.cellNum, deltaClass(cell))}>
                    <RichText text={cell} />
                  </td>
                )
              }
              return (
                <td key={cellIndex}>
                  <RichText text={cell} />
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
)

const DiffNodeView = ({ node }: { node: Extract<GenuiNode, { type: 'diff' }> }) => {
  const split = (text: string): string[] => text.replace(/\r\n?/g, '\n').split('\n').slice(0, 300)
  return (
    <div className={styles.diff}>
      {node.diffs.map((diff, diffIndex) => (
        <div key={diffIndex} className={styles.diffFile}>
          <div className={styles.diffPath}>{diff.path}</div>
          {diff.oldText !== null && diff.oldText !== ''
            ? split(diff.oldText).map((line, index) => (
                <div key={`old-${index}`} className={styles.diffOldLine}>
                  <span className={styles.diffMark}>-</span>
                  <span>{line || ' '}</span>
                </div>
              ))
            : null}
          {diff.newText !== ''
            ? split(diff.newText).map((line, index) => (
                <div key={`new-${index}`} className={styles.diffNewLine}>
                  <span className={styles.diffMark}>+</span>
                  <span>{line || ' '}</span>
                </div>
              ))
            : null}
        </div>
      ))}
    </div>
  )
}

const NodeView = ({ node }: { node: GenuiNode }): ReactNode => {
  switch (node.type) {
    case 'text':
      return <TextNodeView node={node} />
    case 'row':
    case 'col':
      return <LayoutNodeView node={node} />
    case 'grid':
      return <GridNodeView node={node} />
    case 'card':
      return <CardNodeView node={node} />
    case 'divider':
      return (
        <div className={styles.divider} role="separator">
          {node.label ? (
            <>
              <span className={styles.dividerLine} />
              <span className={styles.dividerLabel}>
                <RichText text={node.label} />
              </span>
              <span className={styles.dividerLine} />
            </>
          ) : (
            <span className={styles.dividerLine} />
          )}
        </div>
      )
    case 'spacer':
      return <div className={styles.spacer} aria-hidden="true" />
    case 'list':
      return (
        <ul className={styles.list}>
          {node.items.map((item, index) => (
            <li key={index} className={styles.listItem}>
              {item.title ? (
                <span className={styles.listTitle}>
                  <RichText text={item.title} />
                </span>
              ) : null}
              {item.desc ? (
                <span className={styles.listDesc}>
                  <RichText text={item.desc} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )
    case 'keyvalue':
      return (
        <dl className={styles.keyvalue}>
          {node.pairs.map((pair, index) => (
            <div key={index} className={styles.kvRow}>
              <dt>{pair.key}</dt>
              <dd>
                <RichText text={pair.value} />
              </dd>
            </div>
          ))}
        </dl>
      )
    case 'callout':
      return (
        <div className={clsx(styles.callout, CALLOUT_TONE_CLASS[node.tone])}>
          {node.title ? (
            <div className={styles.calloutTitle}>
              <RichText text={node.title} />
            </div>
          ) : null}
          <div className={styles.calloutContent}>
            <RichText text={node.content} />
          </div>
        </div>
      )
    case 'badge':
      return <BadgeNodeView node={node} />
    case 'stat':
      return (
        <div className={clsx(styles.stat, node.size === 'hero' && styles.statHero)}>
          <div className={styles.statLabel}>
            <RichText text={node.label} />
          </div>
          <div className={styles.statValue}>{node.value}</div>
          {node.delta || node.spark ? (
            <div className={styles.statFoot}>
              {node.delta ? (
                <span className={clsx(styles.statDelta, deltaClass(node.delta))}>{node.delta}</span>
              ) : null}
              {node.spark ? <Sparkline values={node.spark} /> : null}
            </div>
          ) : null}
        </div>
      )
    case 'progress':
      return <ProgressNodeView node={node} />
    case 'steps':
      return (
        <ol className={styles.steps}>
          {node.steps.map((step, index) => {
            const done = node.current !== undefined && index < node.current
            const current = node.current !== undefined && index === node.current
            return (
              <li
                key={index}
                className={clsx(
                  styles.step,
                  done && styles.stepDone,
                  current && styles.stepCurrent
                )}
                aria-current={current ? 'step' : undefined}
              >
                <span className={styles.stepIndex} aria-hidden="true">
                  {done ? '✓' : index + 1}
                </span>
                <span className={styles.stepText}>
                  <span className={styles.stepTitle}>
                    <RichText text={step.title} />
                  </span>
                  {step.desc ? (
                    <span className={styles.stepDesc}>
                      <RichText text={step.desc} />
                    </span>
                  ) : null}
                </span>
              </li>
            )
          })}
        </ol>
      )
    case 'timeline':
      return (
        <ol className={styles.timeline}>
          {node.items.map((item, index) => (
            <li key={index} className={styles.timelineItem}>
              {item.time ? <div className={styles.timelineTime}>{item.time}</div> : null}
              <div className={styles.timelineTitle}>
                <RichText text={item.title} />
              </div>
              {item.desc ? (
                <div className={styles.timelineDesc}>
                  <RichText text={item.desc} />
                </div>
              ) : null}
            </li>
          ))}
        </ol>
      )
    case 'table':
      return <TableNodeView node={node} />
    case 'chart':
      return <GenUIChart node={node} />
    case 'code':
      return (
        <div className={styles.codeBlock}>
          <CodeBlock code={node.code} infostring={node.lang || 'text'} />
        </div>
      )
    case 'diff':
      return <DiffNodeView node={node} />
    case 'link':
      return node.href ? (
        <a className={styles.link} href={node.href} target="_blank" rel="noreferrer">
          <RichText text={node.label} />
        </a>
      ) : (
        <span className={styles.linkText}>
          <RichText text={node.label} />
        </span>
      )
    default:
      return null
  }
}

const Nodes = ({ nodes }: { nodes: GenuiNode[] }): ReactNode => (
  <>
    {nodes.map((node, index) => (
      <NodeView key={index} node={node} />
    ))}
  </>
)

/** Markdown 的 dsh-ui 代码围栏入口：关闭、非法或无可渲染节点时回退为普通代码块。 */
export const GenUIBlock = memo(function GenUIBlock({
  source,
  lang,
  loading = false,
}: {
  source: string
  lang?: string
  loading?: boolean
}) {
  const enabled = useSettings((state) => state.genui && state.genuiAvailable)
  const nodes = useMemo(() => (enabled ? parseGenuiSpec(source) : null), [enabled, source])
  if (!enabled || !nodes) {
    return <CodeBlock code={source} infostring={lang || 'dsh-ui'} loading={loading} />
  }
  return (
    <div className={styles.root}>
      <Nodes nodes={nodes} />
    </div>
  )
})
