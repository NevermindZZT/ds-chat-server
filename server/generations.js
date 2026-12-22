import { randomUUID } from 'node:crypto'
import { applyEvent, settleReply } from '../shared/assistant-state.js'
import {
  createGenerationJobRecord,
  finishGenerationJobRecord,
  findActiveGenerationJob,
  getSession,
  getGenerationJobRecord,
  getGenerationJobRecordById,
  latestGenerationJobTitle,
  listActiveGenerationJobs,
  listGenerationJobRecords,
  listUntitledSessions,
  markGenerationJobCancellation,
  markGenerationJobRunning,
  updateSessionTitleIfEmpty,
  updateGenerationJobSnapshot,
} from './db.js'
import { fallbackTitleForSession } from './adapters/common.js'

const EVENT_TYPES = new Set([
  'message_start',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'message_delta',
  'message_stop',
])
const SNAPSHOT_PERSIST_INTERVAL_MS = 1_000
const SUBSCRIPTION_MAX_ITEMS = 4_000
const SUBSCRIPTION_MAX_BYTES = 16 * 1024 * 1024

export class GenerationError extends Error {
  constructor(message, code, statusCode) {
    super(message)
    this.name = 'GenerationError'
    this.code = code
    this.statusCode = statusCode
  }
}

export class GenerationConflictError extends GenerationError {
  constructor(activeGenerationId) {
    super('A generation is already running for this session.', 'generation_in_progress', 409)
    this.name = 'GenerationConflictError'
    this.activeGenerationId = activeGenerationId
  }
}

/** Bounded per-subscriber queue; overflow disconnects only the viewer, never the generation. */
export class GenerationSubscription {
  #items = []
  #waiters = []
  #bytes = 0
  #error = null
  #ended = false
  #onOverflow
  #onClose

  constructor({
    maxItems = SUBSCRIPTION_MAX_ITEMS,
    maxBytes = SUBSCRIPTION_MAX_BYTES,
    onOverflow,
    onClose,
  } = {}) {
    this.maxItems = maxItems
    this.maxBytes = maxBytes
    this.#onOverflow = onOverflow
    this.#onClose = onClose
  }

  push(item) {
    if (this.#ended || this.#error) {
      return false
    }
    const size = itemBytes(item)
    if (this.#items.length >= this.maxItems || this.#bytes + size > this.maxBytes) {
      this.#fail(
        new GenerationError(
          'Generation event stream is too far behind.',
          'generation_subscriber_overflow',
          429
        )
      )
      this.#onOverflow?.()
      return false
    }
    this.#items.push(item)
    this.#bytes += size
    this.#wake()
    return true
  }

  /** Finish normally after draining already queued items. */
  end() {
    if (this.#ended) {
      return
    }
    this.#ended = true
    this.#wake()
  }

  #fail(error) {
    if (this.#ended) {
      return
    }
    this.#error = error
    this.#items = []
    this.#bytes = 0
    this.#ended = true
    this.#wake()
  }

  /** Returns the next item, `undefined` after a wait timeout, or `null` when the stream ended. */
  next(timeoutMs = 0) {
    if (this.#items.length > 0) {
      return Promise.resolve(this.#shift())
    }
    if (this.#error) {
      return Promise.reject(this.#error)
    }
    if (this.#ended) {
      return Promise.resolve(null)
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null }
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.#waiters.indexOf(waiter)
          if (index >= 0) {
            this.#waiters.splice(index, 1)
          }
          resolve(undefined)
        }, timeoutMs)
        waiter.timer.unref?.()
      }
      this.#waiters.push(waiter)
    })
  }

  unsubscribe() {
    this.#onClose?.()
    this.end()
  }

  get closed() {
    return this.#ended
  }

  #shift() {
    const item = this.#items.shift()
    this.#bytes -= itemBytes(item)
    return item
  }

  #wake() {
    while (this.#waiters.length > 0 && (this.#items.length > 0 || this.#ended || this.#error)) {
      const waiter = this.#waiters.shift()
      if (waiter.timer) {
        clearTimeout(waiter.timer)
      }
      if (this.#error) {
        waiter.reject(this.#error)
      } else if (this.#items.length > 0) {
        waiter.resolve(this.#shift())
      } else {
        waiter.resolve(null)
      }
    }
  }
}

