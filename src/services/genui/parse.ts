/** dsh-ui 围栏的静态组件子集：只解析白名单节点，不执行模型输出中的 HTML、脚本或动作。 */

export const GENUI_MAX_SOURCE_CHARS = 48_000

const MAX_NODES = 200
const MAX_DEPTH = 8
const MAX_CONTAINER_ITEMS = 50
const MAX_TEXT_CHARS = 8_000
const MAX_CODE_CHARS = 12_000

type ParseContext = { remaining: number }

export type GenuiTextSize = 'display' | 'h1' | 'h2' | 'h3' | 'body' | 'muted' | 'caption'
export type GenuiTone = 'info' | 'success' | 'warning' | 'danger' | 'muted'
export type GenuiAlign = 'left' | 'center' | 'right'
export type GenuiBadgeTone = 'success' | 'warning' | 'danger' | 'accent' | 'info' | 'muted'
export type GenuiCardTone = 'info' | 'success' | 'warning' | 'danger'
export type GenuiCalloutTone = 'info' | 'success' | 'warning' | 'error'
export type GenuiTableType = 'text' | 'num' | 'badge' | 'delta'
export type GenuiChartKind = 'bars' | 'line' | 'donut'

type GenuiBase = { span?: number }

export type GenuiTextNode = GenuiBase & {
  type: 'text'
  content: string
  size: GenuiTextSize
  tone?: GenuiTone
  align?: GenuiAlign
  mono?: boolean
}

export type GenuiLayoutNode = GenuiBase & {
  type: 'row' | 'col'
  items: GenuiNode[]
  gap?: number
  wrap?: boolean
  justify?: 'start' | 'center' | 'end' | 'between'
  width?: number
}

export type GenuiGridNode = GenuiBase & {
  type: 'grid'
  cols: number
  items: GenuiNode[]
}

export type GenuiCardNode = GenuiBase & {
  type: 'card'
  title?: string
  tone?: GenuiCardTone
  flat?: boolean
  items: GenuiNode[]
}

export type GenuiDividerNode = GenuiBase & { type: 'divider'; label?: string }
export type GenuiSpacerNode = GenuiBase & { type: 'spacer' }

export type GenuiListEntry = { title?: string; desc?: string }

export type GenuiListNode = GenuiBase & { type: 'list'; items: GenuiListEntry[] }

export type GenuiKeyvalueNode = GenuiBase & {
  type: 'keyvalue'
  pairs: { key: string; value: string }[]
}

export type GenuiCalloutNode = GenuiBase & {
  type: 'callout'
  tone: GenuiCalloutTone
  title?: string
  content: string
}

export type GenuiBadgeNode = GenuiBase & {
  type: 'badge'
  label: string
  tone: GenuiBadgeTone
}

export type GenuiStatNode = GenuiBase & {
  type: 'stat'
  label: string
  value: string
  delta?: string
  size?: 'hero'
  spark?: number[]
}

export type GenuiProgressNode = GenuiBase & {
  type: 'progress'
  label?: string
  value: number
  valueLabel?: string
}

export type GenuiStepsNode = GenuiBase & {
  type: 'steps'
  current?: number
  steps: { title: string; desc?: string }[]
}

export type GenuiTimelineNode = GenuiBase & {
  type: 'timeline'
  items: { title: string; desc?: string; time?: string }[]
}

export type GenuiTableNode = GenuiBase & {
  type: 'table'
  columns: string[]
  rows: string[][]
  types: GenuiTableType[]
}

export type GenuiPoint = { label: string; value: number }
export type GenuiSeries = { label: string; data: GenuiPoint[] }

export type GenuiChartNode = GenuiBase & {
  type: 'chart'
  kind: GenuiChartKind
  title?: string
  data: GenuiPoint[]
  series: GenuiSeries[]
  horizontal: boolean
  stacked: boolean
}

export type GenuiCodeNode = GenuiBase & {
  type: 'code'
  lang?: string
  code: string
}

export type GenuiDiffNode = GenuiBase & {
  type: 'diff'
  diffs: { path: string; oldText: string | null; newText: string }[]
}

