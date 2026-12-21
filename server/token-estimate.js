/** 会话指标与上下文压缩使用的历史估算器，保持现有阈值与指标口径。 */
export const estimateTokens = (value) => Math.max(1, Math.ceil(JSON.stringify(value).length / 3.7))

/** 能力上下文预算使用的保守估算：中文/全角字符按接近 1 字符 1 Token，ASCII 按约 3.5 字符 1 Token。 */
export const estimateContextTokens = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  if (!text) {
    return 0
  }
  let tokens = 0
  for (const character of text) {
    tokens += character.codePointAt(0) >= 0x2e80 ? 1 : 1 / 3.5
  }
  return Math.ceil(tokens)
}