const itemBytes = (item) => {
  if (item.kind === 'snapshot' || item.kind === 'status') {
    return Buffer.byteLength(JSON.stringify(item), 'utf8')
  }
  return Buffer.byteLength(JSON.stringify(item.data ?? ''), 'utf8')
}

const eventView = (runtime) => ({
  id: runtime.id,
  userId: runtime.userId,
  sessionId: runtime.sessionId,
  assistantMessageId: runtime.assistantMessageId,
  model: runtime.model,
  status: runtime.status,
  title: runtime.title,
  assistant: runtime.assistant,
  error: runtime.error,
  errorCode: runtime.errorCode,
  seq: runtime.seq,
  cancelRequested: runtime.cancelRequested,
  createdAt: runtime.createdAt,
  startedAt: runtime.startedAt,
  finishedAt: runtime.finishedAt,
})

const jobView = (job) => ({
  id: job.id,
  userId: job.userId,
  sessionId: job.sessionId,
  assistantMessageId: job.assistantMessageId,
  model: job.model,
  status: job.status,
  title: job.title,
  assistant: job.assistant,
  error: job.error,
  errorCode: job.errorCode,
  seq: job.seq,
  cancelRequested: job.cancelRequested,
  createdAt: job.createdAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt,
})

const terminal = (status) => !['queued', 'running'].includes(status)

const normalizeTitle = (value) => (typeof value === 'string' ? value.trim().slice(0, 2000) : '')