export type GenuiLinkNode = GenuiBase & { type: 'link'; label: string; href?: string }

export type GenuiNode =
  | GenuiTextNode
  | GenuiLayoutNode
  | GenuiGridNode
  | GenuiCardNode
  | GenuiDividerNode
  | GenuiSpacerNode
  | GenuiListNode
  | GenuiKeyvalueNode
  | GenuiCalloutNode
  | GenuiBadgeNode
  | GenuiStatNode
  | GenuiProgressNode
  | GenuiStepsNode
  | GenuiTimelineNode
  | GenuiTableNode
  | GenuiChartNode
  | GenuiCodeNode
  | GenuiDiffNode
  | GenuiLinkNode

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | undefined =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined

const asNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

const asInteger = (value: unknown, min: number, max: number): number | undefined => {
  const number = asNumber(value)
  return number !== undefined && Number.isInteger(number) && number >= min && number <= max
    ? number
    : undefined
}

/** 文本字段只接受 string；数值字段可用 allowNumber 放宽为有限数字字符串。 */
const readScalar = (
  value: unknown,
  maxLength: number,
  allowNumber = false
): string | undefined => {
  if (typeof value === 'string') {
    return value.length <= maxLength ? value : undefined
  }
  if (allowNumber && typeof value === 'number' && Number.isFinite(value)) {
    const text = String(value)
    return text.length <= maxLength ? text : undefined
  }
  return undefined
}

/** 仅允许 http(s)/mailto；不补全裸域名，避免模型输出被误当作可信链接。 */
export const safeHref = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined
  }
  try {
    const url = new URL(value.trim())
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.toString() : undefined
  } catch {
    return undefined
  }
}

const TEXT_SIZES: readonly GenuiTextSize[] = [
  'display',
  'h1',
  'h2',
  'h3',
  'body',
  'muted',
  'caption',
]
const TEXT_TONES: readonly GenuiTone[] = ['info', 'success', 'warning', 'danger', 'muted']
const ALIGNS: readonly GenuiAlign[] = ['left', 'center', 'right']
const JUSTIFY = ['start', 'center', 'end', 'between'] as const
const CARD_TONES: readonly GenuiCardTone[] = ['info', 'success', 'warning', 'danger']
const CALLOUT_TONES: readonly GenuiCalloutTone[] = ['info', 'success', 'warning', 'error']
const BADGE_TONES: readonly GenuiBadgeTone[] = [
  'success',
  'warning',
  'danger',
  'accent',
  'info',
  'muted',
]
const TABLE_TYPES: readonly GenuiTableType[] = ['text', 'num', 'badge', 'delta']
const CHART_KINDS: readonly GenuiChartKind[] = ['bars', 'line', 'donut']

const parseChildren = (raw: unknown, context: ParseContext, depth: number): GenuiNode[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const nodes: GenuiNode[] = []
  for (const item of raw) {
    if (nodes.length >= MAX_CONTAINER_ITEMS) {
      break
    }
    const node = parseNode(item, context, depth)
    if (node) {
      nodes.push(node)
    }
  }
  return nodes
}

const parsePoints = (raw: unknown): GenuiPoint[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const points: GenuiPoint[] = []
  for (const [index, item] of raw.entries()) {
    if (points.length >= 60) {
      break
    }
    if (!isRecord(item)) {
      continue
    }
    const value = asNumber(item.value)
    if (value === undefined) {
      continue
    }
    const label = readScalar(item.label, 120)?.trim() || String(index + 1)
    points.push({ label, value })
  }
  return points
}

