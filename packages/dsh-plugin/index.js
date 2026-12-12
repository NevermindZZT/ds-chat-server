import { createHash, randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  SESSION_FORMAT_VERSION,
  Session,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import {
  fetchMetaFromValue,
  formatFetchOutput,
  formatSearchOutput,
  searchMetaFromValue,
} from '@deepseek-ai/dsh-tool-web'

const SKILL_PROVIDER_ID = 'chat-server'
const HOST_ROUTE = '/api/dsh-chat-server/plugin'
const TOKEN_RECORD_KEY = credentialKey('dsh-chat-server', 'access-token')
const BASE_URL_RECORD_KEY = credentialKey('dsh-chat-server', 'base-url')
const DEFAULT_BASE_URL = 'http://127.0.0.1:3000'
const MAX_PLUGIN_REQUEST_BYTES = 2 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
const MAX_SESSION_MESSAGES = 10_000
const FETCH_TIMEOUT_MS = 60_000
const FETCH_MAX_OUTPUT_CHARS = 4_000

export const Config = Schema.object({
  baseUrl: Schema.string()
    .default('http://127.0.0.1:3000')
    .description(
      'Chat Server base URL. Plain HTTP is accepted for loopback and local-network addresses.'
    ),
})

export const inject = [
  'credentials',
  'connection',
  'sessionPersistence',
  'workspaceRegistry',
  'skills',
]

/**
 * Host-side DSH bundle. The bearer token is stored only in DSH credentials.
 * UI calls arrive through the owner-authenticated Connection Fetch carrier.
 */
export function apply(ctx, config) {
  const state = { baseUrl: configuredBaseUrl(ctx, config.baseUrl) }
  let invalidateSkills = () => {}

  ctx.skills.registerProvider((control) => {
    invalidateSkills = control.invalidate
    return {
      name: SKILL_PROVIDER_ID,
      async list(options = {}) {
        const signal = options.signal ?? control.signal
        try {
          const summaries = await fetchSkills(ctx, state.baseUrl, signal)
          return {
            complete: true,
            candidates: summaries.map((summary, rank) => ({
              ...normalizeSkillSummary(summary),
              rank,
              locator: summary.name,
            })),
          }
        } catch (error) {
          if (signal?.aborted) {
            throw signal.reason
          }
          ctx.logger.warn('dsh-chat-server: Skills discovery is unavailable')
          return { candidates: [], complete: false }
        }
      },
      async get(candidate, options = {}) {
        const signal = options.signal ?? control.signal
        const name = typeof candidate.locator === 'string' ? candidate.locator : candidate.name
        try {
          const definition = await fetchSkill(ctx, state.baseUrl, name, signal)
          if (!isRecord(definition) || definition.name !== name) {
            throw new Error('Chat Server returned a different Skill')
          }
          return normalizeSkillDefinition(definition)
        } catch (error) {
          if (signal?.aborted) {
            throw signal.reason
          }
          ctx.logger.warn(`dsh-chat-server: failed to load Skill ${safeLabel(name)}`)
          return undefined
        }
      },
    }
  })

  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: HOST_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) =>
          handlePluginRequest(ctx, state, request, () => invalidateSkills()),
      }),
    'dsh-chat-server: browser-to-Host route'
  )
}

const SESSION_ID_PATTERN = /^[\w.-]{1,128}$/

function assertSessionId(value) {
  if (typeof value !== 'string' || !SESSION_ID_PATTERN.test(value)) {
    throw new PluginFailure('invalid-session-id', 'Choose a valid Chat Server conversation.', 400)
  }
  return value
}

async function readRemoteSession(ctx, baseUrl, sessionId, signal) {
  assertSessionId(sessionId)
  const auth = await requireAuth(ctx, baseUrl)
  const data = await fetchJson(baseUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    headers: bearerHeaders(auth.token),
    signal,
  })
  if (!isRecord(data) || data.id !== sessionId || !Array.isArray(data.messages)) {
    throw new PluginFailure(
      'invalid-session-detail',
      'The Chat Server returned an invalid conversation.',
      502
    )
  }
  return data
}

async function saveRemoteSession(ctx, baseUrl, session, signal) {
  if (!isRecord(session)) {
    throw new PluginFailure('invalid-session-payload', 'A conversation payload is required.', 400)
  }
  const sessionId = assertSessionId(session.id)
  if (!Array.isArray(session.messages) || session.messages.length > MAX_SESSION_MESSAGES) {
    throw new PluginFailure(
      'invalid-session-payload',
      'The conversation messages are invalid.',
      400
    )
  }
  const auth = await requireAuth(ctx, baseUrl)
  const result = await fetchJson(baseUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PUT',
    headers: { ...bearerHeaders(auth.token), 'content-type': 'application/json' },
    body: JSON.stringify(session),
    signal,
  })
  return { revision: isRecord(result) ? (result.revision ?? null) : null }
}

async function createRemoteSession(ctx, baseUrl, signal) {
  const now = Date.now()
  const session = {
    id: randomUUID(),
    title: '',
    createdAt: now,
    updatedAt: now,
    messages: [],
    rootMessageId: null,
  }
  await saveRemoteSession(ctx, baseUrl, session, signal)
  return session
}

async function deleteRemoteSession(ctx, baseUrl, sessionId, signal) {
  assertSessionId(sessionId)
  const auth = await requireAuth(ctx, baseUrl)
  await fetchJson(baseUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
    headers: bearerHeaders(auth.token),
    signal,
  })
}

async function readRemoteMetrics(ctx, baseUrl, sessionId, signal) {
  assertSessionId(sessionId)
  const auth = await requireAuth(ctx, baseUrl)
  return fetchJson(baseUrl, `/api/v1/metrics/sessions/${encodeURIComponent(sessionId)}`, {
    headers: bearerHeaders(auth.token),
    signal,
  })
}

