const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/

// 模型偶尔把整行标题包在强调标记里，或使用全角空格 / 零宽字符分隔
const WRAPPED_HEADING_RE =
  /^([ \t]*)(\*{1,3}|_{1,3})(#{1,6})[\s\u200b-\u200d\u2060\ufeff]+(.+?)\2[ \t]*$/
const WRAPPED_COMPACT_HEADING_RE =
  /^([ \t]*)(\*{1,3}|_{1,3})(#{1,6})([^\s#].*?)\2[ \t]*$/
const EMPHASIS_AFTER_MARKER_RE =
  /^([ \t]*)(#{1,6})(\*{1,3}|_{1,3})(.+?)\3[ \t]*$/
const UNICODE_GAP_AFTER_MARKER_RE =
  /^([ \t]*)(#{1,6})[\u00a0\u1680\u2000-\u200d\u202f\u205f\u3000\ufeff]+(\S.*)$/
const MISSING_GAP_AFTER_MARKER_RE = /^([ \t]*)(#{2,6})([^\s#].*)$/

const normalizeHeadingLine = (line) => {
  if (!line.includes('#')) {
    return line
  }
  let match = line.match(WRAPPED_HEADING_RE)
  if (match) {
    const content = match[4].trim()
    if (content) {
      return `${match[1]}${match[3]} ${content}`
    }
  }
  match = line.match(WRAPPED_COMPACT_HEADING_RE)
  if (match) {
    const content = match[4].trim()
    if (content) {
      return `${match[1]}${match[3]} ${content}`
    }
  }
  match = line.match(EMPHASIS_AFTER_MARKER_RE)
  if (match) {
    const content = match[4].trim()
    if (content) {
      return `${match[1]}${match[2]} ${content}`
    }
  }
  match = line.match(UNICODE_GAP_AFTER_MARKER_RE)
  if (match) {
    return `${match[1]}${match[2]} ${match[3].trim()}`
  }
  match = line.match(MISSING_GAP_AFTER_MARKER_RE)
  if (match) {
    return `${match[1]}${match[2]} ${match[3]}`
  }
  return line
}

/**
 * 修复模型输出里常见的畸形 ATX 标题，让它们按标题渲染而不是露出 # 原文。
 * 只处理围栏代码块外的整行标题，不改变普通正文和代码内容。
 */
export const normalizeMarkdownHeadings = (input) => {
  if (typeof input !== 'string' || !input.includes('#')) {
    return input
  }
  const lines = input.split('\n')
  let fence = null
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const cr = raw.endsWith('\r') ? '\r' : ''
    const line = cr ? raw.slice(0, -1) : raw
    if (fence) {
      if (fence.close.test(line)) {
        fence = null
      }
      continue
    }
    const open = line.match(FENCE_OPEN_RE)
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      fence = {
        close: new RegExp(`^[ \\t]{0,3}${open[1][0]}{${open[1].length},}[ \\t]*$`),
      }
      continue
    }
    const normalized = normalizeHeadingLine(line)
    if (normalized !== line) {
      lines[index] = normalized + cr
    }
  }
  return lines.join('\n')
}
