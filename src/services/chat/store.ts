import { translate } from '../../i18n/index.js'
import { showToast } from '../../components/base/toastState.js'
import { create } from 'zustand'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { ApiError } from '../api/client.js'
import type {
  ChatModel,
  CreateMessageRequest,
  MessageStreamEvent,
  ReasoningEffort,
} from '../api/types.js'
import {
  cancelGeneration,
  createGeneration,
  streamGeneration,
  type GenerationSnapshot,
  type GenerationStatusEvent,
} from '../api/generations.js'
import { getModelInfo, normalizeEffort } from '../models.js'
import { extractFileIds, getFileErrorCode, isRetryableApiError } from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import {
  setEffort as setDefaultEffort,
  setModel as setDefaultModel,
  useSettings,
} from '../settings.js'
import { appendBranch, getVisibleMessages, normalizeSession, selectVersion } from './branches.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import { createGenuiActionMessage } from '../genui/actions.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  settleReply,
  toRequestMessages,
} from './reply.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type Session,
  type SessionSummary,
  type UserMessage,
} from './types.js'

/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Set<string>()

type ActiveStream = {
  generationId: string
  abort: () => void
  cancelRequested?: boolean
}

type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, ActiveStream>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

const getStreamController = (id: string) => {
  const streams = get().streaming
  return Object.hasOwn(streams, id) ? streams[id] : undefined
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title &&
  a.createdAt === b.createdAt &&
  a.updatedAt === b.updatedAt &&
  a.revision === b.revision

/** 会话本体不含 revision，和列表摘要比较时只比较展示元数据。 */
const sameSessionMeta = (session: Session, summary?: SessionSummary) =>
  summary !== undefined &&
  session.title === summary.title &&
  session.createdAt === summary.createdAt &&
  session.updatedAt === summary.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, () => void>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !Object.hasOwn(state.streaming, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const session = update(previous)
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.id === reply.id
        ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
        : message
    ),
  }))

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then((revision) => {
        if (revision !== undefined && epoch === historyEpoch) {
          set((state) => ({
            sessions: state.sessions.map((item) =>
              item.id === sessionId && item.revision !== revision
                ? { ...item, revision }
                : item
            ),
          }))
        }
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    for (const [id, flush] of streamFlushes) {
      flush()
      persist(id)
    }
    for (const id of unsavedSessions) {
      if (!streamFlushes.has(id)) {
        persist(id)
      }
    }
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    } else {
      for (const id of Object.keys(get().sessionCache)) {
        void recoverSessionGenerations(id)
      }
    }
  }
  const onOnline = () => {
    for (const id of Object.keys(get().sessionCache)) {
      void recoverSessionGenerations(id)
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  window.addEventListener('online', onOnline)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
    window.removeEventListener('online', onOnline)
  }
}

/** 回复沿用会话内已选的模型与等级，未选择时使用全局默认。 */
const createReply = (session?: Session): AssistantMessage => {
  const { model, effort, search } = useSettings.getState()
  const replyModel = session?.model ?? model
  const replyEffort = normalizeEffort(replyModel, session?.effort ?? effort)
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: replyModel,
    effort: replyEffort,
    thinking: replyEffort !== 'off',
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
    generationId: createId(),
    generationSeq: 0,
  }
}

/** 旧回复没有 effort 时，用 thinking 开关推断等级。 */
const replyEffort = (reply: AssistantMessage): ReasoningEffort =>
  reply.effort ?? (reply.thinking ? 'high' : 'off')