/** Make one strictly bounded browser-to-Host call. This route is carried by DSH Connection. */
async function handlePluginRequest(ctx, state, request, invalidateSkills) {
  try {
    let baseUrl = state.baseUrl
    try {
      baseUrl = await resolveStoredBaseUrl(ctx, baseUrl)
      state.baseUrl = baseUrl
    } catch {
      ctx.logger.warn(
        'dsh-chat-server: could not read the stored server address; using the plugin configuration'
      )
    }
    if (request.method !== 'POST') {
      return jsonResponse(405, failure('method-not-allowed', 'POST is required.'))
    }
    const length = Number(request.headers.get('content-length'))
    if (Number.isFinite(length) && length > MAX_PLUGIN_REQUEST_BYTES) {
      return jsonResponse(413, failure('request-too-large', 'The plugin request is too large.'))
    }
    if (
      request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !==
      'application/json'
    ) {
      return jsonResponse(415, failure('content-type', 'Content-Type must be application/json.'))
    }
    const text = await request.text()
    if (new TextEncoder().encode(text).byteLength > MAX_PLUGIN_REQUEST_BYTES) {
      return jsonResponse(413, failure('request-too-large', 'The plugin request is too large.'))
    }
    let input
    try {
      input = JSON.parse(text)
    } catch {
      return jsonResponse(400, failure('invalid-json', 'The request body is not valid JSON.'))
    }
    if (!isRecord(input) || typeof input.action !== 'string') {
      return jsonResponse(400, failure('invalid-request', 'A plugin action is required.'))
    }

    let value
    switch (input.action) {
      case 'get-settings': {
        const settings = await resolveStoredSettings(ctx, state.baseUrl)
        state.baseUrl = settings.baseUrl
        value = settings
        break
      }
      case 'save-settings': {
        const previous = await resolveStoredSettings(ctx, state.baseUrl)
        const settings = await saveStoredSettings(ctx, input, previous)
        state.baseUrl = settings.baseUrl
        if (settings.baseUrl !== previous.baseUrl) {
          await ctx.credentials.deleteRecord(TOKEN_RECORD_KEY).catch(() => {})
          invalidateSkills()
        }
        value = { ...settings, paired: settings.baseUrl === previous.baseUrl }
        break
      }
      case 'status':
        value = await connectionStatus(ctx, baseUrl)
        break
      case 'browser-token': {
        const auth = await readAuth(ctx, baseUrl)
        if (!auth) {
          throw new PluginFailure('not-paired', 'Pair with the Chat Server first.', 409)
        }
        const data = await fetchJson(baseUrl, '/api/v1/auth/browser-session', {
          method: 'POST',
          headers: bearerHeaders(auth.token),
          signal: request.signal,
        })
        if (!isRecord(data) || typeof data.token !== 'string') {
          throw new PluginFailure('invalid-server-response', 'No browser token returned.', 502)
        }
        value = { token: data.token, expiresAt: data.expiresAt }
        break
      }
      case 'pair':
        value = await pairWithServer(ctx, baseUrl, input.pairCode, request.signal)
        invalidateSkills()
        break
      case 'disconnect': {
        let token
        try {
          token = await readStoredTokenForRevoke(ctx, baseUrl)
        } catch {
          ctx.logger.warn('dsh-chat-server: could not read the credential for remote revocation')
        }
        await ctx.credentials.deleteRecord(TOKEN_RECORD_KEY)
        invalidateSkills()
        if (token !== undefined) {
          try {
            const response = await fetch(endpointUrl(baseUrl, '/api/v1/dsh/revoke'), {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout(5_000),
              headers: { ...bearerHeaders(token), accept: 'application/json' },
            })
            if (!response.ok) {
              ctx.logger.warn(
                `dsh-chat-server: remote token revocation returned HTTP ${response.status}`
              )
            }
          } catch {
            ctx.logger.warn(
              'dsh-chat-server: remote token revocation failed; local credentials are already cleared'
            )
          }
        }
        value = { connected: false }
        break
      }
      case 'sessions': {
        let skillsError
        let skills = []
        try {
          skills = await fetchSkills(ctx, baseUrl, request.signal)
        } catch (error) {
          skillsError =
            error instanceof PluginFailure ? error.publicMessage : 'Skill discovery failed.'
        }
        value = {
          sessions: await listServerSessions(ctx, baseUrl, request.signal),
          skills,
          ...(skillsError ? { skillsError } : {}),
        }
        break
      }
      case 'workspaces':
        value = ctx.workspaceRegistry.list().map((workspace) => ({
          id: String(workspace.id),
          title: workspace.title,
          path: workspace.path,
        }))
        break
      case 'import':
        value = await importServerSession(
          ctx,
          baseUrl,
          input.sessionId,
          input.workspaceId,
          request.signal,
          { agentPreset: input.agentPreset }
        )
        break
      case 'presets':
        value = await listAgentPresets(ctx)
        break
      case 'session':
        value = { session: await readRemoteSession(ctx, baseUrl, input.sessionId, request.signal) }
        break
      case 'create-session':
        value = { session: await createRemoteSession(ctx, baseUrl, request.signal) }
        break
      case 'save-session':
        value = await saveRemoteSession(ctx, baseUrl, input.session, request.signal)
        break
      case 'delete-session':
        await deleteRemoteSession(ctx, baseUrl, input.sessionId, request.signal)
        value = { ok: true }
        break
      case 'metrics':
        value = await readRemoteMetrics(ctx, baseUrl, input.sessionId, request.signal)
        break
      default:
        return jsonResponse(400, failure('unknown-action', 'This plugin action is not supported.'))
    }
    return jsonResponse(200, { ok: true, value })
  } catch (error) {
    const status = error instanceof PluginFailure ? error.status : 500
    const code = error instanceof PluginFailure ? error.code : 'plugin-operation-failed'
    const message =
      error instanceof PluginFailure ? error.publicMessage : 'The Chat Server operation failed.'
    const detail = error instanceof PluginFailure ? error.detail : undefined
    const reason =
      error instanceof PluginFailure
        ? ''
        : `: ${error instanceof Error ? error.message : String(error)}`
    ctx.logger.warn(`dsh-chat-server: ${code}${detail ? ` (${detail})` : ''}${reason}`)
    return jsonResponse(status, failure(code, message, detail))
  }
}

async function resolveStoredSettings(ctx, fallbackBaseUrl) {
  const record = await ctx.credentials.readRecord(BASE_URL_RECORD_KEY)
  const payload = record?.kind === 'grant' && isRecord(record.payload) ? record.payload : {}
  const allowPrivateNetwork = payload.allowPrivateNetwork === true
  let baseUrl = fallbackBaseUrl
  if (typeof payload.baseUrl === 'string') {
    try {
      baseUrl = normalizeBaseUrl(payload.baseUrl, { allowPrivateNetwork })
    } catch {
      ctx.logger.warn('dsh-chat-server: the stored server address is no longer valid')
    }
  }
  return {
    baseUrl,
    showRightSidebar: payload.showRightSidebar !== false,
    allowPrivateNetwork,
  }
}

async function resolveStoredBaseUrl(ctx, fallback) {
  return (await resolveStoredSettings(ctx, fallback)).baseUrl
}

async function saveStoredSettings(ctx, input, current) {
  const allowPrivateNetwork =
    typeof input.allowPrivateNetwork === 'boolean'
      ? input.allowPrivateNetwork
      : current.allowPrivateNetwork
  const candidate = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : current.baseUrl
  let baseUrl
  try {
    baseUrl = normalizeBaseUrl(candidate, { allowPrivateNetwork })
  } catch (error) {
    // 关闭内网开关时地址未变：提示先改地址，而不是让用户去打开刚关掉的开关。
    if (typeof input.baseUrl !== 'string') {
      throw baseUrlFailure(
        'base-url-http-local-stored',
        'Change the server address to HTTPS or loopback before disabling private-network access.'
      )
    }
    throw error
  }
  const showRightSidebar =
    typeof input.showRightSidebar === 'boolean' ? input.showRightSidebar : current.showRightSidebar
  await ctx.credentials.modifyRecord(BASE_URL_RECORD_KEY, async () => ({
    kind: 'grant',
    payload: { baseUrl, showRightSidebar, allowPrivateNetwork },
  }))
  return { baseUrl, showRightSidebar, allowPrivateNetwork }
}

