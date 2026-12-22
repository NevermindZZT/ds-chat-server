/**
 * GenUI 围栏语言标记规范化，行为与 @changfenhuang/dsh-genui 的原生实现保持一致。
 * 只吸收标签之后的常见尾部标点，`dsh-ui-extra` 这类真实语言名仍按普通代码块处理。
 */
const GENUI_LABEL_PATTERN = /^dsh-ui$/
const GENUI_TRAILING_PUNCTUATION = /[>`"'.,;:)\]】」』]+$/

export function normalizeGenuiFenceLanguage(lang) {
  if (typeof lang !== 'string') {
    return lang
  }
  const trimmed = lang.trim()
  if (GENUI_LABEL_PATTERN.test(trimmed.toLowerCase())) {
    return 'dsh-ui'
  }
  const stripped = trimmed.replace(GENUI_TRAILING_PUNCTUATION, '').trim().toLowerCase()
  if (GENUI_LABEL_PATTERN.test(stripped)) {
    return 'dsh-ui'
  }
  return lang
}

export function isGenuiFenceLanguage(lang) {
  return typeof lang === 'string' && normalizeGenuiFenceLanguage(lang) === 'dsh-ui'
}
