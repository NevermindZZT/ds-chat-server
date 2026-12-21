import { create } from 'zustand'
import type { ChatModel, ReasoningEffort } from './api/types.js'
import type { TranslationKey } from '../i18n/index.js'

export type ModelSearchMode = 'server' | 'client' | 'none'

/** 文档处理方式：auto 原生优先再文本/图片，text 只提取文本，images 页面图片，retrieval 长文档检索，none 禁用。 */
export type DocumentMode = 'auto' | 'text' | 'images' | 'retrieval' | 'none'

export const DOCUMENT_MODES: DocumentMode[] = ['auto', 'text', 'images', 'retrieval', 'none']

/** 模型目录；服务端 `/api/v1/models` 为准，请求失败时回落到内置 DeepSeek。 */
export type ModelInfo = {
  /** 内置 DeepSeek 为裸 ID；自定义供应商为 `provider/model` */
  id: string
  providerId: string
  providerName: string
  name: string
  /** 输入框胶囊里的短名 */
  shortName: string
  /** 当前账号是否配置了该模型所属服务；未配置的模型会显示但不能用于发送。 */
  available: boolean
  /** 内置模型的说明文案；自定义供应商显示供应商名 */
  descriptionKey?: TranslationKey
  contextWindow: number
  maxTokens: number
  vision: boolean
  /** 上游协议是否支持原生文件块。 */
  nativeDocuments: boolean
  documentMode: DocumentMode
  reasoning: ReasoningEffort[]
  search: ModelSearchMode
  /** 是否支持续写（assistant 前缀） */
  prefix: boolean
  builtin: boolean
}

const ALL_EFFORTS: ReasoningEffort[] = ['off', 'low', 'high', 'max']

export const FALLBACK_MODELS: ModelInfo[] = [
  {
    id: 'deepseek-flash',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    name: 'DeepSeek Flash',
    shortName: 'Flash',
    available: true,
    descriptionKey: 'modelDescriptionFlash',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    vision: true,
    nativeDocuments: true,
    documentMode: 'auto',
    reasoning: ALL_EFFORTS,
    search: 'server',
    prefix: true,
    builtin: true,
  },
  {
    id: 'deepseek-v4-pro',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    name: 'DeepSeek V4 Pro',
    shortName: 'V4 Pro',
    available: true,
    descriptionKey: 'modelDescriptionV4Pro',
    contextWindow: 1_000_000,
    maxTokens: 384_000,
    vision: false,
    nativeDocuments: true,
    documentMode: 'auto',
    reasoning: ALL_EFFORTS,
    search: 'server',
    prefix: true,
    builtin: true,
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

export const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  value === 'off' || value === 'low' || value === 'high' || value === 'max'

/** 模型引用：允许 provider/model 与裸 ID，禁止空白和过长的字符串 */
export const isModelReference = (value: unknown): value is ChatModel =>
  typeof value === 'string' && /^[\w.:/-]{1,160}$/.test(value)

type ModelsState = {
  models: ModelInfo[]
  /** 是否已向服务端确认过，避免重复请求 */
  loaded: boolean
  /** 是否配置了可用的搜索后端（DeepSeek 或 Tavily） */
  searchAvailable: boolean
  /** 当前生效的搜索后端；未配置时为 null */
  searchBackend: 'deepseek' | 'tavily' | null
}

export const useModels = create<ModelsState>(() => ({
  models: FALLBACK_MODELS,
  loaded: false,
  searchAvailable: false,
  searchBackend: null,
}))

let pending: Promise<void> | null = null

const readSearch = (value: unknown): ModelSearchMode =>
  value === 'server' || value === 'client' || value === 'none' ? value : 'none'

const readDocumentMode = (value: unknown): DocumentMode =>
  DOCUMENT_MODES.includes(value as DocumentMode) ? (value as DocumentMode) : 'auto'

const readModel = (value: unknown): ModelInfo | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const item = value as Record<string, unknown>
  if (!isModelReference(item.id)) {
    return null
  }
  const fallback = FALLBACK_MODELS.find((model) => model.id === item.id)
  const name = typeof item.name === 'string' && item.name ? item.name : item.id
  return {
    id: item.id,
    providerId:
      typeof item.providerId === 'string' && item.providerId ? item.providerId : 'custom',
    providerName:
      typeof item.providerName === 'string' && item.providerName
        ? item.providerName
        : 'Provider',
    name,
    shortName: fallback?.shortName ?? name,
    available:
      typeof item.available === 'boolean' ? item.available : (fallback?.available ?? true),
    descriptionKey: fallback?.descriptionKey,
    contextWindow:
      typeof item.contextWindow === 'number' && item.contextWindow > 0
        ? item.contextWindow
        : (fallback?.contextWindow ?? 128_000),
    maxTokens:
      typeof item.maxTokens === 'number' && item.maxTokens > 0
        ? item.maxTokens
        : (fallback?.maxTokens ?? 8192),
    vision: item.vision === true,
    nativeDocuments:
      typeof item.nativeDocuments === 'boolean'
        ? item.nativeDocuments
        : typeof item.documents === 'boolean'
          ? item.documents
          : (fallback?.nativeDocuments ?? false),
    documentMode: readDocumentMode(item.documentMode),
    reasoning: Array.isArray(item.reasoning)
      ? item.reasoning.filter(isReasoningEffort)
      : (fallback?.reasoning ?? ['off']),
    search: readSearch(item.search),
    prefix: item.prefix === true,
    builtin: item.builtin === true,
  }
}

/** 拉取模型目录；force 用于新增/修改供应商后刷新。 */
export const loadModels = (force = false): Promise<void> => {
  if (pending) {
    return pending
  }
  if (!force && useModels.getState().loaded) {
    return Promise.resolve()
  }
  pending = (async () => {
    try {
      const response = await fetch('/api/v1/models', { credentials: 'same-origin' })
      if (!response.ok) {
        return
      }
      const body = (await response.json()) as {
        models?: unknown
        searchAvailable?: unknown
        searchBackend?: unknown
      }
      if (!Array.isArray(body.models)) {
        return
      }
      const models = body.models.map(readModel).filter((model): model is ModelInfo => !!model)
      if (models.length > 0) {
        useModels.setState({
          models,
          searchAvailable: body.searchAvailable === true,
          searchBackend:
            body.searchBackend === 'deepseek' || body.searchBackend === 'tavily'
              ? body.searchBackend
              : null,
        })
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
export const normalizeEffort = (
  model: ChatModel,
  effort: ReasoningEffort
): ReasoningEffort => {
  const levels = getModelInfo(model).reasoning
  if (levels.includes(effort)) {
    return effort
  }
  return levels.includes('off') ? 'off' : (levels[0] ?? 'off')
}

/** 按供应商分组，保持服务端返回顺序 */
export const groupModels = (models: ModelInfo[]) => {
  const groups = new Map<string, { providerId: string; providerName: string; models: ModelInfo[] }>()
  for (const model of models) {
    const group = groups.get(model.providerId) ?? {
      providerId: model.providerId,
      providerName: model.providerName,
      models: [],
    }
    group.models.push(model)
    groups.set(model.providerId, group)
  }
  return [...groups.values()]
}