/** 旧版没有后台任务 ID 的未完成回复按「已停止」处理；有任务 ID 的等恢复流程接管。 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' &&
      (m.status === 'pending' || m.status === 'streaming') &&
      !m.generationId
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

const hasPendingGeneration = (session: Session) =>
  session.messages.some(
    (m) =>
      m.role === 'assistant' &&
      (m.status === 'pending' || m.status === 'streaming') &&
      typeof m.generationId === 'string'
  )

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    const summary = get().sessions.find((session) => session.id === id)
    let localSession: Session | undefined
    try {
      // 先读本地，网络校验在后台进行；这样冷启动/刷新可以先画出会话。
      localSession = await db.loadLocalSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      if (localSession) {
        const settled = settleInterrupted(normalizeSession(localSession))
        const session = sameSessionMeta(settled, summary)
          ? settled
          : summary
            ? {
                ...settled,
                title: summary.title,
                createdAt: summary.createdAt,
                updatedAt: summary.updatedAt,
              }
            : settled
        localSession = session
        touchSession(id)
        set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
        trimSessionCache()
        if (hasPendingGeneration(session)) {
          void recoverSessionGenerations(id)
          return
        }
      }

      // 没有本地副本时不要发条件请求，否则会拿到 304 却无内容可用。
      const loaded = await db.loadSession(id, localSession ? summary?.revision : undefined)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      if (!loaded) {
        if (!localSession) {
          throw new Error(`Session ${id} is missing from local storage`)
        }
        return
      }
      // 网络请求期间用户可能已经发送消息或切换分支；有本地修改时不覆盖。
      if (localSession && getSession(id) !== localSession) {
        return
      }
      const settled = settleInterrupted(normalizeSession(loaded.session))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSessionMeta(settled, summary)
        ? settled
        : summary
          ? {
              ...settled,
              title: summary.title,
              createdAt: summary.createdAt,
              updatedAt: summary.updatedAt,
            }
          : settled
      touchSession(id)
      set((state) => ({
        sessionCache: { ...state.sessionCache, [id]: session },
        sessions:
          loaded.revision === undefined
            ? state.sessions
            : state.sessions.map((item) =>
                item.id === id && item.revision !== loaded.revision
                  ? { ...item, revision: loaded.revision }
                  : item
              ),
      }))
      if (session !== loaded.session) {
        persist(id)
      }
      if (hasPendingGeneration(session)) {
        void recoverSessionGenerations(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        if (localSession) {
          return
        }
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0
        : !Object.hasOwn(state.streaming, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const stream of Object.values(get().streaming)) {
      stream.abort()
      void cancelGeneration(stream.generationId).catch(() => {})
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    if (getSession(id)) {
      void recoverSessionGenerations(id)
    }
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  const controller = getStreamController(id)
  if (controller) {
    titleRequests.delete(controller.generationId)
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    const stream = getStreamController(id)
    stream?.abort()
    if (stream) {
      void cancelGeneration(stream.generationId).catch(() => {})
    }
    // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReply = (sessionId: string) => {
  const stream = getStreamController(sessionId)
  if (!stream) {
    return
  }
  stream.cancelRequested = true
  void cancelGeneration(stream.generationId).catch((error) => {
    if (error instanceof ApiError && error.kind === 'http' && error.status === 404) {
      return
    }
    showToast(error instanceof Error ? error.message : translate('generationStopFailed'))
  })
}

const requestContextCompaction = async (
  sessionId: string,
  mode: 'auto' | 'manual',
  instruction = ''
) => {
  const session = getSession(sessionId)
  if (!session) {
    throw new Error('Session is not loaded.')
  }
  const response = await fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/compact`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, mode, instruction }),
  })
  const result = await response.json()
  if (!response.ok) {
    throw new Error(result.error?.message ?? `Compaction failed (${response.status})`)
  }
  if (result.compacted && result.compaction) {
    updateSession(sessionId, (current) => ({ ...current, compaction: result.compaction }))
    persist(sessionId)
  }
  return result
}

const runManualCompaction = async (sessionId: string, instruction: string) => {
  try {
    const result = await requestContextCompaction(sessionId, 'manual', instruction)
    showToast(result.compacted ? translate('contextCompacted') : translate('contextNoHistory'))
  } catch (error) {
    showToast(error instanceof Error ? error.message : translate('contextCompactionFailed'))
  }
}

const runSkillCommand = async (sessionId: string, argument: string) => {
  const command = argument.trim()
  if (!command || command === 'list') {
    try {
      const response = await fetch('/api/v1/skills', { credentials: 'same-origin' })
      const skills = await response.json()
      if (!response.ok) {
        throw new Error(skills.error?.message ?? 'Unable to list Skills.')
      }
      showToast(
        skills.length
          ? `Skills: ${skills.map((skill: { name: string }) => skill.name).join(', ')}`
          : 'No Skills installed.'
      )
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to list Skills.')
    }
    return
  }
  const enabled = !command.startsWith('-')
  const name = command.replace(/^[+-]/, '').trim()
  try {
    const response = await fetch(`/api/v1/sessions/${encodeURIComponent(sessionId)}/skills`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, enabled }),
    })
    const result = await response.json()
    if (!response.ok) {
      throw new Error(result.error?.message ?? 'Unable to update Skills.')
    }
    updateSession(sessionId, (session) => ({ ...session, activeSkills: result.activeSkills }))
    persist(sessionId)
    showToast(`${name} ${enabled ? 'enabled' : 'disabled'}.`)
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Unable to update Skills.')
  }
}

/**
 * 切换会话使用的模型；null 表示尚未创建会话，写入新会话的默认设置。
 * 模型变化时把不受支持的思考等级收回「关闭」。
 */
