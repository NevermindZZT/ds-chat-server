import { estimateContextTokens } from '../token-estimate.js'

export { estimateContextTokens }

const TOOL_RESERVATION_TOKENS = 2048
const SAFETY_RESERVATION_TOKENS = 1024

/**
 * 为一个请求创建共享上下文预算。各能力应在同一份基准请求上按优先级申请额度，
 * 避免每个能力各自按完整上下文窗口计算。
 */
export const createContextBudget = ({
  model,
  system,
  messages,
  tools = [],
  reservedTokens = TOOL_RESERVATION_TOKENS + SAFETY_RESERVATION_TOKENS,
}) => {
  const contextWindow =
    Number.isFinite(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : 128_000
  const maxTokens =
    Number.isFinite(model?.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 8192
  const outputReserveTokens = Math.min(maxTokens, Math.max(1024, Math.floor(contextWindow * 0.25)))
  const baseTokens = estimateContextTokens({ system, messages, tools })
  const availableTokens = Math.max(
    1000,
    contextWindow - outputReserveTokens - baseTokens - reservedTokens
  )
  return {
    contextWindow,
    maxTokens,
    outputReserveTokens,
    reservedTokens,
    baseTokens,
    availableTokens,
  }
}