async function connectionStatus(ctx, baseUrl) {
  const auth = await readAuth(ctx, baseUrl)
  return {
    connected: auth !== undefined,
    expiresAt: auth?.expiresAt ?? null,
    baseUrl,
  }
}

async function pairWithServer(ctx, baseUrl, pairCode, signal) {
  if (typeof pairCode !== 'string' || pairCode.trim().length === 0 || pairCode.length > 512) {
    throw new PluginFailure('invalid-pair-code', 'Enter a valid pairing code.', 400)
  }
  const data = await fetchJson(baseUrl, '/api/v1/dsh/pair', {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ pairCode: pairCode.trim() }),
  })
  if (!isRecord(data) || typeof data.token !== 'string' || data.token.length === 0) {
    throw new PluginFailure(
      'invalid-pair-response',
      'The Chat Server returned an invalid pairing response.',
      502
    )
  }
  const expiresAt = normalizeExpiry(data.expiresAt)
  if (expiresAt === null || expiresAt <= Date.now()) {
    throw new PluginFailure(
      'invalid-pair-response',
      'The Chat Server returned an invalid or expired access token.',
      502
    )
  }
  await ctx.credentials.modifyRecord(TOKEN_RECORD_KEY, async () => ({
    kind: 'grant',
    payload: { baseUrl, token: data.token, expiresAt },
  }))
  return { connected: true, expiresAt }
}

async function readAuth(ctx, baseUrl) {
  const record = await ctx.credentials.readRecord(TOKEN_RECORD_KEY)
  if (record?.kind !== 'grant' || !isRecord(record.payload)) {
    return undefined
  }
  if (record.payload.baseUrl !== baseUrl || typeof record.payload.token !== 'string') {
    return undefined
  }
  const expiresAt = normalizeExpiry(record.payload.expiresAt)
  if (expiresAt === null || expiresAt <= Date.now()) {
    return undefined
  }
  return { token: record.payload.token, expiresAt }
}

async function readStoredTokenForRevoke(ctx, baseUrl) {
  const record = await ctx.credentials.readRecord(TOKEN_RECORD_KEY)
  if (record?.kind !== 'grant' || !isRecord(record.payload) || record.payload.baseUrl !== baseUrl) {
    return undefined
  }
  return typeof record.payload.token === 'string' ? record.payload.token : undefined
}

async function listServerSessions(ctx, baseUrl, signal) {
  const auth = await requireAuth(ctx, baseUrl)
  const data = await fetchJson(baseUrl, '/api/v1/sessions', {
    headers: bearerHeaders(auth.token),
    signal,
  })
  if (!Array.isArray(data)) {
    throw new PluginFailure(
      'invalid-session-list',
      'The Chat Server returned an invalid session list.',
      502
    )
  }
  return data.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string') {
      throw new PluginFailure(
        'invalid-session-list',
        'A Chat Server session summary is missing its id.',
        502
      )
    }
    return {
      id: item.id,
      title: typeof item.title === 'string' && item.title.length > 0 ? item.title : 'Untitled chat',
      createdAt: normalizeTimestamp(item.createdAt),
      updatedAt: normalizeTimestamp(item.updatedAt),
    }
  })
}

/**
 * Validate a requested DSH Agent preset for an imported session.
 *
 * The preset decides the session's tools and prompt and is frozen into the
 * session header, so an unknown id is refused here instead of surfacing when
 * the user first opens the conversation.
 */
async function resolveAgentPreset(ctx, requested) {
  if (typeof requested !== 'string' || requested.trim() === '') {
    return undefined
  }
  const id = requested.trim()
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    throw new PluginFailure(
      'agent-preset-unavailable',
      'This DSH runtime provides no Agent preset registry.',
      409
    )
  }
  try {
    await presets.resolve(id)
  } catch {
    throw new PluginFailure(
      'agent-preset-not-found',
      `The DSH Agent preset "${id}" is no longer available.`,
      409
    )
  }
  return id
}

/** Agent presets an imported session may run, plus the Host default. */
async function listAgentPresets(ctx) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    return { presets: [], defaultId: null }
  }
  const list = await presets.list()
  return {
    presets: list
      .filter((preset) => typeof preset.broken !== 'string')
      .map((preset) => ({
        id: preset.id,
        name: typeof preset.name === 'string' && preset.name !== '' ? preset.name : preset.id,
        description: typeof preset.description === 'string' ? preset.description : '',
      })),
    defaultId: typeof presets.defaultId === 'string' ? presets.defaultId : null,
  }
}

