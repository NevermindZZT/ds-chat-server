import { create } from 'zustand'
import type { ChatModel, ReasoningEffort } from './api/types.js'
import type { TranslationKey } from '../i18n/index.js'

/** 模型目录；服务端 `/api/v1/models` 为准，请求失败时回落到这里的默认值。 */
export type ModelInfo = {
  id: ChatModel
  name: string
  /** 输入框胶囊里用的短名，避免挤占操作区 */
  shortName: string
  descriptionKey: TranslationKey
  contextWindow: number
  /** 是否支持图片输入 */
  vision: boolean
  reasoning: ReasoningEffort[]
}

const ALL_EFFORTS: ReasoningEffort[] = ['off', 'low', 'high', 'max']

export const FALLBACK_MODELS: ModelInfo[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek Flash',
    shortName: 'Flash',
    descriptionKey: 'modelDescriptionFlash',
    contextWindow: 1_000_000,
    vision: true,
    reasoning: ALL_EFFORTS,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    shortName: 'V4 Pro',
    descriptionKey: 'modelDescriptionV4Pro',
    contextWindow: 1_000_000,
    vision: false,
    reasoning: ALL_EFFORTS,
  },
]

export const DEFAULT_MODEL: ChatModel = FALLBACK_MODELS[0].id
export const DEFAULT_EFFORT: ReasoningEffort = 'off'

/** 思考等级在界面上的短标签 */
export const EFFORT_LABEL_KEYS: Record<ReasoningEffort, TranslationKey> = {
  off: 'effortOff',
  low: 'effortLow',
  high: 'effortHigh',
  max: 'effortMax',
}

export const isChatModel = (value: unknown): value is ChatModel =>
  value === 'deepseek-flash' || value === 'deepseek-v4-pro'

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  value === 'off' || value === 'low' || value === 'high' || value === 'max'

type ModelsState = {
  models: ModelInfo[]
  /** 已向服务端确认过（成功或失败），避免重复请求 */
  loaded: boolean
}

export const useModels = create<ModelsState>(() => ({
  models: FALLBACK_MODELS,
  loaded: false,
}))

let pending: Promise<void> | null = null

const readModel = (value: unknown): ModelInfo | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const item = value as Record<string, unknown>
  if (!isChatModel(item.id) || typeof item.name !== 'string') {
    return null
  }
  const fallback = FALLBACK_MODELS.find((model) => model.id === item.id)
  return {
    id: item.id,
    name: item.name,
    shortName: fallback?.shortName ?? item.name,
    descriptionKey: fallback?.descriptionKey ?? 'modelDescriptionFlash',
    contextWindow:
      typeof item.contextWindow === 'number' && item.contextWindow > 0
        ? item.contextWindow
        : (fallback?.contextWindow ?? 128_000),
    vision: item.vision === true,
    reasoning: Array.isArray(item.reasoning)
      ? item.reasoning.filter(isReasoningEffort)
      : (fallback?.reasoning ?? ALL_EFFORTS),
  }
}

/** 拉取模型目录；失败时保持内置默认值，不阻塞聊天。 */
export const loadModels = (): Promise<void> => {
  if (pending) {
    return pending
  }
  if (useModels.getState().loaded) {
    return Promise.resolve()
  }
  pending = (async () => {
    try {
      const response = await fetch('/api/v1/models', { credentials: 'same-origin' })
      if (!response.ok) {
        return
      }
      const body = (await response.json()) as { models?: unknown }
      if (!Array.isArray(body.models)) {
        return
      }
      const models = body.models.map(readModel).filter((model): model is ModelInfo => !!model)
      if (models.length > 0) {
        useModels.setState({ models })
      }
    } catch {
      // 目录失败时使用内置默认值
    } finally {
      useModels.setState({ loaded: true })
      pending = null
    }
  })()
  return pending
}

export const getModelInfo = (id: ChatModel | null | undefined): ModelInfo =>
  useModels.getState().models.find((model) => model.id === id) ??
  useModels.getState().models[0] ??
  FALLBACK_MODELS[0]

/** 模型不支持的等级退回到关闭思考，保证请求参数始终合法。 */
export const normalizeEffort = (model: ChatModel, effort: ReasoningEffort): ReasoningEffort => {
  const levels = getModelInfo(model).reasoning
  if (levels.includes(effort)) {
    return effort
  }
  return levels.includes('off') ? 'off' : (levels[0] ?? 'off')
}
