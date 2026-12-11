/** 统计浮窗与胶囊共用的小数字格式化。 */

/**
 * 紧凑 token 数：517 / 12.2K / 517K / 1.2M。
 * 百位以上不再保留小数，避免浮窗和胶囊宽度抖动。
 */
export const formatTokens = (value: number): string => {
  const scaled = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) {
    return String(Math.max(0, Math.round(value)))
  }
  if (value < 1_000_000) {
    return `${scaled(value / 1_000)}K`
  }
  return `${scaled(value / 1_000_000)}M`
}

/** 精确 token 数，按浏览器区域分组，用于浮窗标题与明细。 */
export const formatExactTokens = (value: number): string =>
  new Intl.NumberFormat().format(Math.max(0, Math.round(value)))

/**
 * 缓存命中率；部分命中不四舍五入成 100%，保留能区分的小数位。
 * promptTokens 为输入侧总量（未缓存 + 缓存写入 + 缓存读取）。
 */
export const formatCacheHitPercent = (
  cacheReadTokens: number,
  promptTokens: number,
  digits: 0 | 1 = 1
): string | null => {
  if (!(promptTokens > 0)) {
    return null
  }
  if (cacheReadTokens >= promptTokens) {
    return '100'
  }
  const raw = (Math.max(0, cacheReadTokens) * 100) / promptTokens
  const normal = raw.toFixed(digits)
  if (Number(normal) < 100) {
    return normal.replace(/\.0+$/, '')
  }
  let places = digits + 1
  while (places < 8 && Number(raw.toFixed(places)) >= 100) {
    places += 1
  }
  return raw.toFixed(places).replace(/0+$/, '').replace(/\.$/, '')
}