async function importServerSession(ctx, baseUrl, remoteSessionId, workspaceId, signal, options = {}) {
  if (typeof remoteSessionId !== 'string' || remoteSessionId.length === 0) {
    throw new PluginFailure('invalid-session-id', 'Choose a Chat Server session to import.', 400)
  }
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) {
    throw new PluginFailure('invalid-workspace-id', 'Choose a DSH Workspace.', 400)
  }
  const agentPreset = await resolveAgentPreset(ctx, options.agentPreset)
  const workspace = ctx.workspaceRegistry.get(workspaceId)
  if (workspace === undefined) {
    throw new PluginFailure(
      'workspace-not-found',
      'The selected DSH Workspace no longer exists.',
      404
    )
  }
  if ((await workspace.status()) !== 'ok') {
    throw new PluginFailure(
      'workspace-missing-directory',
      'The selected DSH Workspace directory is unavailable.',
      409
    )
  }
  const auth = await requireAuth(ctx, baseUrl)
  const remote = await fetchJson(
    baseUrl,
    `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}`,
    {
      headers: bearerHeaders(auth.token),
      signal,
    }
  )
  const conversation = validateServerConversation(remote, remoteSessionId)
  const branch = selectVisibleBranch(conversation)
  if (branch.length === 0 || branch[0].role !== 'user') {
    throw new PluginFailure(
      'invalid-session-content',
      'The selected conversation has no visible user turn to import.',
      422
    )
  }

  const log = new ImportLog()
  const firstUserTime = normalizeTimestamp(branch[0].createdAt)
  if (firstUserTime === null) {
    throw new PluginFailure(
      'invalid-session-content',
      'The first message has an invalid timestamp.',
      422
    )
  }
  const createdAt = firstUserTime
  const title = safeTitle(conversation.title)
  if (title !== '') {
    log.at(createdAt)
    log.add('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  }

  let turn = 0
  let step = 0
  let turnState = null
  let firstUser = true
  const closeTurn = (state, reason) => {
    if (state === null) {
      return
    }
    if (state.stepOpen) {
      log.add('step/end', { turn: state.turn, step: state.step })
    }
    log.add('turn/end', { turn: state.turn, reason })
  }
  const beginTurn = async (user) => {
    turn += 1
    step = 1
    log.at(normalizeTimestamp(user.createdAt) ?? createdAt)
    log.add('turn/start', { turn })
    log.add('step/start', { turn, step })
    if (firstUser) {
      firstUser = false
      const systemHead = {
        id: MessageId(randomUUID()),
        role: 'system',
        content: [],
        source: { kind: 'system-prompt' },
      }
      log.add('system/message', { turn, step, message: systemHead }, { surfaceOp: 'append' })
    }
    const content = await makeUserContent(ctx, baseUrl, auth.token, user, signal)
    const message = { id: MessageId(randomUUID()), role: 'user', content, source: { kind: 'user' } }
    log.add('user/message', message, { surfaceOp: 'append' })
    return { turn, step, stepOpen: true, status: 'pending' }
  }

  for (const message of branch) {
    signal?.throwIfAborted()
    if (message.role === 'user') {
      if (turnState !== null) {
        closeTurn(turnState, turnState.reason ?? reasonForStatus(turnState.status))
      }
      turnState = await beginTurn(message)
      continue
    }
    if (turnState === null) {
      continue
    }
    const outcome = appendAssistantMessage(log, turnState, message)
    turnState.status = outcome.status
    if (outcome.reason !== undefined) {
      turnState.reason = outcome.reason
    }
  }
  if (turnState === null) {
    throw new PluginFailure(
      'invalid-session-content',
      'The selected conversation has no user turn.',
      422
    )
  }

  const finalReason = turnState.reason ?? reasonForStatus(turnState.status)
  log.at(conversation.updatedAt ?? log.time)
  closeTurn(turnState, finalReason)

  if ((await workspace.status()) !== 'ok') {
    throw new PluginFailure(
      'workspace-missing-directory',
      'The selected DSH Workspace directory is no longer available.',
      409
    )
  }
  const id = SessionId(randomUUID())
  const header = {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt,
    cwd: workspace.path,
    isSeeded: false,
    // The creation-time preset is a frozen header fact; DSH resumes the
    // imported conversation under it instead of the deployment default.
    ...(agentPreset === undefined ? {} : { agentPreset }),
  }
  try {
    Session.create(id, log.events, header)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`dsh-chat-server: imported session failed DSH validation: ${reason}`)
    throw new PluginFailure(
      'invalid-session-content',
      `The Chat Server session cannot be represented as a valid DSH Session: ${reason}`,
      422
    )
  }

  signal?.throwIfAborted()
  const handle = await ctx.sessionPersistence.create(header, { signal })
  try {
    await handle.append(log.events, { signal })
    await handle.flush({ signal })
  } finally {
    await handle.close()
  }
  try {
    ctx.get('sessionProjectionCache')?.coldSnapshot(header, SessionLogOffset(0), log.events)
  } catch {
    ctx.logger.warn('dsh-chat-server: session projection checkpoint failed')
  }
  try {
    await workspace.attachSession(id)
  } catch {
    throw new PluginFailure(
      'session-stored-unattached',
      `Session ${id} was stored but could not be attached to the selected Workspace.`,
      500
    )
  }
  return {
    id: String(id),
    title: title || conversation.title || 'Chat Server session',
    workspace: workspace.title,
  }
}

class ImportLog {
  constructor() {
    this.events = []
    this.time = 0
  }
  at(time) {
    if (Number.isFinite(time)) {
      this.time = Math.max(this.time, time)
    }
  }
  add(type, data, extra = {}) {
    const event = { type, seq: SessionSeq(this.events.length), time: this.time, data, ...extra }
    this.events.push(event)
    return event.seq
  }
}

async function makeUserContent(ctx, baseUrl, token, message, signal) {
  const content = []
  if (message.content.length > 0) {
    content.push({ type: 'text', text: message.content })
  }
  for (const file of message.files ?? []) {
    const attachment = await importAttachment(ctx, baseUrl, token, file, signal)
    content.push(attachment)
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '' })
  }
  return content
}

async function importAttachment(ctx, baseUrl, token, file, signal) {
  const displayName = safeFileName(file.name)
  const attachments = ctx.get('attachments')
  if (attachments === undefined) {
    return syntheticFileBlock(file, displayName)
  }
  const attachmentId = typeof file.id === 'string' ? file.id : ''
  if (attachmentId.length > 0) {
    const response = await fetch(
      endpointUrl(baseUrl, `/api/v1/attachments/${encodeURIComponent(attachmentId)}`),
      {
        redirect: 'error',
        headers: bearerHeaders(token),
        signal,
      }
    )
    if (response.status === 404) {
      return syntheticFileBlock(file, displayName)
    }
    if (!response.ok) {
      throw serverHttpFailure(response.status)
    }
    try {
      const data = await readBoundedBody(response, MAX_ATTACHMENT_BYTES, signal)
      if (file.isImage && isSupportedImageType(file.mimeType)) {
        try {
          const ref = await attachments.saveImage({
            data,
            mediaType: file.mimeType,
            name: displayName,
          })
          return { type: 'image', attachment: ref }
        } catch {
          ctx.logger.warn(
            'dsh-chat-server: an imported image could not be stored; using a file card'
          )
          return syntheticFileBlock(file, displayName)
        }
      }
      try {
        const ref = await attachments.saveFile({ data, name: displayName })
        return { type: 'file', attachment: ref }
      } catch {
        ctx.logger.warn('dsh-chat-server: an imported file could not be stored; using a file card')
        return syntheticFileBlock(file, displayName)
      }
    } catch (error) {
      if (error instanceof AttachmentTooLarge) {
        return syntheticFileBlock(file, displayName)
      }
      throw error
    }
  }
  return syntheticFileBlock(file, displayName)
}

function syntheticFileBlock(file, displayName) {
  const seed = `${file.id}\u0000${displayName}\u0000${file.size}`
  const digest = createHash('sha256').update(`chat-server-import:${seed}`).digest('hex')
  return {
    type: 'file',
    attachment: {
      attachmentId: brandString(`sha256:${digest}`),
      name: displayName,
      bytes: file.size,
    },
  }
}

