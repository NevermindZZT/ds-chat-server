/**
 * DeepSeek 模型目录：模型选择器、上下文窗口、能力展示与指标共用一份定义。
 * reasoning 为该模型支持的思考等级；off 表示关闭思考。
 */
export const MODELS = Object.freeze([
  {
    id: 'deepseek-flash',
    name: 'DeepSeek Flash',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    vision: true,
    reasoning: ['off', 'low', 'high', 'max'],
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    vision: false,
    reasoning: ['off', 'low', 'high', 'max'],
  },
])

export const DEFAULT_MODEL = MODELS[0].id

export const findModel = (id) => MODELS.find((model) => model.id === id)

/**
 * 上下文窗口按模型声明；允许用环境变量覆盖（CONTEXT_WINDOW_<MODEL> 或 DEEPSEEK_CONTEXT_WINDOW），
 * 便于自建代理或未来模型在部署侧调整。
 */
export const contextWindowFor = (model) => {
  const fallback =
    findModel(model)?.contextWindow ?? findModel(DEFAULT_MODEL)?.contextWindow ?? 128_000
  const envName = `CONTEXT_WINDOW_${String(model ?? DEFAULT_MODEL)
    .replace(/[^a-zA-Z0-9]/g, '_')
    .toUpperCase()}`
  const value = Number(process.env[envName] ?? process.env.DEEPSEEK_CONTEXT_WINDOW ?? fallback)
  return Number.isFinite(value) && value > 0 ? value : fallback
}
