import { create } from 'zustand'
import type { ChatModel, ReasoningEffort } from './api/types.js'
import type { TtsVoice } from './api/speech.js'
import { DEFAULT_EFFORT, DEFAULT_MODEL, isModelReference, isReasoningEffort } from './models.js'
import { normalizeLocation, type UserLocation } from './location.js'
import {
  applyContentWidth,
  CONTENT_WIDTH_KEY,
  isContentWidth,
  watchContentWidth,
  type ContentWidth,
} from '../app/contentWidth.js'

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/**
 * 本机设置，存 localStorage：语言、主题、位置、朗读音色、默认模型与思考等级、智能搜索开关、
 * GenUI 开关、内容宽度、侧边栏收起状态；其中模型、思考等级、位置、朗读音色、搜索、GenUI 与内容宽度按账号同步。
 */
type Settings = {
  apiKey: string | null
  locale: Locale
  themePreference: ThemePreference
  location: UserLocation | null
  ttsVoice: TtsVoice
  /** 聊天内容列最大宽度档位；auto 沿用响应式默认值 */
  contentWidth: ContentWidth
  /** 新会话默认模型；已在会话内选择过的模型覆盖它 */
  model: ChatModel
  /** 新会话默认思考等级；off 表示关闭思考 */
  effort: ReasoningEffort
  search: boolean
  /** 是否允许模型在回答中用 dsh-ui 围栏生成静态界面 */
  genui: boolean
  /** 部署是否启用了 GenUI（GENUI_ENABLED）；关闭时账号开关不生效 */
  genuiAvailable: boolean
  siderCollapsed: boolean
}

const KEYS = {
  apiKey: 'chat-demo:api-key',
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  ttsVoice: 'chat-demo:tts-voice',
  model: 'chat-demo:model',
  effort: 'chat-demo:effort',
  /** 旧版只有深度思考开关，用于迁移 */
  legacyThinking: 'chat-demo:thinking',
  search: 'chat-demo:search',
  genui: 'chat-demo:genui',
  contentWidth: CONTENT_WIDTH_KEY,
  siderCollapsed: 'chat-demo:sider-collapsed',
  /** 记录本地偏好属于哪个账号，避免切换账号时泄漏上一账号的设置 */
  preferencesOwner: 'chat-demo:preferences-owner',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

// Remove the legacy browser-stored credential from prior Demo builds.
write(KEYS.apiKey, null)

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator === 'undefined' ? 'zh' : navigator.language).toLowerCase().startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

const initialContentWidth = (): ContentWidth => {
  const saved = read(KEYS.contentWidth)
  return isContentWidth(saved) ? saved : 'auto'
}

const initialModel = (): ChatModel => {
  const saved = read(KEYS.model)
  return isModelReference(saved) ? saved : DEFAULT_MODEL
}

/** 旧版只有深度思考开关：开过就迁移到「高」，否则关闭 */
const initialEffort = (): ReasoningEffort => {
  const saved = read(KEYS.effort)
  if (isReasoningEffort(saved)) {
    return saved
  }
  return read(KEYS.legacyThinking) === 'true' ? 'high' : DEFAULT_EFFORT
}

export const useSettings = create<Settings>(() => ({
  // API Key now lives encrypted in the server; only a non-secret configured sentinel is used here.
  apiKey: null,
  locale: initialLocale(),
  location: initialLocation(),
  themePreference: initialThemePreference(),
  ttsVoice: initialTtsVoice(),
  model: initialModel(),
  effort: initialEffort(),
  search: read(KEYS.search) === 'true',
  genui: read(KEYS.genui) !== 'false',
  genuiAvailable: true,
  contentWidth: initialContentWidth(),
  siderCollapsed: read(KEYS.siderCollapsed) === 'true',
}))

// 旧开关已经迁移到思考等级，清掉避免下次启动又被读回来。
write(KEYS.legacyThinking, null)


type SyncedPreferences = {
  model: ChatModel
  effort: ReasoningEffort
  location: UserLocation | null
  ttsVoice: TtsVoice
  search: boolean
  genui: boolean
  contentWidth: ContentWidth
}

let preferenceSyncEnabled = false
let preferenceSyncTimer: ReturnType<typeof setTimeout> | null = null

const syncedSnapshot = (): SyncedPreferences => {
  const state = useSettings.getState()
  return {
    model: state.model,
    effort: state.effort,
    location: state.location,
    ttsVoice: state.ttsVoice,
    search: state.search,
    genui: state.genui,
    contentWidth: state.contentWidth,
  }
}

const hasLocalSyncedSettings = () =>
  [
    KEYS.model,
    KEYS.effort,
    KEYS.location,
    KEYS.ttsVoice,
    KEYS.search,
    KEYS.genui,
    KEYS.contentWidth,
  ].some((key) => read(key) !== null)