function appendAssistantMessage(log, state, message) {
  const status = message.status
  if (typeof status !== 'string') {
    throw new PluginFailure('invalid-session-content', 'An assistant message has no status.', 422)
  }
  const parse = parseAssistantBlocks(message.blocks)
  let hasVisibleContent = false
  const segments = parse.segments.length > 0 ? parse.segments : [{ content: [], calls: [] }]
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (state.hasAssistant) {
      if (state.stepOpen) {
        log.add('step/end', { turn: state.turn, step: state.step })
      }
      state.step += 1
      log.add('step/start', { turn: state.turn, step: state.step })
    }
    state.hasAssistant = true
    state.stepOpen = true
    log.at(normalizeTimestamp(message.createdAt) ?? log.time)
    let content = segment.content
    if (content.length === 0 && segment.calls.length === 0 && status !== 'done') {
      content = [{ type: 'text', text: `The original response ended with status ${status}.` }]
    }
    if (content.length > 0 || segment.calls.length > 0) {
      hasVisibleContent = true
    }
    const assistant = {
      id: MessageId(randomUUID()),
      role: 'assistant',
      content,
      source: {
        kind: 'model',
        provider: 'chat-server-import',
        model: typeof message.model === 'string' && message.model ? message.model : 'chat-server',
      },
    }
    const usage = normalizeUsage(message.usage)
    const interrupted = status === 'stopped' || status === 'pending' || status === 'streaming'
    log.add(
      'assistant/message',
      {
        turn: state.turn,
        step: state.step,
        message: assistant,
        stream: [],
        ...(usage !== undefined && index === segments.length - 1 ? { usage } : {}),
        ...(interrupted && index === segments.length - 1 ? { interrupted: true } : {}),
      },
      { surfaceOp: 'append' }
    )

    const callSeqs = []
    for (const call of segment.calls) {
      const callSeq = log.add('tool/call', {
        turn: state.turn,
        step: state.step,
        callId: call.id,
        name: call.name,
        arguments: call.arguments,
      })
      callSeqs.push(callSeq)
    }
    for (let callIndex = 0; callIndex < segment.calls.length; callIndex += 1) {
      const call = segment.calls[callIndex]
      const missingResult = call.result === undefined
      const result = call.result ?? [
        { type: 'text', text: 'The Chat Server export did not include this tool result.' },
      ]
      const isError = call.isError === true || missingResult
      const resultMessage = {
        id: MessageId(randomUUID()),
        role: 'tool',
        content: result,
        isError,
        source: { kind: 'tool', callId: call.id },
        toolCallId: call.id,
      }
      log.add(
        'tool/result',
        {
          turn: state.turn,
          step: state.step,
          message: resultMessage,
          ...(isError
            ? { error: { name: 'ChatServerToolError', code: 'IMPORTED_TOOL_ERROR' } }
            : {}),
          ...(call.meta !== undefined ? { meta: call.meta } : {}),
        },
        { surfaceOp: 'append', sourceEventSeqs: [callSeqs[callIndex]] }
      )
    }
  }

  if (message.latestReminder) {
    const text =
      typeof message.latestReminder === 'string'
        ? message.latestReminder
        : safeJson(message.latestReminder)
    if (text) {
      if (state.stepOpen) {
        log.add('step/end', { turn: state.turn, step: state.step })
        state.stepOpen = false
      }
      state.step += 1
      log.add('step/start', { turn: state.turn, step: state.step })
      state.stepOpen = true
      log.add(
        'assistant/message',
        {
          turn: state.turn,
          step: state.step,
          message: {
            id: MessageId(randomUUID()),
            role: 'assistant',
            content: [{ type: 'text', text: `Reminder: ${text}` }],
            source: { kind: 'model', provider: 'chat-server-import', model: 'chat-server' },
          },
          stream: [],
        },
        { surfaceOp: 'append' }
      )
      hasVisibleContent = true
    }
  }

  if (message.stopDetails !== undefined && message.stopDetails !== null && status !== 'error') {
    const detail =
      typeof message.stopDetails === 'string' ? message.stopDetails : safeJson(message.stopDetails)
    if (detail) {
      if (state.stepOpen) {
        log.add('step/end', { turn: state.turn, step: state.step })
        state.stepOpen = false
      }
      state.step += 1
      log.add('step/start', { turn: state.turn, step: state.step })
      state.stepOpen = true
      log.add(
        'assistant/message',
        {
          turn: state.turn,
          step: state.step,
          message: {
            id: MessageId(randomUUID()),
            role: 'assistant',
            content: [{ type: 'text', text: `Original stop details: ${detail}` }],
            source: { kind: 'model', provider: 'chat-server-import', model: 'chat-server' },
          },
          stream: [],
        },
        { surfaceOp: 'append' }
      )
      hasVisibleContent = true
    }
  }

  if (status === 'error') {
    const detail =
      isRecord(message.error) && typeof message.error.message === 'string'
        ? message.error.message
        : typeof message.error === 'string'
          ? message.error
          : message.stopDetails !== undefined && message.stopDetails !== null
            ? safeJson(message.stopDetails)
            : 'The original Chat Server reply failed.'
    if (state.stepOpen) {
      log.add('step/end', { turn: state.turn, step: state.step })
      state.stepOpen = false
    }
    state.step += 1
    log.add('step/start', { turn: state.turn, step: state.step })
    state.stepOpen = true
    log.add(
      'assistant/message',
      {
        turn: state.turn,
        step: state.step,
        message: {
          id: MessageId(randomUUID()),
          role: 'assistant',
          content: [{ type: 'text', text: `Chat Server error: ${detail}` }],
          source: { kind: 'model', provider: 'chat-server-import', model: 'chat-server' },
        },
        stream: [],
      },
      { surfaceOp: 'append' }
    )
    state.reason = {
      kind: 'error',
      error: { code: 'UNKNOWN', message: `Imported Chat Server error: ${detail}` },
    }
    hasVisibleContent = true
  } else if (status === 'pending' || status === 'streaming' || status === 'stopped') {
    state.reason = { kind: 'interrupted' }
  } else if (status === 'done') {
    state.reason = reasonFromStopReason(message.stopReason)
  } else {
    const note = `The original Chat Server reply has an unsupported status: ${status}.`
    if (state.stepOpen) {
      log.add('step/end', { turn: state.turn, step: state.step })
      state.stepOpen = false
    }
    state.step += 1
    log.add('step/start', { turn: state.turn, step: state.step })
    state.stepOpen = true
    log.add(
      'assistant/message',
      {
        turn: state.turn,
        step: state.step,
        message: {
          id: MessageId(randomUUID()),
          role: 'assistant',
          content: [{ type: 'text', text: note }],
          source: { kind: 'model', provider: 'chat-server-import', model: 'chat-server' },
        },
        stream: [],
      },
      { surfaceOp: 'append' }
    )
    state.reason = { kind: 'interrupted' }
    hasVisibleContent = true
  }
  if (!hasVisibleContent && status === 'done') {
    if (state.stepOpen) {
      log.add('step/end', { turn: state.turn, step: state.step })
      state.stepOpen = false
    }
    state.step += 1
    log.add('step/start', { turn: state.turn, step: state.step })
    state.stepOpen = true
    log.add(
      'assistant/message',
      {
        turn: state.turn,
        step: state.step,
        message: {
          id: MessageId(randomUUID()),
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: 'The original Chat Server reply contained no importable content.',
            },
          ],
          source: { kind: 'model', provider: 'chat-server-import', model: 'chat-server' },
        },
        stream: [],
      },
      { surfaceOp: 'append' }
    )
  }
  return { status, reason: state.reason }
}