export const setSessionModel = (sessionId: string | null, model: ChatModel) => {
  if (sessionId === null) {
    setDefaultModel(model)
    return
  }
  if (!getSession(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    model,
    effort: normalizeEffort(model, session.effort ?? useSettings.getState().effort),
  }))
  persist(sessionId)
}

/** 切换会话的思考等级；null 表示尚未创建会话，写入新会话的默认设置。 */
export const setSessionEffort = (sessionId: string | null, effort: ReasoningEffort) => {
  if (sessionId === null) {
    setDefaultEffort(effort)
    return
  }
  if (!getSession(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    effort: normalizeEffort(session.model ?? useSettings.getState().model, effort),
  }))
  persist(sessionId)
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const draft = getDraft(targetSessionId)
  const compactCommand = /^\/compact(?:\s+([\s\S]*))?$/.exec(draft.text.trim())
  if (compactCommand) {
    if (
      !targetSessionId ||
      draft.attachments.length > 0 ||
      getStreamController(targetSessionId) ||
      !getSession(targetSessionId)
    ) {
      return false
    }
    clearDraft(targetSessionId)
    void runManualCompaction(targetSessionId, compactCommand[1]?.trim() ?? '')
    return true
  }
  const skillCommand = /^\/skill(?:\s+([\s\S]*))?$/.exec(draft.text.trim())
  if (skillCommand) {
    if (
      !targetSessionId ||
      draft.attachments.length > 0 ||
      getStreamController(targetSessionId) ||
      !getSession(targetSessionId)
    ) {
      return false
    }
    clearDraft(targetSessionId)
    void runSkillCommand(targetSessionId, skillCommand[1] ?? '')
    return true
  }
  const prepared = prepareDraftMessage(draft, useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) || getStreamController(sessionId) || !getSession(sessionId))
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply(current)
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 界面动作作为一条用户消息进入当前会话，并立即请求模型输出更新后的界面。 */
export const sendGenuiAction = (
  sessionId: string,
  action: string,
  payload: Record<string, unknown>
): boolean => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  if (deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  const name = action.trim()
  if (!session || !name) {
    return false
  }
  const now = Date.now()
  const history = getVisibleMessages(session)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: createGenuiActionMessage(name, payload),
    files: [],
    createdAt: now,
  }
  const reply = createReply(session)
  updateSession(sessionId, (current) => ({
    ...appendBranch(current, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

/** 重新生成当前路径上的回答：在原问题下新增版本，不覆盖旧回答和后续对话。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index =
    messageId === undefined ? path.length - 1 : path.findIndex((m) => m.id === messageId)
  const question = path[index - 1]
  if (question?.role !== 'user' || path[index]?.role !== 'assistant') {
    return
  }
  const history = path.slice(0, index - 1)
  const reply = createReply(session)
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply]),
    updatedAt: Date.now(),
    compaction: undefined,
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return false
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const previous = path[index]
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
  }
  const reply = createReply(session)
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path[index - 1]?.id ?? null, [question, reply]),
    updatedAt: Date.now(),
    compaction: undefined,
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  if (getStreamController(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...selectVersion(session, messageId),
    compaction: undefined,
  }))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.id !== messageId ||
    !canContinueReply(previous)
  ) {
    return
  }
  const { model, effort, search } = useSettings.getState()
  const replyModel = previous.model ?? model
  const nextEffort = normalizeEffort(
    replyModel,
    previous.effort ?? (previous.thinking ? 'high' : effort)
  )
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前设置。
    model: replyModel,
    effort: nextEffort,
    thinking: nextEffort !== 'off',
    search: previous.search ?? search,
    status: 'pending',
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
    generationId: createId(),
    generationSeq: 0,
  }
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || getStreamController(sessionId)) {
    return
  }
  const path = getVisibleMessages(session)
  const index = path.findIndex((message) => message.id === messageId)
  const question = path[index - 1]
  const previous = path[index]
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = {
    ...previous,
    status: 'pending',
    error: undefined,
    generationId: createId(),
    generationSeq: 0,
  }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, index - 1), question })
}

type Request = { history: Message[]; question: UserMessage; prefix?: AssistantMessage }

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (sessionId: string, serverIds: ReadonlyMap<string, string | null>) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) => ({
    ...session,
    messages: session.messages.map((message) =>
      message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
        ? {
            ...message,
            files: message.files.map((file) => {
              const serverId = serverIds.get(file.id)
              return serverId === undefined
                ? file
                : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
            }),
          }
        : message
    ),
  }))
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment('', file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  return {
    history: request.history.map(pick),
    question: pick(request.question),
    prefix: request.prefix,
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getContextRounds(request.history).flatMap(([user]) => user.files),
  ]
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getContextRounds(request.history).reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(file), aborted])
      if (serverId) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  const session = getSession(sessionId)
  const resolve = <T extends Message>(message: T): T =>
    (session?.messages.find((m) => m.id === message.id) as T | undefined) ?? message
  return {
    history: request.history.map(resolve),
    question: resolve(request.question),
    prefix: request.prefix,
  }
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getContextRounds(request.history)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 重试时原始快照里还是上一轮已被清掉的 serverId，先换成会话里的最新消息
  const targets =
    mentioned.length > 0
      ? new Set(mentioned)
      : collectServerFileIds(refreshRequest(sessionId, request))
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    return false
  }
  updateSession(sessionId, (current) => ({ ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const waitForReconnect = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const delay =
      Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5)) * (0.8 + Math.random() * 0.4)
    let timer: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      signal.removeEventListener('abort', done)
      resolve()
    }
    timer = setTimeout(done, delay)
    signal.addEventListener('abort', done, { once: true })
  })

const isRetryableGenerationError = (error: unknown) =>
  error instanceof ApiError &&
  (error.kind === 'network' ||
    error.kind === 'interrupted' ||
    (error.kind === 'http' &&
      (error.status === 408 || error.status === 429 || (error.status ?? 0) >= 500)))

/** Reader errors from a dropped SSE/fetch stream are plain errors; reconnect on any non-HTTP failure. */
const isRetryableStreamError = (error: unknown) =>
  !(error instanceof ApiError) || isRetryableGenerationError(error)

const ensureGenerationCreated = async (
  input: Parameters<typeof createGeneration>[0],
  signal: AbortSignal,
  isCancelled: () => boolean
) => {
  for (let attempt = 0; ; attempt += 1) {
    if (isCancelled()) {
      throw new ApiError('interrupted', '')
    }
    try {
      return await createGeneration(input, signal)
    } catch (error) {
      if (signal.aborted || isCancelled()) {
        throw error
      }
      if (!isRetryableGenerationError(error)) {
        throw error
      }
      await waitForReconnect(attempt, signal)
      throwIfAborted(signal)
      if (isCancelled()) {
        throw new ApiError('interrupted', '')
      }
    }
  }
}

type GenerationOutcome =
  | { outcome: 'completed' | 'stopped' }
  | { outcome: 'error'; error: ApiError }

type GenerationResult =
  | { outcome: 'completed'; reply: AssistantMessage; receivedContent: boolean }
  | { outcome: 'stopped'; reply: AssistantMessage; receivedContent: boolean }
  | { outcome: 'error'; error: ApiError; reply: AssistantMessage; receivedContent: boolean }

const generationOutcomeFor = (status: GenerationStatusEvent): GenerationOutcome => {
  if (status.status === 'completed') {
    return { outcome: 'completed' }
  }
  if (status.status === 'cancelled') {
    return { outcome: 'stopped' }
  }
  if (status.status === 'error' || status.status === 'interrupted') {
    return {
      outcome: 'error',
      error: new ApiError(
        'stream',
        status.error ?? status.message?.error?.message ?? 'Generation failed.'
      ),
    }
  }
  throw new ApiError('protocol', 'Unexpected generation status.')
}

const mergeSnapshotMessage = (
  current: AssistantMessage,
  incoming: AssistantMessage
): AssistantMessage => ({
  ...incoming,
  parentId: current.parentId,
  selectedChildId: current.selectedChildId,
})

/**
 * Follow a server generation through snapshot + live events + terminal status.
 * Reconnect loops are local only: a dropped HTTP response never sends a cancel or re-creates the turn.
 */
const followGeneration = async ({
  generationId,
  reply,
  signal,
  onReply,
  onTitle,
}: {
  generationId: string
  reply: AssistantMessage
  signal: AbortSignal
  onReply: (reply: AssistantMessage) => void
  onTitle: (title: string) => void
}): Promise<GenerationResult> => {
  let current = reply
  let blockIndexes = new Map<number, number>()
  let receivedContent = false
  const baselineBlocks = reply.blocks.length

  for (let attempt = 0; ; attempt += 1) {
    try {
      const status = await streamGeneration(
        generationId,
        {
          onSnapshot(snapshot: GenerationSnapshot) {
            if (snapshot.blockIndexes) {
              blockIndexes = new Map(snapshot.blockIndexes)
            }
            if (snapshot.message) {
              current = mergeSnapshotMessage(current, snapshot.message)
              receivedContent ||= snapshot.message.blocks.length > baselineBlocks
            }
            if (snapshot.title) {
              onTitle(snapshot.title)
            }
            onReply(current)
          },
          onEvent(event: MessageStreamEvent, seq: number) {
            if (event.type === 'content_block_start') {
              receivedContent = true
            }
            if (event.type === 'message_delta' && event.delta.title) {
              onTitle(event.delta.title)
            }
            current = applyEvent(current, event, Date.now(), blockIndexes)
            if (seq > 0) {
              current = { ...current, generationSeq: seq }
            }
            onReply(current)
          },
          onStatus(status: GenerationStatusEvent) {
            if (status.message) {
              current = mergeSnapshotMessage(current, status.message)
            }
            if (status.blockIndexes) {
              blockIndexes = new Map(status.blockIndexes)
            }
            if (status.seq > 0) {
              current = { ...current, generationSeq: status.seq }
            }
            if (status.title) {
              onTitle(status.title)
            }
            onReply(current)
          },
        },
        signal
      )
      const outcome = generationOutcomeFor(status)
      if (outcome.outcome === 'error') {
        return {
          outcome: 'error',
          error: outcome.error,
          reply: current,
          receivedContent,
        }
      }
      if (outcome.outcome === 'completed') {
        return { outcome: 'completed', reply: current, receivedContent }
      }
      return { outcome: 'stopped', reply: current, receivedContent }
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      if (!isRetryableStreamError(error)) {
        throw error
      }
      await waitForReconnect(attempt, signal)
      throwIfAborted(signal)
    }
  }
}

const generationRecoveries = new Map<string, Promise<void>>()

/**
 * Reattach a pending assistant message to its existing background job.
 * Network failures keep retrying with backoff; only an explicit 404/terminal result settles it.
 */
const recoverReply = async (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId) || getStreamController(sessionId)) {
    return
  }
  const initial = getSession(sessionId)?.messages.find((message) => message.id === messageId)
  if (!initial || initial.role !== 'assistant' || !initial.generationId) {
    return
  }
  const generationId = initial.generationId
  const controller = new AbortController()
  const handle: ActiveStream = { generationId, abort: () => controller.abort() }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: handle } }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)
  const applyTitle = (value: string) => {
    const title = value.trim()
    if (!title || get().importingHistory) {
      return
    }
    const current = getSession(sessionId)
    if (!current || current.title) {
      return
    }
    updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
  }

  try {
    const result = await followGeneration({
      generationId,
      reply,
      signal: controller.signal,
      onReply(next) {
        reply = next
        if (document.visibilityState === 'hidden') {
          flush()
        } else {
          frame ||= requestAnimationFrame(flush)
        }
      },
      onTitle: applyTitle,
    })
    reply = result.reply
    if (result.outcome === 'completed') {
      reply = settleReply(reply, 'done', Date.now())
    } else if (result.outcome === 'stopped') {
      reply = settleReply(reply, 'stopped', Date.now())
    } else {
      const error = result.error
      reply = settleReply(reply, 'error', Date.now(), {
        kind: error.kind,
        message: error.message,
        status: error.status,
        localMessage: error.localMessage,
      })
    }
  } catch (error) {
    if (controller.signal.aborted) {
      reply = settleReply(reply, 'stopped', Date.now())
    } else if (error instanceof ApiError && error.kind === 'http' && error.status === 404) {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'network',
        message: 'Generation is no longer available.',
      })
    } else if (error instanceof ApiError) {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: error.kind,
        message: error.message,
        status: error.status,
        localMessage: error.localMessage,
      })
    } else {
      reply = settleReply(reply, 'error', Date.now(), {
        kind: 'protocol',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  } finally {
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}

/** Recover every pending assistant reply in a session. At most one job per session runs at once. */
const recoverSessionGenerations = (sessionId: string): Promise<void> => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    getStreamController(sessionId)
  ) {
    return Promise.resolve()
  }
  const running = generationRecoveries.get(sessionId)
  if (running) {
    return running
  }
  const session = getSession(sessionId)
  if (!session) {
    return Promise.resolve()
  }
  const pendingIds = session.messages
    .filter(
      (message) =>
        message.role === 'assistant' &&
        (message.status === 'pending' || message.status === 'streaming') &&
        typeof message.generationId === 'string'
    )
    .map((message) => message.id)
  if (pendingIds.length === 0) {
    return Promise.resolve()
  }
  const task = (async () => {
    for (const messageId of pendingIds) {
      if (getStreamController(sessionId)) {
        return
      }
      const current = getSession(sessionId)?.messages.find((message) => message.id === messageId)
      if (!current || current.role !== 'assistant' || !current.generationId) {
        continue
      }
      await recoverReply(sessionId, messageId)
    }
  })().finally(() => {
    generationRecoveries.delete(sessionId)
  })
  generationRecoveries.set(sessionId, task)
  return task
}