const pushPreferences = async () => {
  if (!preferenceSyncEnabled) {
    return
  }
  try {
    await fetch('/api/v1/preferences', {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(syncedSnapshot()),
      keepalive: true,
    })
  } catch {
    // 网络失败时保留本地设置，下次修改会再次尝试。
  }
}

const schedulePreferenceSync = () => {
  if (!preferenceSyncEnabled) {
    return
  }
  if (preferenceSyncTimer) {
    clearTimeout(preferenceSyncTimer)
  }
  preferenceSyncTimer = setTimeout(() => {
    preferenceSyncTimer = null
    void pushPreferences()
  }, 500)
}

const applySyncedPreferences = (preferences: Record<string, unknown>) => {
  if (typeof preferences.model === 'string' && isModelReference(preferences.model)) {
    setModel(preferences.model)
  }
  if (isReasoningEffort(preferences.effort)) {
    setEffort(preferences.effort)
  }
  if (preferences.location === null) {
    setLocation(null)
  } else if (preferences.location !== undefined) {
    setLocation(normalizeLocation(preferences.location))
  }
  if (preferences.ttsVoice === 'stella' || preferences.ttsVoice === 'tide') {
    setTtsVoice(preferences.ttsVoice)
  }
  if (typeof preferences.search === 'boolean') {
    setSearch(preferences.search)
  }
  if (typeof preferences.genui === 'boolean') {
    setGenui(preferences.genui)
  } else {
    // 旧账号偏好快照没有 genui 字段时使用默认开启，也避免切换账号后沿用上一账号的选择。
    setGenui(true)
  }
  if (isContentWidth(preferences.contentWidth)) {
    setContentWidth(preferences.contentWidth)
  }
}

/**
 * 登录后把服务端偏好应用到本机。
 * 首次升级且本机已有设置时，等到第一次修改再整体上传，避免新设备抢先写入默认值。
 */
export const loadUserPreferences = async (user: { id: string }) => {
  preferenceSyncEnabled = false
  if (preferenceSyncTimer) {
    clearTimeout(preferenceSyncTimer)
    preferenceSyncTimer = null
  }
  try {
    const response = await fetch('/api/v1/preferences', { credentials: 'same-origin' })
    if (!response.ok) {
      return
    }
    const body = (await response.json()) as { preferences?: Record<string, unknown> }
    const preferences =
      body.preferences && typeof body.preferences === 'object' ? body.preferences : {}
    const owner = read(KEYS.preferencesOwner)
    const hasServerPreferences = Object.keys(preferences).length > 0

    if (hasServerPreferences) {
      applySyncedPreferences(preferences)
    } else if (owner && owner !== user.id) {
      // 同一浏览器切换账号时，不沿用上一个账号的本机偏好。
      setModel(DEFAULT_MODEL)
      setEffort(DEFAULT_EFFORT)
      setLocation(null)
      setTtsVoice('stella')
      setSearch(false)
      setGenui(true)
      setContentWidth('auto')
    } else if ((!owner && hasLocalSyncedSettings()) || owner === user.id) {
      // 升级迁移或服务端记录丢失：用当前本机设置补一次完整快照。
      write(KEYS.preferencesOwner, user.id)
      preferenceSyncEnabled = true
      await pushPreferences()
      return
    }

    write(KEYS.preferencesOwner, user.id)
    preferenceSyncEnabled = true
  } catch {
    // 读取失败时继续使用本机设置，但暂不上传，避免覆盖服务端数据。
  }
}

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setLocation = (value: UserLocation | null) => {
  const location = normalizeLocation(value)
  write(KEYS.location, location ? JSON.stringify(location) : null)
  useSettings.setState({ location })
  schedulePreferenceSync()
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
  schedulePreferenceSync()
}

export const setApiKey = (apiKey: string | null) => {
  write(KEYS.apiKey, null)
  useSettings.setState({ apiKey: apiKey ? 'configured' : null })
}

export const setModel = (model: ChatModel) => {
  write(KEYS.model, model)
  useSettings.setState({ model })
  schedulePreferenceSync()
}

export const setEffort = (effort: ReasoningEffort) => {
  write(KEYS.effort, effort)
  useSettings.setState({ effort })
  schedulePreferenceSync()
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
  schedulePreferenceSync()
}

export const setGenui = (genui: boolean) => {
  write(KEYS.genui, String(genui))
  useSettings.setState({ genui })
  schedulePreferenceSync()
}

export const setGenuiAvailable = (genuiAvailable: boolean) => {
  useSettings.setState({ genuiAvailable })
}

export const setContentWidth = (contentWidth: ContentWidth) => {
  write(KEYS.contentWidth, contentWidth)
  applyContentWidth(contentWidth)
  useSettings.setState({ contentWidth })
  schedulePreferenceSync()
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}

// 首屏按本机档位应用内容宽度，登录后由账号偏好覆盖；跨过窄屏断点时重新计算。
applyContentWidth(useSettings.getState().contentWidth)
watchContentWidth(() => useSettings.getState().contentWidth)