function parseAssistantBlocks(blocks) {
  if (!Array.isArray(blocks)) {
    throw new PluginFailure(
      'invalid-session-content',
      'An assistant message has no valid blocks array.',
      422
    )
  }
  const segments = []
  let current = { content: [], calls: [] }
  const tools = new Map()
  const push = () => {
    if (current.content.length > 0 || current.calls.length > 0) {
      segments.push(current)
    }
    current = { content: [], calls: [] }
  }
  const addText = (text) => {
    if (current.calls.length > 0) {
      push()
    }
    if (text) {
      current.content.push({ type: 'text', text })
    }
  }
  for (const block of blocks) {
    if (!isRecord(block) || typeof block.type !== 'string') {
      addText(`[Unsupported Chat Server block] ${safeJson(block)}`)
      continue
    }
    if (block.type === 'text') {
      const text = typeof block.text === 'string' ? block.text : ''
      const citations = renderCitations(block.citations)
      addText(`${text}${citations ? `\n\n${citations}` : ''}`)
      continue
    }
    if (block.type === 'thinking') {
      if (current.calls.length > 0) {
        push()
      }
      // Chat Server thinking blocks keep the text in `thinking`; older exports
      // used `text`, so accept both.
      const thinking = typeof block.thinking === 'string' ? block.thinking : block.text
      if (typeof thinking === 'string' && thinking.length > 0) {
        current.content.push({ type: 'reasoning', text: thinking })
      }
      continue
    }
    if (block.type === 'server_tool_use') {
      const call = makeServerToolCall(block)
      if (call === undefined) {
        addText(renderUnknownBlock(block))
      } else {
        tools.set(String(block.id), call)
        current.content.push(call.block)
        current.calls.push(call)
      }
      continue
    }
    if (block.type === 'web_search_tool_result' || block.type === 'web_fetch_tool_result') {
      const remoteId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      const call = tools.get(remoteId)
      if (call === undefined) {
        addText(renderUnknownBlock(block))
      } else {
        const converted = convertServerToolResult(block, call)
        call.result = converted.content
        call.meta = converted.meta
        call.isError = converted.isError
      }
      continue
    }
    addText(renderUnknownBlock(block))
  }
  push()
  return { segments }
}

function makeServerToolCall(block) {
  if (typeof block.id !== 'string' || block.id.length === 0) {
    return undefined
  }
  const sourceName = typeof block.name === 'string' ? block.name : ''
  const input = isRecord(block.input) ? block.input : {}
  let name
  let args
  if (sourceName === 'deepseek_web_search' || sourceName === 'web_search') {
    name = 'web_search'
    const queries = Array.isArray(input.queries)
      ? input.queries.filter((item) => typeof item === 'string' && item.trim().length > 0)
      : typeof input.query === 'string' && input.query.trim().length > 0
        ? [input.query]
        : []
    if (queries.length === 0) {
      return undefined
    }
    args = { queries }
  } else if (
    sourceName === 'deepseek_read_url' ||
    sourceName === 'web_fetch' ||
    sourceName === 'deepseek_web_fetch'
  ) {
    name = 'web_fetch'
    const url = safeUrl(input.url)
    if (!url) {
      return undefined
    }
    args = { url }
  } else {
    return undefined
  }
  const id = ToolCallId(randomUUID())
  const serialized = JSON.stringify(args)
  return {
    id,
    sourceName,
    name,
    arguments: serialized,
    result: undefined,
    isError: false,
    meta: undefined,
    // The assistant content block that carries this call; without it the
    // imported message would hold a hole and fail DSH session validation.
    block: { type: 'tool-call', id, name, arguments: serialized },
  }
}

function convertServerToolResult(block, call) {
  const items = Array.isArray(block.content) ? block.content : []
  const isError = block.is_error === true || block.isError === true
  if (call.name === 'web_search') {
    const sources = items
      .filter(
        (item) =>
          isRecord(item) && (item.type === 'web_search_result' || typeof item.url === 'string')
      )
      .map((item) => ({
        url: safeUrl(item.url),
        ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
        ...(typeof item.snippet === 'string' && item.snippet ? { snippet: item.snippet } : {}),
        ...(typeof item.published_at === 'string' && item.published_at
          ? { publishedAt: item.published_at }
          : {}),
      }))
      .filter((item) => item.url)
    const value = { sources, truncated: false }
    const text = isError ? visibleToolText(block) : formatSearchOutput(value)
    return { content: [{ type: 'text', text }], meta: searchMetaFromValue(value), isError }
  }
  const first = items.find((item) => isRecord(item)) ?? {}
  let callUrl = ''
  try {
    callUrl = JSON.parse(call.arguments).url ?? ''
  } catch {
    /* Keep result visible below. */
  }
  const url = safeUrl(first.url) || safeUrl(callUrl)
  if (!url) {
    return { content: [{ type: 'text', text: visibleToolText(block) }], isError }
  }
  const title = typeof first.title === 'string' ? first.title : ''
  const pageText = findPageText(block)
  const value = {
    url,
    statusCode: Number.isInteger(first.status_code) ? first.status_code : 200,
    truncated: false,
    body: { kind: 'text', content: pageText || title || visibleToolText(block) },
  }
  const text = isError ? visibleToolText(block) : formatFetchOutput(value, FETCH_MAX_OUTPUT_CHARS)
  return {
    content: [{ type: 'text', text }],
    meta: fetchMetaFromValue(value, FETCH_MAX_OUTPUT_CHARS),
    isError,
  }
}

function reasonFromStopReason(reason) {
  if (reason === 'max_tokens' || reason === 'max-tokens') {
    return { kind: 'max-tokens' }
  }
  if (
    reason === undefined ||
    reason === null ||
    ['end_turn', 'stop_sequence', 'tool_use', 'refusal'].includes(reason)
  ) {
    return { kind: 'completed' }
  }
  return {
    kind: 'error',
    error: {
      code: 'UNKNOWN',
      message: `Unrecognized Chat Server stop reason: ${safeLabel(reason)}`,
    },
  }
}

function normalizeUsage(usage) {
  if (!isRecord(usage)) {
    return undefined
  }
  const inputTokens = numeric(usage.input_tokens ?? usage.inputTokens)
  const outputTokens = numeric(usage.output_tokens ?? usage.outputTokens)
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined
  }
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    ...(numeric(usage.cache_read_input_tokens ?? usage.cacheReadTokens) !== undefined
      ? { cacheReadTokens: numeric(usage.cache_read_input_tokens ?? usage.cacheReadTokens) }
      : {}),
    ...(numeric(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens) !== undefined
      ? { cacheWriteTokens: numeric(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens) }
      : {}),
    ...(numeric(usage.reasoning_tokens ?? usage.reasoningTokens) !== undefined
      ? { reasoningTokens: numeric(usage.reasoning_tokens ?? usage.reasoningTokens) }
      : {}),
  }
}

function reasonForStatus(status) {
  if (status === 'error') {
    return {
      kind: 'error',
      error: { code: 'UNKNOWN', message: 'The imported Chat Server turn failed.' },
    }
  }
  if (status === 'pending' || status === 'streaming' || status === 'stopped') {
    return { kind: 'interrupted' }
  }
  return { kind: 'completed' }
}