const parseChart = (raw: Record<string, unknown>, base: GenuiBase): GenuiChartNode | null => {
  const kind = oneOf(raw.kind, CHART_KINDS)
  if (!kind) {
    return null
  }
  const title = readScalar(raw.title, 300)
  const data = parsePoints(raw.data)
  const series: GenuiSeries[] = []
  if (Array.isArray(raw.series)) {
    for (const [index, item] of raw.series.entries()) {
      if (series.length >= 6 || !isRecord(item)) {
        if (series.length >= 6) {
          break
        }
        continue
      }
      const points = parsePoints(item.data)
      if (points.length === 0) {
        continue
      }
      const label = readScalar(item.label, 120)?.trim() || `Series ${index + 1}`
      series.push({ label, data: points })
    }
  }

  if (kind === 'donut') {
    if (data.length === 0) {
      return null
    }
    return { ...base, type: 'chart', kind, title, data, series: [], horizontal: false, stacked: false }
  }

  if (series.length === 0 && data.length > 0) {
    series.push({ label: '', data })
  }
  if (series.length === 0) {
    return null
  }
  return {
    ...base,
    type: 'chart',
    kind,
    title,
    data: [],
    series,
    horizontal: raw.horizontal === true,
    stacked: raw.stacked === true,
  }
}

const parseTable = (raw: Record<string, unknown>, base: GenuiBase): GenuiTableNode | null => {
  if (!Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
    return null
  }
  const columns: string[] = []
  for (const item of raw.columns.slice(0, 12)) {
    const label = readScalar(item, 500, true)
    if (label !== undefined) {
      columns.push(label)
    }
  }
  if (columns.length === 0) {
    return null
  }
  const typesRaw = Array.isArray(raw.types) ? raw.types : []
  const types: GenuiTableType[] = columns.map(
    (_, index) => oneOf(typesRaw[index], TABLE_TYPES) ?? 'text'
  )
  const rows: string[][] = []
  for (const item of raw.rows) {
    if (rows.length >= 50) {
      break
    }
    if (!Array.isArray(item)) {
      continue
    }
    const row = columns.map((_, index) => readScalar(item[index], 2000, true) ?? '')
    if (row.some((cell) => cell.trim() !== '')) {
      rows.push(row)
    }
  }
  if (rows.length === 0) {
    return null
  }
  return { ...base, type: 'table', columns, rows, types }
}

const parseDiff = (raw: Record<string, unknown>, base: GenuiBase): GenuiDiffNode | null => {
  if (!Array.isArray(raw.diffs)) {
    return null
  }
  const diffs: GenuiDiffNode['diffs'] = []
  for (const item of raw.diffs.slice(0, 12)) {
    if (!isRecord(item)) {
      continue
    }
    const path = readScalar(item.path, 500)?.trim()
    if (!path) {
      continue
    }
    const oldText = item.oldText === null || item.oldText === undefined ? null : readScalar(item.oldText, 8000)
    const newText = readScalar(item.newText, 8000)
    if (oldText === undefined || newText === undefined || (oldText === null && !newText)) {
      continue
    }
    if (oldText === newText && !oldText) {
      continue
    }
    diffs.push({ path, oldText, newText })
  }
  return diffs.length > 0 ? { ...base, type: 'diff', diffs } : null
}