const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const controller = new AbortController()
  let generationId = initial.generationId ?? createId()
  let reply: AssistantMessage = {
    ...initial,
    generationId,
    generationSeq: 0,
  }
  const handle: ActiveStream = {
    generationId,
    abort: () => controller.abort(),
  }
  if (!getSession(sessionId)?.title) {
    titleRequests.add(generationId)
  }
  set((state) => ({ streaming: { ...state.streaming, [sessionId]: handle } }))
  updateReply(sessionId, reply)
  persist(sessionId)
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(sessionId, flush)
  const publish = (next: AssistantMessage) => {
    reply = next
    if (document.visibilityState === 'hidden') {
      flush()
    } else {
      frame ||= requestAnimationFrame(flush)
    }
  }
  const applyTitle = (value: string) => {
    const title = value.trim()
    if (
      !title ||
      !titleRequests.has(generationId) ||
      controller.signal.aborted ||
      get().importingHistory
    ) {
      return
    }
    const session = getSession(sessionId)
    if (session?.title) {
      titleRequests.delete(generationId)
      return
    }
    updateSession(sessionId, (current) => (current.title ? current : { ...current, title }))
    titleRequests.delete(generationId)
  }

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        preparing = false
        try {
          const compaction = await requestContextCompaction(sessionId, 'auto')
          if (compaction.compacted) {
            showToast(translate('contextCompactedAuto'))
          }
        } catch (error) {
          showToast(error instanceof Error ? error.message : translate('contextCompactionFailed'))
        }
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const currentSession = getSession(sessionId)
        const compactedIds = new Set(currentSession?.compaction?.summarizedMessageIds ?? [])
        const contextHistory = prepared.history.filter((message) => !compactedIds.has(message.id))
        const system = currentSession?.compaction?.summary
          ? `${SYSTEM_PROMPT}\n\nEarlier conversation summary:\n${currentSession.compaction.summary}`
          : SYSTEM_PROMPT
        const requestModel = initial.model ?? useSettings.getState().model
        const requestEffort = normalizeEffort(requestModel, replyEffort(initial))
        const messages = toRequestMessages(
          contextHistory,
          prepared.question,
          prepared.prefix,
          requestEffort !== 'off',
          latestReminder,
          getModelInfo(requestModel).vision
        )
        const requestBody: CreateMessageRequest = {
          model: requestModel,
          system,
          messages,
          thinking: { type: requestEffort === 'off' ? 'disabled' : 'enabled' },
          ...(requestEffort === 'off' ? {} : { output_config: { effort: requestEffort } }),
          safety_check: SAFETY_CHECK,
          tools: serverTools(initial.search ?? false),
          ...(titleRequests.has(generationId) ? { title: { enabled: true } } : {}),
        }
        await ensureGenerationCreated(
          {
            id: generationId,
            sessionId,
            assistant: reply,
            request: requestBody,
          },
          controller.signal,
          () => handle.cancelRequested === true
        )
        if (handle.cancelRequested) {
          void cancelGeneration(generationId).catch(() => {})
        }
        const result = await followGeneration({
          generationId,
          reply,
          signal: controller.signal,
          onReply: publish,
          onTitle: applyTitle,
        })
        reply = result.reply
        receivedContent ||= result.receivedContent
        if (result.outcome === 'completed') {
          reply = settleReply(reply, 'done', Date.now())
          break
        }
        if (result.outcome === 'stopped') {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        throw result.error
      } catch (error) {
        if (controller.signal.aborted || handle.cancelRequested) {
          if (handle.cancelRequested) {
            void cancelGeneration(generationId).catch(() => {})
          }
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, request, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          titleRequests.delete(generationId)
          generationId = createId()
          handle.generationId = generationId
          if (!getSession(sessionId)?.title) {
            titleRequests.add(generationId)
          }
          reply = {
            ...reply,
            generationId,
            generationSeq: 0,
            status: 'pending',
            endedAt: undefined,
            error: undefined,
          }
          updateReply(sessionId, reply)
          persist(sessionId)
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(generationId)
    streamFlushes.delete(sessionId)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== sessionId)
      ),
    }))
    persist(sessionId)
  }
}