function validateServerConversation(value, expectedId) {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    value.id !== expectedId ||
    !Array.isArray(value.messages)
  ) {
    throw new PluginFailure(
      'invalid-session-detail',
      'The Chat Server returned an invalid session detail.',
      502
    )
  }
  if (value.messages.length > MAX_SESSION_MESSAGES) {
    throw new PluginFailure(
      'session-too-large',
      'This conversation exceeds the DSH import message limit.',
      413
    )
  }
  const messages = []
  const ids = new Set()
  for (const item of value.messages) {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !['user', 'assistant'].includes(item.role)
    ) {
      throw new PluginFailure(
        'invalid-session-detail',
        'A Chat Server message is missing its id or has an unsupported role.',
        502
      )
    }
    if (ids.has(item.id)) {
      throw new PluginFailure(
        'invalid-session-detail',
        'The Chat Server conversation contains duplicate message ids.',
        502
      )
    }
    ids.add(item.id)
    if (normalizeTimestamp(item.createdAt) === null) {
      throw new PluginFailure(
        'invalid-session-detail',
        'A Chat Server message has an invalid createdAt value.',
        502
      )
    }
    if (item.role === 'user') {
      if (typeof item.content !== 'string' || !Array.isArray(item.files)) {
        throw new PluginFailure(
          'invalid-session-detail',
          'A Chat Server user message must contain string content and a files array.',
          502
        )
      }
      for (const file of item.files) {
        if (
          !isRecord(file) ||
          typeof file.id !== 'string' ||
          typeof file.serverId !== 'string' ||
          typeof file.name !== 'string' ||
          !Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          typeof file.isImage !== 'boolean' ||
          typeof file.mimeType !== 'string'
        ) {
          throw new PluginFailure(
            'invalid-session-detail',
            'A Chat Server attachment does not match the documented file schema.',
            502
          )
        }
      }
    }
    if (
      item.role === 'assistant' &&
      (!Array.isArray(item.blocks) || typeof item.status !== 'string')
    ) {
      throw new PluginFailure(
        'invalid-session-detail',
        'A Chat Server assistant message has an invalid blocks or status field.',
        502
      )
    }
    messages.push(item)
  }
  return {
    id: value.id,
    title: typeof value.title === 'string' ? value.title : '',
    createdAt: normalizeTimestamp(value.createdAt),
    updatedAt: normalizeTimestamp(value.updatedAt),
    rootMessageId: typeof value.rootMessageId === 'string' ? value.rootMessageId : undefined,
    messages,
  }
}

function selectVisibleBranch(conversation) {
  const byId = new Map(conversation.messages.map((message) => [message.id, message]))
  let current
  if (conversation.rootMessageId !== undefined) {
    current = byId.get(conversation.rootMessageId)
    if (current === undefined || (current.parentId !== undefined && current.parentId !== null)) {
      throw new PluginFailure(
        'invalid-session-tree',
        'The Chat Server root message is missing or is not a tree root.',
        422
      )
    }
  } else {
    const roots = conversation.messages.filter(
      (message) => message.parentId === undefined || message.parentId === null
    )
    if (roots.length !== 1) {
      throw new PluginFailure(
        'invalid-session-tree',
        'The Chat Server conversation has no unique root message.',
        422
      )
    }
    current = roots[0]
  }
  const path = []
  const seen = new Set()
  while (current !== undefined) {
    if (seen.has(current.id)) {
      throw new PluginFailure(
        'invalid-session-tree',
        'The Chat Server conversation contains a message cycle.',
        422
      )
    }
    seen.add(current.id)
    path.push(current)
    const selectedId = current.selectedChildId
    if (selectedId === undefined || selectedId === null) {
      break
    }
    if (typeof selectedId !== 'string') {
      throw new PluginFailure('invalid-session-tree', 'A selected child id is invalid.', 422)
    }
    const child = byId.get(selectedId)
    if (child === undefined || child.parentId !== current.id) {
      throw new PluginFailure('invalid-session-tree', 'A selected message branch is invalid.', 422)
    }
    current = child
  }
  return path
}

async function fetchSkills(ctx, baseUrl, signal) {
  const auth = await requireAuth(ctx, baseUrl)
  const value = await fetchJson(baseUrl, '/api/v1/dsh/skills', {
    headers: bearerHeaders(auth.token),
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!Array.isArray(value)) {
    throw new Error('invalid Skill list')
  }
  return value
}

async function fetchSkill(ctx, baseUrl, name, signal) {
  const auth = await requireAuth(ctx, baseUrl)
  return await fetchJson(baseUrl, `/api/v1/dsh/skills/${encodeURIComponent(name)}`, {
    headers: bearerHeaders(auth.token),
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
}

function normalizeSkillSummary(value) {
  if (
    !isRecord(value) ||
    typeof value.name !== 'string' ||
    typeof value.description !== 'string' ||
    !isRecord(value.invocation) ||
    typeof value.invocation.modelInvocable !== 'boolean' ||
    typeof value.invocation.userInvocable !== 'boolean' ||
    typeof value.source !== 'string' ||
    typeof value.provider !== 'string'
  ) {
    throw new Error('invalid DSH SkillSummary')
  }
  return {
    name: value.name,
    description: value.description,
    ...(typeof value.whenToUse === 'string' ? { whenToUse: value.whenToUse } : {}),
    invocation: {
      modelInvocable: value.invocation.modelInvocable,
      userInvocable: value.invocation.userInvocable,
    },
    source: value.source,
    provider: value.provider,
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
    ...(isRecord(value.resourceBase) ? { resourceBase: value.resourceBase } : {}),
  }
}

function normalizeSkillDefinition(value) {
  if (!isRecord(value) || typeof value.content !== 'string') {
    throw new Error('invalid Skill definition')
  }
  return {
    ...normalizeSkillSummary(value),
    content: value.content,
    ...(isRecord(value.metadata) ? { metadata: value.metadata } : {}),
  }
}

async function requireAuth(ctx, baseUrl) {
  const auth = await readAuth(ctx, baseUrl)
  if (auth === undefined) {
    throw new PluginFailure('not-paired', 'Pair this DSH plugin with the Chat Server first.', 401)
  }
  return auth
}

async function fetchJson(baseUrl, path, options = {}) {
  let response
  try {
    response = await fetch(endpointUrl(baseUrl, path), {
      ...options,
      redirect: 'error',
      headers: { accept: 'application/json', ...options.headers },
    })
  } catch (error) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? error
    }
    throw new PluginFailure('server-unreachable', 'The Chat Server could not be reached.', 502)
  }
  if (!response.ok) {
    throw serverHttpFailure(response.status)
  }
  try {
    return await response.json()
  } catch {
    throw new PluginFailure(
      'invalid-server-response',
      'The Chat Server returned invalid JSON.',
      502
    )
  }
}

function bearerHeaders(token) {
  return { authorization: `Bearer ${token}` }
}

function endpointUrl(baseUrl, path) {
  return new URL(path.replace(/^\/+/, ''), `${baseUrl.replace(/\/+$/, '')}/`)
}

function normalizeBaseUrl(input, options = {}) {
  const allowPrivateNetwork = options.allowPrivateNetwork === true
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw baseUrlFailure('base-url-required', 'Enter the Chat Server address.')
  }
  let url
  try {
    url = new URL(input.trim())
  } catch {
    throw baseUrlFailure(
      'base-url-invalid',
      'Enter a valid Chat Server address, for example http://127.0.0.1:3000.'
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw baseUrlFailure(
      'base-url-scheme',
      'The Chat Server address must start with http:// or https://.'
    )
  }
  if (url.username || url.password || url.search || url.hash) {
    throw baseUrlFailure(
      'base-url-components',
      'The Chat Server address must not contain credentials, a query, or a fragment.'
    )
  }
  if (url.protocol === 'http:') {
    const scope = addressScope(url.hostname)
    if (scope !== 'loopback' && !(allowPrivateNetwork && scope === 'local')) {
      throw scope === 'local'
        ? baseUrlFailure(
            'base-url-http-local',
            'Plain HTTP on a local network address requires private-network access.'
          )
        : baseUrlFailure(
            'base-url-http-public',
            'Use HTTPS for a Chat Server address that is not on the local network.'
          )
    }
  }
  return url.toString().replace(/\/+$/, '')
}

/**
 * The plugin configuration is written by the DSH operator, so a local-network
 * address there is intentional. A bad value must not break activation: stored
 * settings win over the configuration anyway.
 */
function configuredBaseUrl(ctx, configured) {
  try {
    return normalizeBaseUrl(configured, { allowPrivateNetwork: true })
  } catch {
    ctx.logger.warn('dsh-chat-server: the configured baseUrl is invalid; using the default address')
    return DEFAULT_BASE_URL
  }
}

function baseUrlFailure(detail, message) {
  return new PluginFailure('invalid-base-url', message, 400, detail)
}

/** loopback is always reachable without TLS; a local network address needs an opt-in. */
function addressScope(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return 'loopback'
  }
  if (host === '::1' || /^127\./.test(host)) {
    return 'loopback'
  }
  return isPrivateHostname(host) ? 'local' : 'public'
}