const parseNode = (raw: unknown, context: ParseContext, depth: number): GenuiNode | null => {
  if (!isRecord(raw) || depth > MAX_DEPTH || context.remaining <= 0) {
    return null
  }
  context.remaining -= 1
  const span = asInteger(raw.span, 1, 6)
  const base: GenuiBase = span === undefined ? {} : { span }

  switch (raw.type) {
    case 'text': {
      const content = readScalar(raw.content, MAX_TEXT_CHARS)
      if (content === undefined || !content.trim()) {
        return null
      }
      return {
        ...base,
        type: 'text',
        content,
        size: oneOf(raw.size, TEXT_SIZES) ?? 'body',
        ...(oneOf(raw.tone, TEXT_TONES) ? { tone: oneOf(raw.tone, TEXT_TONES) } : {}),
        ...(oneOf(raw.align, ALIGNS) ? { align: oneOf(raw.align, ALIGNS) } : {}),
        ...(raw.mono === true ? { mono: true } : {}),
      }
    }
    case 'row':
    case 'col': {
      const items = parseChildren(raw.items, context, depth + 1)
      if (items.length === 0) {
        return null
      }
      const gapValue = asNumber(raw.gap)
      const gap = gapValue === undefined ? undefined : Math.min(48, Math.max(0, Math.round(gapValue)))
      const widthValue = asNumber(raw.width)
      const width = widthValue === undefined ? undefined : Math.min(100, Math.max(1, widthValue))
      return {
        ...base,
        type: raw.type,
        items,
        ...(gap === undefined ? {} : { gap }),
        ...(raw.wrap === true ? { wrap: true } : {}),
        ...(oneOf(raw.justify, JUSTIFY) ? { justify: oneOf(raw.justify, JUSTIFY) } : {}),
        ...(width === undefined ? {} : { width }),
      }
    }
    case 'grid': {
      const items = parseChildren(raw.items, context, depth + 1)
      if (items.length === 0) {
        return null
      }
      const cols = asInteger(raw.cols ?? raw.columns, 1, 6) ?? 2
      return { ...base, type: 'grid', cols, items }
    }
    case 'card': {
      const items = parseChildren(raw.items, context, depth + 1)
      if (items.length === 0) {
        return null
      }
      const title = readScalar(raw.title, 500)
      return {
        ...base,
        type: 'card',
        items,
        ...(title?.trim() ? { title: title.trim() } : {}),
        ...(oneOf(raw.tone, CARD_TONES) ? { tone: oneOf(raw.tone, CARD_TONES) } : {}),
        ...(raw.flat === true ? { flat: true } : {}),
      }
    }
    case 'divider': {
      const label = readScalar(raw.label, 300)
      return { ...base, type: 'divider', ...(label?.trim() ? { label: label.trim() } : {}) }
    }
    case 'spacer':
      return { ...base, type: 'spacer' }
    case 'list': {
      if (!Array.isArray(raw.items)) {
        return null
      }
      const items: GenuiListEntry[] = []
      for (const item of raw.items) {
        if (items.length >= 50) {
          break
        }
        if (typeof item === 'string') {
          const text = readScalar(item, 2000)
          if (text?.trim()) {
            items.push({ title: text })
          }
          continue
        }
        if (!isRecord(item)) {
          continue
        }
        const title = readScalar(item.title ?? item.label, 2000)
        const desc = readScalar(item.desc ?? item.description ?? item.content, 4000)
        if ((title && title.trim()) || (desc && desc.trim())) {
          items.push({
            ...(title?.trim() ? { title } : {}),
            ...(desc?.trim() ? { desc } : {}),
          })
        }
      }
      return items.length > 0 ? { ...base, type: 'list', items } : null
    }
    case 'keyvalue': {
      if (!Array.isArray(raw.pairs)) {
        return null
      }
      const pairs: { key: string; value: string }[] = []
      for (const item of raw.pairs.slice(0, 50)) {
        if (!isRecord(item)) {
          continue
        }
        const key = readScalar(item.key, 500)
        const value = readScalar(item.value, 2000, true)
        if (key?.trim() && value !== undefined) {
          pairs.push({ key, value })
        }
      }
      return pairs.length > 0 ? { ...base, type: 'keyvalue', pairs } : null
    }
    case 'callout': {
      const content = readScalar(raw.content, MAX_TEXT_CHARS)
      if (content === undefined || !content.trim()) {
        return null
      }
      const title = readScalar(raw.title, 500)
      return {
        ...base,
        type: 'callout',
        tone: oneOf(raw.tone, CALLOUT_TONES) ?? 'info',
        ...(title?.trim() ? { title: title.trim() } : {}),
        content,
      }
    }
    case 'badge': {
      const label = readScalar(raw.label, 300)?.trim()
      if (!label) {
        return null
      }
      const rawTone = raw.tone === 'warn' ? 'warning' : raw.tone
      return { ...base, type: 'badge', label, tone: oneOf(rawTone, BADGE_TONES) ?? 'muted' }
    }
    case 'stat': {
      const label = readScalar(raw.label, 500)?.trim()
      const value = readScalar(raw.value, 500, true)
      if (!label || value === undefined) {
        return null
      }
      const delta = readScalar(raw.delta, 300, true)
      const sparkRaw = Array.isArray(raw.spark) ? raw.spark : null
      const spark = sparkRaw && sparkRaw.length >= 2 && sparkRaw.length <= 60
        ? sparkRaw.map(asNumber)
        : null
      const validSpark = spark && spark.every((item): item is number => item !== undefined)
        ? spark
        : undefined
      return {
        ...base,
        type: 'stat',
        label,
        value,
        ...(delta?.trim() ? { delta } : {}),
        ...(raw.size === 'hero' ? { size: 'hero' as const } : {}),
        ...(validSpark ? { spark: validSpark } : {}),
      }
    }
    case 'progress': {
      const value = asNumber(raw.value)
      if (value === undefined) {
        return null
      }
      const label = readScalar(raw.label, 500)
      const valueLabel = readScalar(raw.valueLabel, 300, true)
      return {
        ...base,
        type: 'progress',
        value: Math.min(100, Math.max(0, value)),
        ...(label?.trim() ? { label } : {}),
        ...(valueLabel?.trim() ? { valueLabel } : {}),
      }
    }
    case 'steps': {
      if (!Array.isArray(raw.steps)) {
        return null
      }
      const steps: { title: string; desc?: string }[] = []
      for (const item of raw.steps) {
        if (steps.length >= 20) {
          break
        }
        if (!isRecord(item)) {
          continue
        }
        const title = readScalar(item.title, 500)
        const desc = readScalar(item.desc ?? item.description, 2000)
        if (title?.trim()) {
          steps.push({ title, ...(desc?.trim() ? { desc } : {}) })
        }
      }
      if (steps.length === 0) {
        return null
      }
      const current = asInteger(raw.current, 0, steps.length)
      return { ...base, type: 'steps', steps, ...(current === undefined ? {} : { current }) }
    }
    case 'timeline': {
      if (!Array.isArray(raw.items)) {
        return null
      }
      const items: { title: string; desc?: string; time?: string }[] = []
      for (const item of raw.items) {
        if (items.length >= 30) {
          break
        }
        if (!isRecord(item)) {
          continue
        }
        const title = readScalar(item.title, 500)
        if (!title?.trim()) {
          continue
        }
        const desc = readScalar(item.desc ?? item.description, 2000)
        const time = readScalar(item.time, 200, true)
        items.push({
          title,
          ...(desc?.trim() ? { desc } : {}),
          ...(time?.trim() ? { time } : {}),
        })
      }
      return items.length > 0 ? { ...base, type: 'timeline', items } : null
    }
    case 'table':
      return parseTable(raw, base)
    case 'chart':
      return parseChart(raw, base)
    case 'code': {
      const code = readScalar(raw.code, MAX_CODE_CHARS)
      if (code === undefined || !code.trim()) {
        return null
      }
      const langRaw = readScalar(raw.lang, 24)
      const lang = langRaw && /^[\w+#.-]+$/.test(langRaw) ? langRaw : undefined
      return { ...base, type: 'code', code, ...(lang ? { lang } : {}) }
    }
    case 'diff':
      return parseDiff(raw, base)
    case 'link': {
      const label = readScalar(raw.label, 1000)?.trim()
      if (!label) {
        return null
      }
      const href = safeHref(raw.href)
      return { ...base, type: 'link', label, ...(href ? { href } : {}) }
    }
    default:
      return null
  }
}

/** 解析围栏 JSON；根必须是 {items:[...]}（兼容顶层数组）。没有任何可渲染节点时返回 null。 */
export const parseGenuiSpec = (source: string): GenuiNode[] | null => {
  if (typeof source !== 'string' || source.length > GENUI_MAX_SOURCE_CHARS) {
    return null
  }
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    return null
  }
  const items = Array.isArray(raw) ? raw : isRecord(raw) ? raw.items : undefined
  if (!Array.isArray(items)) {
    return null
  }
  const nodes = parseChildren(items, { remaining: MAX_NODES }, 1)
  return nodes.length > 0 ? nodes : null
}