export function createGenerationRuntime({ log = () => {} } = {}) {
  const active = new Map()

  const snapshotItem = (runtime) => ({
    kind: 'snapshot',
    generationId: runtime.id,
    status: runtime.status,
    seq: runtime.seq,
    assistant: runtime.assistant,
    title: runtime.title,
    error: runtime.error,
    errorCode: runtime.errorCode,
    blockIndexes: [...runtime.blockIndexes.entries()],
  })

  const statusItem = (runtime) => ({
    kind: 'status',
    generationId: runtime.id,
    status: runtime.status,
    seq: runtime.seq,
    assistant: runtime.assistant,
    title: runtime.title,
    error: runtime.error,
    errorCode: runtime.errorCode,
    blockIndexes: [...runtime.blockIndexes.entries()],
  })

  const removeSubscriber = (runtime, subscription) => {
    runtime.subscribers.delete(subscription)
  }

  const subscribeRuntime = (runtime, { snapshot = true, maxItems, maxBytes } = {}) => {
    const subscription = new GenerationSubscription({
      maxItems,
      maxBytes,
      onOverflow: () => removeSubscriber(runtime, subscription),
      onClose: () => removeSubscriber(runtime, subscription),
    })
    runtime.subscribers.add(subscription)
    if (snapshot) {
      subscription.push(snapshotItem(runtime))
    }
    return subscription
  }

  const persistSnapshot = (runtime) => {
    runtime.persistTimer = null
    if (runtime.finalized) {
      return
    }
    updateGenerationJobSnapshot(runtime.id, {
      assistant: runtime.assistant,
      seq: runtime.seq,
      title: runtime.title,
    }).catch((error) =>
      log({ err: error, generationId: runtime.id }, 'Unable to persist generation snapshot')
    )
  }

  const persistSessionTitle = async (runtime, title) => {
    if (!runtime.sessionId || !title) {
      return
    }
    try {
      await updateSessionTitleIfEmpty(runtime.userId, runtime.sessionId, title)
    } catch (error) {
      log({ err: error, generationId: runtime.id }, 'Unable to persist session title')
    }
  }

  const scheduleSnapshot = (runtime) => {
    if (runtime.persistTimer || runtime.finalized) {
      return
    }
    runtime.persistTimer = setTimeout(() => persistSnapshot(runtime), SNAPSHOT_PERSIST_INTERVAL_MS)
    runtime.persistTimer.unref?.()
  }

  const emitEvent = async (runtime, eventName, data) => {
    if (runtime.finalized) {
      return
    }
    runtime.seq += 1
    const now = Date.now()
    if (data && typeof data === 'object' && EVENT_TYPES.has(data.type) && runtime.assistant) {
      runtime.assistant = applyEvent(runtime.assistant, data, now, runtime.blockIndexes)
    }
    if (data && typeof data === 'object') {
      if (data.type === 'message_delta' && typeof data.delta?.title === 'string') {
        const title = normalizeTitle(data.delta.title)
        if (title && !runtime.title) {
          runtime.title = title
          void persistSessionTitle(runtime, title)
        }
      }
      if (
        !runtime.error &&
        (eventName === 'error' || data.type === 'error' || (data.error && !data.type))
      ) {
        runtime.error =
          typeof data.error?.message === 'string'
            ? data.error.message
            : typeof data.message === 'string'
              ? data.message
              : 'Model request failed.'
      }
    }
    if (runtime.assistant) {
      runtime.assistant = {
        ...runtime.assistant,
        generationId: runtime.id,
        generationSeq: runtime.seq,
      }
    }
    const event = { kind: 'event', eventName, data, seq: runtime.seq }
    for (const subscriber of runtime.subscribers) {
      subscriber.push(event)
    }
    scheduleSnapshot(runtime)
  }

  const finalize = async (runtime, result = {}) => {
    if (runtime.finalized || runtime.finalizing) {
      return
    }
    runtime.finalizing = true
    if (runtime.persistTimer) {
      clearTimeout(runtime.persistTimer)
      runtime.persistTimer = null
    }
    const completed = result.status === 'completed'
    const cancelled = result.status === 'aborted' && runtime.cancelRequested
    const status = completed ? 'completed' : cancelled ? 'cancelled' : 'error'
    const errorMessage =
      status === 'completed' || status === 'cancelled'
        ? null
        : (result.error?.message ?? runtime.error ?? 'Generation failed.')
    const errorStatus =
      status === 'error' && typeof result.error?.status === 'number'
        ? result.error.status
        : undefined
    const errorCode =
      status === 'error'
        ? (result.error?.code ??
          (runtime.cancelRequested ? 'generation_cancelled' : 'generation_failed'))
        : null
    const replyStatus =
      status === 'completed' ? 'done' : status === 'cancelled' ? 'stopped' : 'error'
    if (!runtime.title && runtime.titleEnabled) {
      let session = null
      if (runtime.sessionId) {
        try {
          session = (await getSession(runtime.userId, runtime.sessionId))?.data ?? null
        } catch (error) {
          log({ err: error, generationId: runtime.id }, 'Unable to load session for title fallback')
        }
      }
      const fallback = fallbackTitleForSession(session) ?? runtime.titleFallback
      runtime.title = normalizeTitle(fallback) || null
    }
    if (runtime.title) {
      await persistSessionTitle(runtime, runtime.title)
    }
    const assistant = runtime.assistant
    const finalAssistant = assistant
      ? settleReply(
          {
            ...assistant,
            generationId: runtime.id,
            generationSeq: runtime.seq,
          },
          replyStatus,
          Date.now(),
          status === 'error'
            ? { kind: 'stream', message: errorMessage, status: errorStatus }
            : undefined
        )
      : assistant
    runtime.status = status
    runtime.error = errorMessage
    runtime.errorCode = errorCode
    runtime.assistant = finalAssistant
    runtime.finishedAt = new Date().toISOString()
    let job = null
    try {
      job = await finishGenerationJobRecord(runtime.id, {
        status,
        assistant: finalAssistant,
        error: errorMessage,
        errorCode,
        title: runtime.title,
        seq: runtime.seq,
      })
    } catch (error) {
      log({ err: error, generationId: runtime.id }, 'Unable to finish generation job')
    }
    if (job) {
      runtime.startedAt = job.startedAt
      runtime.finishedAt = job.finishedAt
    }
    runtime.finalized = true
    runtime.finalizing = false
    active.delete(runtime.id)
    const item = statusItem(runtime)
    for (const subscriber of runtime.subscribers) {
      subscriber.push(item)
      subscriber.end()
    }
    runtime.subscribers.clear()
    return jobView(job ?? eventView(runtime))
  }

  const insertRuntime = (job, { titleEnabled = false, titleFallback = null } = {}) => {
    const runtime = {
      id: job.id,
      userId: job.userId,
      sessionId: job.sessionId,
      assistantMessageId: job.assistantMessageId,
      model: job.model,
      status: 'queued',
      title: job.title,
      titleEnabled,
      titleFallback: normalizeTitle(titleFallback) || null,
      assistant: job.assistant,
      error: job.error,
      errorCode: job.errorCode,
      seq: job.seq,
      cancelRequested: false,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      controller: new AbortController(),
      blockIndexes: new Map(),
      subscribers: new Set(),
      persistTimer: null,
      finalized: false,
      finalizing: false,
      started: false,
      promise: null,
    }
    active.set(runtime.id, runtime)
    return runtime
  }

  const getActive = (id, userId) => {
    const runtime = active.get(id)
    return runtime && runtime.userId === userId ? runtime : null
  }

  const recoverInterruptedJobs = async () => {
    const jobs = await listActiveGenerationJobs()
    for (const job of jobs) {
      const message = 'The server restarted before this generation finished.'
      let assistant = job.assistant
      if (assistant && typeof assistant === 'object') {
        assistant = settleReply(
          { ...assistant, generationId: job.id, generationSeq: job.seq },
          'error',
          Date.now(),
          { kind: 'stream', message }
        )
      }
      try {
        await finishGenerationJobRecord(job.id, {
          status: 'interrupted',
          assistant,
          error: message,
          errorCode: 'server_restarted',
          title: job.title,
          seq: job.seq,
        })
      } catch (error) {
        log({ err: error, generationId: job.id }, 'Unable to mark interrupted generation')
      }
    }
    return jobs.length
  }

  const createJob = async ({
    id,
    userId,
    sessionId = null,
    assistant,
    model,
    titleEnabled = false,
    titleFallback = null,
  }) => {
    const generationId = typeof id === 'string' && id ? id : randomUUID()
    if (!assistant || typeof assistant !== 'object' || typeof assistant.id !== 'string') {
      throw new GenerationError(
        'A starting assistant message is required.',
        'invalid_generation',
        400
      )
    }
    const initialAssistant = {
      ...assistant,
      generationId,
      generationSeq: 0,
    }
    let created = false
    try {
      created = await createGenerationJobRecord({
        id: generationId,
        userId,
        sessionId,
        assistantMessageId: initialAssistant.id,
        model,
        assistant: initialAssistant,
      })
    } catch (error) {
      if (sessionId) {
        const current = await findActiveGenerationJob(userId, sessionId)
        if (current) {
          throw new GenerationConflictError(current.id)
        }
      }
      throw error
    }
    if (!created) {
      const existing = await getGenerationJobRecordById(generationId)
      if (!existing) {
        throw new GenerationError('Unable to create generation.', 'generation_create_failed', 500)
      }
      if (existing.userId !== userId) {
        throw new GenerationError('Generation ID is already in use.', 'generation_id_conflict', 409)
      }
      return { job: jobView(existing), created: false, runtime: active.get(generationId) ?? null }
    }
    const job = await getGenerationJobRecord(userId, generationId)
    if (!job) {
      throw new GenerationError('Unable to load generation.', 'generation_create_failed', 500)
    }
    return {
      job: jobView(job),
      created: true,
      runtime: insertRuntime(job, { titleEnabled, titleFallback }),
    }
  }

  /** 修复历史会话：优先使用已生成的标题，没有则从首条用户消息/附件名兜底。 */
  const backfillSessionTitles = async () => {
    const sessions = await listUntitledSessions()
    let repaired = 0
    for (const session of sessions) {
      if (!session.userId || !session.sessionId) {
        continue
      }
      try {
        const generated = await latestGenerationJobTitle(session.userId, session.sessionId)
        const title = normalizeTitle(generated) || fallbackTitleForSession(session.data)
        if (title && (await updateSessionTitleIfEmpty(session.userId, session.sessionId, title))) {
          repaired += 1
        }
      } catch (error) {
        log({ err: error, sessionId: session.sessionId }, 'Unable to backfill session title')
      }
    }
    return repaired
  }

  const startJob = (id, executor) => {
    const runtime = active.get(id)
    if (!runtime || runtime.started) {
      return runtime?.promise ?? Promise.resolve(null)
    }
    runtime.started = true
    runtime.promise = (async () => {
      if (runtime.cancelRequested || runtime.controller.signal.aborted) {
        return finalize(runtime, { status: 'aborted' })
      }
      try {
        const running = await markGenerationJobRunning(id)
        if (!running) {
          return null
        }
        runtime.status = 'running'
        runtime.startedAt = running.startedAt
        if (runtime.cancelRequested || runtime.controller.signal.aborted) {
          return finalize(runtime, { status: 'aborted' })
        }
        const result = await executor({
          id: runtime.id,
          userId: runtime.userId,
          sessionId: runtime.sessionId,
          assistantMessageId: runtime.assistantMessageId,
          model: runtime.model,
          signal: runtime.controller.signal,
          emit: (eventName, data) => emitEvent(runtime, eventName, data),
        })
        return finalize(runtime, result ?? {})
      } catch (error) {
        if (runtime.cancelRequested || runtime.controller.signal.aborted) {
          return finalize(runtime, { status: 'aborted' })
        }
        const message = error instanceof Error ? error.message : 'Generation failed.'
        return finalize(runtime, {
          status: 'error',
          error: {
            status: typeof error?.statusCode === 'number' ? error.statusCode : 502,
            code: error?.code,
            message,
          },
        })
      }
    })()
    return runtime.promise
  }

  const cancelJob = async (userId, id) => {
    const runtime = getActive(id, userId)
    if (runtime) {
      runtime.cancelRequested = true
      await markGenerationJobCancellation(id).catch((error) =>
        log({ err: error, generationId: id }, 'Unable to mark generation cancellation')
      )
      runtime.controller.abort(new Error('Generation cancelled by user.'))
      return eventView(runtime)
    }
    const job = await getGenerationJobRecord(userId, id)
    return job ? jobView(job) : null
  }

  const getJob = async (userId, id) => {
    const runtime = getActive(id, userId)
    if (runtime) {
      return eventView(runtime)
    }
    const job = await getGenerationJobRecord(userId, id)
    return job ? jobView(job) : null
  }

  const listJobs = async (userId, sessionId, limit) => {
    const jobs = await listGenerationJobRecords(userId, sessionId, limit)
    return jobs.map(jobView)
  }

  const subscribe = async (userId, id, options = {}) => {
    const runtime = getActive(id, userId)
    if (runtime) {
      return subscribeRuntime(runtime, options)
    }
    const job = await getGenerationJobRecord(userId, id)
    if (!job) {
      return null
    }
    const terminalView = {
      ...job,
      status: terminal(job.status) ? job.status : 'interrupted',
      error: terminal(job.status)
        ? job.error
        : 'This generation is no longer running on the server.',
      errorCode: terminal(job.status) ? job.errorCode : 'generation_missing',
    }
    const subscription = new GenerationSubscription({
      maxItems: options.maxItems,
      maxBytes: options.maxBytes,
    })
    if (options.snapshot !== false) {
      subscription.push({
        kind: 'snapshot',
        generationId: terminalView.id,
        status: terminalView.status,
        seq: terminalView.seq,
        assistant: terminalView.assistant,
        title: terminalView.title,
        error: terminalView.error,
        errorCode: terminalView.errorCode,
        blockIndexes: [],
      })
    }
    subscription.push({
      kind: 'status',
      generationId: terminalView.id,
      status: terminalView.status,
      seq: terminalView.seq,
      assistant: terminalView.assistant,
      title: terminalView.title,
      error: terminalView.error,
      errorCode: terminalView.errorCode,
      blockIndexes: [],
    })
    subscription.end()
    return subscription
  }

  const cancelJobsFor = async (userId, sessionId) => {
    for (const runtime of active.values()) {
      if (
        runtime.userId === userId &&
        (sessionId === undefined || runtime.sessionId === sessionId)
      ) {
        runtime.cancelRequested = true
        runtime.controller.abort(new Error('Generation cancelled with its session.'))
      }
    }
  }

  /** Wait briefly for aborted jobs to release files/tools before session data is deleted. */
  const waitForIdle = async (userId, sessionId, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const matches = [...active.values()].filter(
        (runtime) =>
          runtime.userId === userId && (sessionId === undefined || runtime.sessionId === sessionId)
      )
      if (matches.length === 0) {
        return true
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        return false
      }
      const pending = matches.map((runtime) => runtime.promise).filter(Boolean)
      if (pending.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)))
        continue
      }
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining))),
      ])
    }
  }

  return {
    recoverInterruptedJobs,
    backfillSessionTitles,
    createJob,
    startJob,
    cancelJob,
    cancelJobsFor,
    waitForIdle,
    getJob,
    listJobs,
    subscribe,
  }
}