function isPrivateHostname(host) {
  if (host.endsWith('.local')) {
    return true
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const [a, b] = host.split('.').map((part) => Number(part))
    return (
      a === 0 ||
      a === 10 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (host.includes(':')) {
    return (
      host === '::' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('ff')
    )
  }
  // A single-label name such as "chatbox" only resolves inside the local network.
  return !host.includes('.')
}

function normalizeExpiry(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string') {
    if (/^\d+$/u.test(value)) {
      const numericValue = Number(value)
      return Number.isSafeInteger(numericValue)
        ? numericValue < 1e12
          ? numericValue * 1000
          : numericValue
        : null
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

function safeTitle(value) {
  const title = typeof value === 'string' ? normalizeSessionTitle(value, 80) : ''
  return title || ''
}

function safeFileName(value) {
  const leaf = stripControlCharacters(
    String(value ?? 'file')
      .split(/[\\/]/u)
      .pop()
  ).trim()
  return leaf || 'file'
}

function stripControlCharacters(value) {
  let result = ''
  for (const character of String(value)) {
    const code = character.codePointAt(0)
    if (code >= 0x20 && code !== 0x7f) {
      result += character
    }
  }
  return result
}

function isSupportedImageType(value) {
  return ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(value)
}

function renderCitations(citations) {
  if (!Array.isArray(citations)) {
    return ''
  }
  const lines = citations
    .map((citation) => {
      if (!isRecord(citation)) {
        return ''
      }
      const url = safeUrl(citation.url)
      if (!url) {
        return ''
      }
      const title = typeof citation.title === 'string' && citation.title ? citation.title : url
      return `- [${title}](${url})`
    })
    .filter(Boolean)
  return lines.length > 0 ? `Sources:\n${lines.join('\n')}` : ''
}

function renderUnknownBlock(block) {
  const type = safeLabel(block.type ?? 'unknown')
  const name = typeof block.name === 'string' ? ` (${safeLabel(block.name)})` : ''
  const result = block.result ?? block.content ?? block.output ?? block.input ?? block
  return `[Chat Server block: ${type}${name}]\n${safeJson(result)}`
}

function visibleToolText(block) {
  return safeJson(block.content ?? block.result ?? block)
}

function findPageText(block) {
  const content = Array.isArray(block.content) ? block.content : []
  const pieces = []
  for (const item of content) {
    if (!isRecord(item)) {
      continue
    }
    if (typeof item.text === 'string') {
      pieces.push(item.text)
    } else if (typeof item.content === 'string') {
      pieces.push(item.content)
    } else if (typeof item.snippet === 'string') {
      pieces.push(item.snippet)
    }
  }
  return pieces.join('\n\n').slice(0, FETCH_MAX_OUTPUT_CHARS)
}

function safeUrl(value) {
  if (typeof value !== 'string') {
    return ''
  }
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}

function safeLabel(value) {
  return stripControlCharacters(String(value ?? 'unknown')).slice(0, 120)
}

function safeJson(value) {
  try {
    const encoded = JSON.stringify(value, null, 2)
    return (encoded === undefined ? String(value) : encoded).slice(0, 8_000)
  } catch {
    return '[unreadable value]'
  }
}

function numeric(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function serverHttpFailure(status) {
  if (status === 401 || status === 403) {
    return new PluginFailure(
      'auth-required',
      'The Chat Server pairing is not authorized. Pair again.',
      401
    )
  }
  if (status === 404) {
    return new PluginFailure('not-found', 'The requested Chat Server resource was not found.', 404)
  }
  if (status === 429) {
    return new PluginFailure(
      'rate-limited',
      'The Chat Server is rate limited. Try again later.',
      429
    )
  }
  if (status >= 500) {
    return new PluginFailure('server-error', `The Chat Server returned HTTP ${status}.`, 502)
  }
  return new PluginFailure('request-rejected', `The Chat Server returned HTTP ${status}.`, status)
}

function failure(code, message, detail) {
  return {
    ok: false,
    error: { code, message, ...(detail === undefined ? {} : { detail }) },
  }
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

class AttachmentTooLarge extends Error {}

async function readBoundedBody(response, maxBytes, signal) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new AttachmentTooLarge('attachment exceeds import limit')
  }
  if (response.body === null) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new AttachmentTooLarge('attachment exceeds import limit')
    }
    return bytes
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new AttachmentTooLarge('attachment exceeds import limit')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

class PluginFailure extends Error {
  constructor(code, publicMessage, status = 400, detail) {
    super(publicMessage)
    this.name = 'PluginFailure'
    this.code = code
    this.publicMessage = publicMessage
    this.status = status
    if (detail !== undefined) {
      this.detail = detail
    }
  }
}
