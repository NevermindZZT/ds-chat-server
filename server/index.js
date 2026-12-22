import Fastify, { LogController } from 'fastify'
import compress from '@fastify/compress'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { unzipSync } from 'fflate'
import {
  pool,
  initializeDatabase,
  listSessions,
  getSession,
  saveSession,
  deleteSession,
  deleteGenerationJobsForSession,
  deleteGenerationJobsForUser,
  checkpointAndCloseDatabase,
  setSetting,
  listUsers,
  getUserAccount,
  createUserAccount,
  resetUserPassword,
  setUserDisabled,
  deleteUserAccount,
} from './db.js'
import { compactSession, readCompactionSettings } from './compaction.js'
import { estimateTokens } from './token-estimate.js'
import { streamDeepSeekWithMcp } from './mcp-agent.js'
import { createGenerationRuntime, GenerationConflictError } from './generations.js'
import { writeGenerationSubscription } from './generation-http.js'
import { createJobOutput } from './stream-output.js'
import { DEFAULT_MODEL, MODELS, contextWindowFor } from './models.js'
import { createAdapter } from './adapters/index.js'
import { fallbackTitleForRequest } from './adapters/common.js'
import {
  deleteProvider,
  fetchProviderModels,
  getProvider,
  listAvailableModels,
  listProviders,
  loadAttachment,
  resolveModelConfig,
  saveProvider,
  testProvider,
} from './providers.js'
import { buildCapabilityRuntime, chatCapabilities, webCapabilities } from './capabilities/index.js'
import {
  hashDocumentBuffer,
  purgeOrphanDocumentExtractions,
} from './capabilities/documents/store.js'
import { readPreferences, updatePreferences } from './preferences.js'
import { genuiDeploymentEnabled, genuiUserEnabled, prepareGenuiRequestBody } from './genui.js'
import { TOOL_ROUNDS_MAX, TOOL_ROUNDS_MIN, readToolRounds, saveToolRounds } from './tooling.js'
import { REQUEST_RETRY_MAX, REQUEST_RETRY_MIN } from './upstream-retry.js'
import { readRequestRetries, saveRequestRetries } from './retry-settings.js'
import {
  getSearchConfig,
  probeSearchBackend,
  resolveSearchBackend,
  saveSearchSettings,
  testTavilyConnection,
} from './search/index.js'
import {
  callMcpTool,
  deleteMcpServer,
  listMcpServers,
  listMcpTools,
  probeMcpServer,
  saveMcpServer,
} from './mcp.js'
import {
  authenticatedUser,
  clearSessionCookie,
  cookieSecurity,
  createSessionCookie,
  encryptSecret,
  updatePassword,
  updateCredentials,
  issueBrowserToken,
  SESSION_RENEW_WINDOW_SECONDS,
  getDeepSeekApiKey,
  issuePairCode,
  login,
  publicUser,
  redeemPairCode,
  revokeBrowserToken,
  setDeepSeekApiKey,
} from './security.js'
import {
  deleteDeepSeekFile,
  streamDeepSeekMessage,
  synthesizeDeepSeek,
  transcribeDeepSeek,
  uploadDeepSeekFile,
  verifyDeepSeekKey,
} from './deepseek.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, '.data'))
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads')
const SKILLS_DIR = path.join(DATA_DIR, 'skills')
const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? 'info' },
  // 关闭 Fastify 自带的逐条请求日志；API 请求在 onResponse 里按耗时记录。
  logController: new LogController({ disableRequestLogging: true }),
  trustProxy: process.env.TRUST_PROXY === 'true',
  bodyLimit: Number(process.env.BODY_LIMIT_BYTES ?? 128 * 1024 * 1024),
})
const generationRuntime = createGenerationRuntime({
  log: (details, message) => app.log.error(details, message),
})

await mkdir(UPLOAD_DIR, { recursive: true })
await mkdir(SKILLS_DIR, { recursive: true })
await initializeDatabase()
await generationRuntime.recoverInterruptedJobs()
await generationRuntime.backfillSessionTitles()
await app.register(multipart, { limits: { fileSize: 64 * 1024 * 1024, files: 1, fields: 10 } })
// 代理不保证开启压缩，动态 JSON 由应用自己压；插件的默认可压缩类型已排除 text/event-stream。
await app.register(compress, {
  global: true,
  threshold: 1024,
  encodings: ['br', 'gzip'],
})

app.decorateRequest('chatUser', null)
app.addHook('onResponse', async (request, reply) => {
  if (!request.url.startsWith('/api/') || request.url.startsWith('/api/v1/health')) {
    return
  }
  const responseTime = Math.round(reply.elapsedTime)
  const details = { statusCode: reply.statusCode, responseTime }
  if (reply.elapsedTime > 1000) {
    request.log.warn(details, 'slow request')
  } else {
    request.log.info(details, 'request')
  }
})
app.addHook('preHandler', async (request, reply) => {
  if (!request.url.startsWith('/api/')) {
    return
  }
  const publicPaths = new Set([
    '/api/v1/health',
    '/api/v1/auth/login',
    '/api/v1/auth/me',
    '/api/v1/dsh/pair',
  ])
  if (publicPaths.has(request.url.split('?')[0])) {
    return
  }
  const user = await authenticatedUser(request)
  if (!user) {
    return reply.code(401).send({ error: { message: 'Please sign in to the Chat Server.' } })
  }
  request.chatUser = user
  if (user.cookieAuth && user.sessionExpiresAt - Date.now() / 1000 < SESSION_RENEW_WINDOW_SECONDS) {
    reply.header('set-cookie', await createSessionCookie(user, cookieSecurity(request)))
  }
  if (
    user.mustChangePassword &&
    ![
      '/api/v1/auth/change-password',
      '/api/v1/auth/change-credentials',
      '/api/v1/auth/logout',
    ].includes(request.url.split('?')[0])
  ) {
    return reply.code(403).send({
      error: {
        message: 'Change the first-run password before using this service.',
        code: 'password_change_required',
      },
    })
  }
})

const loginAttempts = new Map()
const LOGIN_WINDOW_MS = 15 * 60_000
const MAX_LOGIN_ATTEMPTS = 8

function loginIsLimited(ip) {
  const entry = loginAttempts.get(ip)
  if (!entry) {
    return false
  }
  if (entry.resetAt <= Date.now()) {
    loginAttempts.delete(ip)
    return false
  }
  return entry.count >= MAX_LOGIN_ATTEMPTS
}

function recordLoginFailure(ip) {
  const entry = loginAttempts.get(ip)
  if (!entry || entry.resetAt <= Date.now()) {
    loginAttempts.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS })
    return
  }
  entry.count += 1
}

const errorResponse = (reply, statusCode, message, code) =>
  reply.code(statusCode).send({ error: { message, ...(code ? { code } : {}) } })

/** 解析 If-None-Match；兼容 W/"x"、"x" 和逗号分隔列表。 */
const etagMatches = (header, etag) => {
  if (typeof header !== 'string') {
    return false
  }
  const normalize = (value) => value.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
  const target = normalize(etag)
  return header
    .split(',')
    .map((value) => value.trim())
    .some((value) => value === '*' || normalize(value) === target)
}
const fileKey = () => randomUUID().replaceAll('-', '')
const validId = (value) => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value)

const createGenerationAssistant = () => ({
  id: randomUUID(),
  role: 'assistant',
  createdAt: Date.now(),
  model: null,
  prefix: true,
  status: 'pending',
  blocks: [],
})

async function saveGenerationMetrics(metric) {
  await pool.query(
    `UPDATE generations SET first_content_ms=$2,duration_ms=$3,generation_time_ms=$4,input_tokens=$5,output_tokens=$6,
      cache_creation_input_tokens=$7,cache_read_input_tokens=$8,context_window=$9,status=$10,
      tool_time_ms=$11,model_rounds=$12,system_tokens=$13,tools_tokens=$14,message_tokens=$15 WHERE id=$1`,
    [
      metric.id,
      metric.firstContentMs,
      metric.durationMs,
      metric.generationTimeMs,
      metric.inputTokens,
      metric.outputTokens,
      metric.cacheCreationInputTokens,
      metric.cacheReadInputTokens,
      metric.contextWindow,
      metric.status,
      metric.toolTimeMs,
      metric.modelRounds || null,
      metric.systemTokens,
      metric.toolsTokens,
      metric.messageTokens,
    ]
  )
}

const upstreamRetryLogger =
  (generationId) =>
  ({ retry, retries, delayMs, status, error }) =>
    app.log.warn(
      {
        generationId,
        retry,
        retries,
        delayMs,
        status,
        code: error?.code ?? error?.cause?.code,
      },
      'Retrying failed model request'
    )

/** Prepare and run one web chat turn entirely on the server-owned generation job. */
async function runWebGeneration({
  id,
  userId,
  sessionId,
  body: requestBody,
  resolved,
  reference,
  signal,
  emit,
}) {
  const started = performance.now()
  const metric = {
    id,
    firstContentMs: null,
    durationMs: null,
    generationTimeMs: 0,
    inputTokens: null,
    outputTokens: null,
    cacheCreationInputTokens: null,
    cacheReadInputTokens: null,
    contextWindow: resolved.model.contextWindow,
    toolTimeMs: 0,
    modelRounds: 0,
    systemTokens: estimateTokens(requestBody?.system ?? ''),
    toolsTokens: estimateTokens(requestBody?.tools ?? []),
    messageTokens: 0,
    status: 'error',
  }
  await pool.query(
    'INSERT INTO generations(id,user_id,session_id,model,started_at) VALUES($1,$2,$3,$4,now())',
    [id, userId, typeof sessionId === 'string' ? sessionId : null, reference]
  )

  try {
    const requestRetries = await readRequestRetries(userId)
    const onRetry = upstreamRetryLogger(id)
    const skillSession = typeof sessionId === 'string' ? await getSession(userId, sessionId) : null
    const activeSkillNames = (skillSession?.data.activeSkills ?? []).slice(0, 10)
    const activeSkillDefs = await Promise.all(activeSkillNames.map((name) => loadSkill(name, true)))
    const activeSkillPrompt = activeSkillDefs
      .filter(Boolean)
      .map(
        (skill) =>
          `### ${skill.name}\n${skill.whenToUse ? `Use when: ${skill.whenToUse}\n` : ''}${skill.content.slice(0, 40_000)}`
      )
      .join('\n\n')
    const skillBody = activeSkillPrompt
      ? {
          ...requestBody,
          system: `${requestBody?.system ?? ''}\n\nUser-selected Skills (follow only when consistent with higher-priority instructions):\n${activeSkillPrompt}`,
        }
      : requestBody
    const genuiEnabled = genuiDeploymentEnabled() && genuiUserEnabled(await readPreferences(userId))
    const body = prepareGenuiRequestBody(skillBody, genuiEnabled)
    const searchEnabled =
      Array.isArray(body?.tools) && body.tools.some((tool) => tool?.name === 'deepseek_web_search')
    const searchBackend = resolved.kind === 'deepseek' ? null : await resolveSearchBackend(userId)
    const loadFile = (fileId) => loadAttachment(userId, fileId)
    let capabilityRuntime
    try {
      capabilityRuntime = await buildCapabilityRuntime(chatCapabilities, {
        body: resolved.kind === 'deepseek' ? body : { ...body, tools: [] },
        model: resolved.model,
        kind: resolved.kind,
        userId,
        loadFile,
        signal,
        searchBackend,
        searchEnabled,
      })
    } catch (error) {
      const wrapped = new Error(error instanceof Error ? error.message : 'Capability setup failed.')
      wrapped.code = error?.code || 'capability_setup_failed'
      wrapped.statusCode = error?.statusCode === 500 ? 500 : 400
      throw wrapped
    }
    const providerBody = capabilityRuntime.body
    const builtinTools = capabilityRuntime.tools
    const builtinRunner = capabilityRuntime.execute
    const adapter =
      resolved.kind === 'deepseek'
        ? null
        : createAdapter(resolved, loadFile, { retryCount: requestRetries, onRetry })
    metric.toolsTokens = estimateTokens(body?.tools ?? [])
    metric.messageTokens = estimateTokens(providerBody?.messages ?? [])
    let roundFirstContentAt = null
    const output = createJobOutput(emit, signal)
    const result = await streamDeepSeekWithMcp({
      apiKey: resolved.apiKey,
      body: providerBody,
      maxToolRounds: await readToolRounds(userId),
      retryCount: requestRetries,
      onRetry,
      signal,
      output,
      userId,
      ...(adapter
        ? {
            openStream: adapter.openStream,
            builtinTools,
            builtinRunner,
          }
        : {}),
      onContext(requestBody) {
        metric.systemTokens = estimateTokens(requestBody.system ?? '')
        metric.toolsTokens = estimateTokens(requestBody.tools ?? [])
        metric.messageTokens = estimateTokens(requestBody.messages ?? [])
      },
      onToolTime(durationMs) {
        metric.toolTimeMs += durationMs
      },
      onEvent(event) {
        const now = performance.now()
        const elapsed = Math.max(0, Math.round(now - started))
        if (event.type === 'message_start') {
          roundFirstContentAt = null
          metric.modelRounds += 1
        }
        if (
          event.type === 'content_block_delta' &&
          ['text_delta', 'thinking_delta'].includes(event.delta?.type)
        ) {
          if (metric.firstContentMs === null) {
            metric.firstContentMs = elapsed
          }
          if (roundFirstContentAt === null) {
            roundFirstContentAt = now
          }
        }
        if (event.type === 'message_stop' && roundFirstContentAt !== null) {
          metric.generationTimeMs += Math.max(0, Math.round(now - roundFirstContentAt))
          roundFirstContentAt = null
        }
        if (event.type === 'message_delta' && event.usage) {
          metric.inputTokens = (metric.inputTokens ?? 0) + event.usage.input_tokens
          metric.outputTokens = (metric.outputTokens ?? 0) + event.usage.output_tokens
          metric.cacheCreationInputTokens =
            (metric.cacheCreationInputTokens ?? 0) + event.usage.cache_creation_input_tokens
          metric.cacheReadInputTokens =
            (metric.cacheReadInputTokens ?? 0) + event.usage.cache_read_input_tokens
        }
      },
    })
    metric.status = result.status === 'completed' ? 'completed' : result.status
    return result
  } catch (error) {
    metric.status = signal.aborted ? 'aborted' : 'error'
    throw error
  } finally {
    metric.durationMs = Math.max(0, Math.round(performance.now() - started))
    await saveGenerationMetrics(metric).catch((error) =>
      app.log.error({ err: error, generationId: id }, 'Unable to store generation metrics')
    )
  }
}

/** Run one DSH API generation through the same detached job runner. */
async function runDshGeneration({ id, userId, body, resolved, signal, emit }) {
  const output = createJobOutput(emit, signal)
  const requestRetries = await readRequestRetries(userId)
  const onRetry = upstreamRetryLogger(id)
  if (resolved.kind === 'deepseek') {
    return streamDeepSeekMessage({
      apiKey: resolved.apiKey,
      body,
      signal,
      output,
      onEvent() {},
      retryCount: requestRetries,
      onRetry,
    })
  }
  const searchEnabled =
    Array.isArray(body?.tools) && body.tools.some((tool) => tool?.name === 'deepseek_web_search')
  const searchBackend = await resolveSearchBackend(userId)
  const loadFile = (fileId) => loadAttachment(userId, fileId)
  const adapter = createAdapter(resolved, loadFile, { retryCount: requestRetries, onRetry })
  const capabilityRuntime = await buildCapabilityRuntime(webCapabilities, {
    body: { ...body, tools: [] },
    model: resolved.model,
    kind: resolved.kind,
    userId,
    loadFile,
    signal,
    searchBackend,
    searchEnabled,
  })
  return streamDeepSeekWithMcp({
    apiKey: resolved.apiKey,
    body: capabilityRuntime.body,
    maxToolRounds: await readToolRounds(userId),
    signal,
    output,
    userId,
    retryCount: requestRetries,
    onRetry,
    openStream: adapter.openStream,
    builtinTools: capabilityRuntime.tools,
    builtinRunner: capabilityRuntime.execute,
    onEvent() {},
  })
}

const generationConflictResponse = (reply, error) =>
  reply.code(409).send({
    error: {
      message: error.message,
      code: error.code,
      activeGenerationId: error.activeGenerationId,
    },
  })

async function cleanupUnusedAttachments(userId) {
  const sessionRows = await pool.query('SELECT data FROM chat_sessions WHERE user_id=$1', [userId])
  const referenced = new Set()
  for (const row of sessionRows.rows) {
    const session = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
    for (const message of session?.messages ?? []) {
      if (message.role === 'user') {
        for (const file of message.files ?? []) {
          if (typeof file.id === 'string') {
            referenced.add(file.id)
          }
        }
      }
    }
  }
  const attachments = await pool.query(
    'SELECT attachment_id,storage_key FROM attachments WHERE user_id=$1',
    [userId]
  )
  const root = path.resolve(UPLOAD_DIR)
  for (const attachment of attachments.rows) {
    if (referenced.has(attachment.attachment_id)) {
      continue
    }
    await pool.query('DELETE FROM attachments WHERE user_id=$1 AND attachment_id=$2', [
      userId,
      attachment.attachment_id,
    ])
    const target = path.resolve(root, path.basename(attachment.storage_key))
    if (target.startsWith(`${root}${path.sep}`)) {
      await unlink(target).catch(() => {})
    }
  }
  await purgeOrphanDocumentExtractions(userId)
}

app.get('/api/v1/health', async () => ({ ok: true, version: '0.5.0' }))

app.post('/api/v1/auth/login', async (request, reply) => {
  if (loginIsLimited(request.ip)) {
    return errorResponse(
      reply,
      429,
      'Too many login attempts. Try again later.',
      'login_rate_limited'
    )
  }
  const { username, password } = request.body ?? {}
  if (typeof username !== 'string' || typeof password !== 'string' || password.length > 256) {
    return errorResponse(reply, 400, 'Username and password are required.')
  }
  const user = await login(username, password)
  if (!user) {
    recordLoginFailure(request.ip)
    return errorResponse(reply, 401, 'Invalid username or password.')
  }
  loginAttempts.delete(request.ip)
  reply.header('set-cookie', await createSessionCookie(user, cookieSecurity(request)))
  // 浏览器也可能压根保存不了 Cookie（跨站 iframe、阻止第三方 Cookie、代理丢掉 Set-Cookie）。
  // 同时签发一个短期 Bearer token，前端确认 Cookie 没生效后改用它，登录就不再受 Cookie 策略影响。
  const browserToken = await issueBrowserToken(user.id, {
    ttlMs: 7 * 24 * 60 * 60_000,
    label: 'browser login',
  })
  return { user, browserToken }
})

app.post('/api/v1/auth/browser-session', async (request) => issueBrowserToken(request.chatUser.id))

const requireAdmin = (request, reply) => {
  if (request.chatUser.role !== 'admin') {
    errorResponse(reply, 403, 'Administrator access required.', 'admin_required')
    return false
  }
  return true
}

app.get('/api/v1/auth/me', async (request) => {
  const user = await authenticatedUser(request)
  return { authenticated: Boolean(user), user: user ? publicUser(user) : null }
})

app.post('/api/v1/auth/logout', async (request, reply) => {
  if (request.chatUser.tokenAuth) {
    await revokeBrowserToken(request.chatUser.id, request.chatUser.tokenHash)
  }
  reply.header('set-cookie', clearSessionCookie(cookieSecurity(request)))
  return { ok: true }
})

app.post('/api/v1/auth/change-credentials', async (request, reply) => {
  const { currentPassword, username, newPassword } = request.body ?? {}
  const result = await updateCredentials(
    request.chatUser.id,
    currentPassword,
    username,
    newPassword
  )
  if (!result.ok) {
    return errorResponse(reply, 400, result.message ?? 'Account update failed.')
  }
  const user = {
    ...request.chatUser,
    username: result.username,
    mustChangePassword: newPassword ? false : request.chatUser.mustChangePassword,
  }
  reply.header('set-cookie', await createSessionCookie(user, cookieSecurity(request)))
  return { ok: true, user }
})

app.post('/api/v1/auth/change-password', async (request, reply) => {
  const { currentPassword, newPassword } = request.body ?? {}
  const result = await updatePassword(request.chatUser.id, currentPassword, newPassword)
  if (!result.ok) {
    return errorResponse(reply, 400, result.message ?? 'Password change failed.')
  }
  reply.header(
    'set-cookie',
    await createSessionCookie(
      { ...request.chatUser, mustChangePassword: false },
      cookieSecurity(request)
    )
  )
  return { ok: true }
})

app.get('/api/v1/users', async (request, reply) => {
  if (!requireAdmin(request, reply)) {
    return
  }
  return { users: await listUsers() }
})

app.post('/api/v1/users', async (request, reply) => {
  if (!requireAdmin(request, reply)) {
    return
  }
  const result = await createUserAccount(request.body ?? {})
  if (!result.ok) {
    return errorResponse(reply, 400, result.message ?? 'Unable to create the account.')
  }
  return { user: result.user }
})

app.patch('/api/v1/users/:userId', async (request, reply) => {
  if (!requireAdmin(request, reply)) {
    return
  }
  const target = await getUserAccount(request.params.userId)
  if (!target) {
    return errorResponse(reply, 404, 'Account not found.')
  }
  if (target.role === 'admin') {
    return errorResponse(reply, 400, 'The administrator account cannot be modified here.')
  }
  const { password, disabled } = request.body ?? {}
  if (password === undefined && disabled === undefined) {
    return errorResponse(reply, 400, 'Nothing to update.')
  }
  if (password !== undefined) {
    const result = await resetUserPassword(target.id, password)
    if (!result.ok) {
      return errorResponse(reply, 400, result.message ?? 'Unable to reset the password.')
    }
  }
  if (disabled !== undefined) {
    if (typeof disabled !== 'boolean') {
      return errorResponse(reply, 400, 'Invalid account state.')
    }
    await setUserDisabled(target.id, disabled)
  }
  return { user: await getUserAccount(target.id) }
})

app.delete('/api/v1/users/:userId', async (request, reply) => {
  if (!requireAdmin(request, reply)) {
    return
  }
  const target = await getUserAccount(request.params.userId)
  if (!target) {
    return errorResponse(reply, 404, 'Account not found.')
  }
  if (target.role === 'admin') {
    return errorResponse(reply, 400, 'The administrator account cannot be deleted.')
  }
  await deleteUserAccount(target.id)
  return { ok: true }
})

app.get('/api/v1/preferences', async (request) => ({
  preferences: await readPreferences(request.chatUser.id),
}))

app.put('/api/v1/preferences', async (request, reply) => {
  try {
    return {
      preferences: await updatePreferences(request.chatUser.id, request.body),
    }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save preferences.'
    )
  }
})

app.get('/api/v1/settings', async (request) => {
  const deepseek = await getDeepSeekApiKey(request.chatUser.id)
  const providers = await listProviders(request.chatUser.id)
  const chatReady = Boolean(deepseek || providers.length > 0)
  return {
    // apiKeyConfigured 保留给旧客户端；新客户端分别使用 deepseekConfigured 和模型目录的 available。
    apiKeyConfigured: chatReady,
    chatReady,
    deepseekConfigured: Boolean(deepseek),
    compaction: await readCompactionSettings(request.chatUser.id),
    toolRounds: await readToolRounds(request.chatUser.id),
    requestRetries: await readRequestRetries(request.chatUser.id),
    genuiAvailable: genuiDeploymentEnabled(),
    settings: {},
  }
})

app.get('/api/v1/settings/search', async (request) => ({
  ...(await getSearchConfig(request.chatUser.id)),
  username: request.chatUser.username,
}))

app.put('/api/v1/settings/search', async (request, reply) => {
  try {
    return {
      ...(await saveSearchSettings(request.chatUser.id, request.body)),
      username: request.chatUser.username,
    }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save search settings.'
    )
  }
})

app.post('/api/v1/settings/search/test', async (request, reply) => {
  try {
    return await testTavilyConnection(request.chatUser.id, request.body?.apiKey)
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Search connection test failed.'
    )
  }
})

app.post('/api/v1/settings/search/probe', async (request, reply) => {
  try {
    return await probeSearchBackend(request.chatUser.id)
  } catch (error) {
    return errorResponse(reply, 400, error instanceof Error ? error.message : 'Search test failed.')
  }
})

app.get('/api/v1/models', async (request) => listAvailableModels(request.chatUser.id))

app.get('/api/v1/providers', async (request) => ({
  providers: await listProviders(request.chatUser.id),
}))

app.post('/api/v1/providers/models', async (request, reply) => {
  const { providerId, kind } = request.body ?? {}
  const stored =
    typeof providerId === 'string' && providerId
      ? await getProvider(request.chatUser.id, providerId)
      : null
  if (providerId && !stored) {
    return errorResponse(reply, 404, 'Provider not found.')
  }
  const apiKey =
    typeof request.body?.apiKey === 'string' && request.body.apiKey.trim()
      ? request.body.apiKey.trim()
      : stored?.apiKey
  const baseUrl =
    typeof request.body?.baseUrl === 'string' && request.body.baseUrl.trim()
      ? request.body.baseUrl
      : stored?.baseUrl
  if (!apiKey) {
    return errorResponse(reply, 400, 'Enter an API key first.')
  }
  try {
    return await fetchProviderModels({
      baseUrl,
      kind: kind ?? stored?.kind,
      apiKey,
      allowPrivateNetwork:
        request.body?.allowPrivateNetwork === true || stored?.allowPrivateNetwork === true,
    })
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to load models from the provider.'
    )
  }
})

app.post('/api/v1/providers', async (request, reply) => {
  try {
    return await saveProvider(request.chatUser.id, request.body)
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save the provider.'
    )
  }
})

app.put('/api/v1/providers/:providerId', async (request, reply) => {
  try {
    return await saveProvider(request.chatUser.id, request.body, request.params.providerId)
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save the provider.'
    )
  }
})

app.delete('/api/v1/providers/:providerId', async (request, reply) => {
  const deleted = await deleteProvider(request.chatUser.id, request.params.providerId)
  if (!deleted) {
    return errorResponse(reply, 404, 'Provider not found.')
  }
  return { ok: true }
})

app.post('/api/v1/providers/:providerId/test', async (request, reply) => {
  const provider = await getProvider(request.chatUser.id, request.params.providerId)
  if (!provider) {
    return errorResponse(reply, 404, 'Provider not found.')
  }
  try {
    return await testProvider(provider)
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Provider test failed.'
    )
  }
})

app.put('/api/v1/settings/compaction', async (request, reply) => {
  const { autoEnabled, triggerRatio, targetRatio, retainRecentTurns } = request.body ?? {}
  if (
    typeof autoEnabled !== 'boolean' ||
    !Number.isFinite(triggerRatio) ||
    triggerRatio < 0.5 ||
    triggerRatio > 0.95 ||
    !Number.isFinite(targetRatio) ||
    targetRatio < 0.25 ||
    targetRatio > 0.75 ||
    !Number.isInteger(retainRecentTurns) ||
    retainRecentTurns < 1 ||
    retainRecentTurns > 20
  ) {
    return errorResponse(reply, 400, 'Invalid context compaction settings.')
  }
  const settings = { autoEnabled, triggerRatio, targetRatio, retainRecentTurns }
  await setSetting(
    request.chatUser.id,
    'contextCompaction',
    await encryptSecret(JSON.stringify(settings))
  )
  return { compaction: settings }
})

app.put('/api/v1/settings/tool-rounds', async (request, reply) => {
  const { rounds } = request.body ?? {}
  if (!Number.isInteger(rounds) || rounds < TOOL_ROUNDS_MIN || rounds > TOOL_ROUNDS_MAX) {
    return errorResponse(
      reply,
      400,
      `Tool rounds must be an integer between ${TOOL_ROUNDS_MIN} and ${TOOL_ROUNDS_MAX}.`
    )
  }
  try {
    return { toolRounds: await saveToolRounds(request.chatUser.id, rounds) }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save tool rounds.'
    )
  }
})

app.put('/api/v1/settings/request-retries', async (request, reply) => {
  const { retries } = request.body ?? {}
  if (!Number.isInteger(retries) || retries < REQUEST_RETRY_MIN || retries > REQUEST_RETRY_MAX) {
    return errorResponse(
      reply,
      400,
      `Request retries must be an integer between ${REQUEST_RETRY_MIN} and ${REQUEST_RETRY_MAX}.`
    )
  }
  try {
    return { requestRetries: await saveRequestRetries(request.chatUser.id, retries) }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Unable to save request retries.'
    )
  }
})

app.post('/api/v1/sessions/:sessionId/compact', async (request, reply) => {
  const mode = request.body?.mode === 'auto' ? 'auto' : 'manual'
  const instruction =
    typeof request.body?.instruction === 'string' ? request.body.instruction.slice(0, 4000) : ''
  try {
    return await compactSession({
      userId: request.chatUser.id,
      sessionId: request.params.sessionId,
      session: request.body?.session,
      instruction,
      mode,
    })
  } catch (error) {
    request.log.error(
      { err: error, sessionId: request.params.sessionId },
      'Session compaction failed'
    )
    return errorResponse(
      reply,
      500,
      error instanceof Error ? error.message : 'Context compaction failed.'
    )
  }
})

app.patch('/api/v1/sessions/:sessionId/skills', async (request, reply) => {
  const { name, enabled } = request.body ?? {}
  if (
    typeof name !== 'string' ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    typeof enabled !== 'boolean'
  ) {
    return errorResponse(reply, 400, 'Invalid Skill activation request.')
  }
  if (enabled && !(await loadSkill(name))) {
    return errorResponse(reply, 404, 'Skill not found.')
  }
  const stored = await getSession(request.chatUser.id, request.params.sessionId)
  if (!stored) {
    return errorResponse(reply, 404, 'Session not found.')
  }
  const current = new Set(stored.data.activeSkills ?? [])
  if (enabled && !current.has(name) && current.size >= 10) {
    return errorResponse(reply, 400, 'A conversation can enable at most 10 Skills.')
  }
  if (enabled) {
    current.add(name)
  } else {
    current.delete(name)
  }
  const activeSkills = [...current]
  await saveSession(request.chatUser.id, { ...stored.data, activeSkills })
  return { activeSkills }
})

app.post('/api/v1/settings/api-key', async (request, reply) => {
  const apiKey = request.body?.apiKey
  if (typeof apiKey !== 'string' || apiKey.trim().length < 8 || apiKey.length > 512) {
    return errorResponse(reply, 400, 'Enter a valid DeepSeek API Key.')
  }
  try {
    await verifyDeepSeekKey(apiKey.trim(), request.raw.signal)
    await setDeepSeekApiKey(request.chatUser.id, apiKey.trim())
    return { configured: true }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'API Key verification failed.'
    )
  }
})

// The original Demo API client keeps its Anthropic-compatible event protocol; this route is its same-origin server proxy.
app.get('/api/models', async (request, reply) => {
  const key =
    request.headers.authorization?.replace(/^Bearer\s+/i, '') ||
    (await getDeepSeekApiKey(request.chatUser.id))
  if (!key) {
    return errorResponse(reply, 400, 'Configure a DeepSeek API Key first.', 'api_key_missing')
  }
  try {
    await verifyDeepSeekKey(key, request.raw.signal)
    return {
      data: MODELS.map((model) => ({
        id: model.id,
        display_name: model.name,
        type: 'model',
        context_window: contextWindowFor(model.id),
        max_tokens: model.maxTokens,
        vision: model.vision,
        reasoning: model.reasoning,
      })),
    }
  } catch (error) {
    return errorResponse(
      reply,
      401,
      error instanceof Error ? error.message : 'API Key verification failed.'
    )
  }
})

app.post('/api/anthropic/v1/messages', async (request, reply) => {
  const userId = request.chatUser.id
  const reference =
    typeof request.body?.model === 'string' && request.body.model
      ? request.body.model
      : DEFAULT_MODEL
  const resolved = await resolveModelConfig(userId, reference)
  if (!resolved) {
    return errorResponse(reply, 400, 'The selected model is no longer available.', 'model_missing')
  }
  if (!resolved.apiKey) {
    return errorResponse(
      reply,
      400,
      resolved.kind === 'deepseek'
        ? 'Configure a DeepSeek API Key first.'
        : 'Configure an API key for this provider first.',
      'api_key_missing'
    )
  }
  const rawSessionId = request.headers['x-chat-session-id']
  const sessionId = typeof rawSessionId === 'string' && validId(rawSessionId) ? rawSessionId : null
  let createdJob
  const titleEnabled = request.body?.title?.enabled === true
  try {
    createdJob = await generationRuntime.createJob({
      userId,
      sessionId,
      model: reference,
      assistant: createGenerationAssistant(),
      titleEnabled,
      titleFallback: titleEnabled ? fallbackTitleForRequest(request.body) : null,
    })
  } catch (error) {
    if (error instanceof GenerationConflictError) {
      return generationConflictResponse(reply, error)
    }
    request.log.error({ err: error }, 'Unable to create generation')
    return errorResponse(reply, 500, 'Unable to create generation.')
  }
  const subscription = await generationRuntime.subscribe(userId, createdJob.job.id, {
    snapshot: false,
  })
  if (!subscription) {
    return errorResponse(reply, 500, 'Unable to open generation stream.')
  }
  if (createdJob.created) {
    void generationRuntime.startJob(createdJob.job.id, (ctx) =>
      runWebGeneration({ ...ctx, body: request.body, resolved, reference })
    )
  }
  await writeGenerationSubscription(reply, subscription, {
    forwardSnapshot: false,
    forwardStatus: false,
    log: (details, message) => app.log.error(details, message),
  })
})

app.post('/api/anthropic/v1/files', async (request, reply) => {
  const apiKey = await getDeepSeekApiKey(request.chatUser.id)
  const part = await request.file()
  if (!part) {
    return errorResponse(reply, 400, 'No file was uploaded.')
  }
  const buffer = await part.toBuffer()
  const attachmentIdHeader = request.headers['x-attachment-id']
  const attachmentId =
    typeof attachmentIdHeader === 'string' && validId(attachmentIdHeader)
      ? attachmentIdHeader
      : randomUUID()
  const localFileId = `local_${attachmentId}`

  let providerFile = null
  if (apiKey) {
    try {
      providerFile = await uploadDeepSeekFile(
        apiKey,
        { buffer, filename: part.filename, mimetype: part.mimetype },
        part.fields?.purpose?.value ?? null,
        request.raw.signal
      )
    } catch (error) {
      // 自定义供应商只需要本地原件；DeepSeek 上传失败时保留本地副本，避免阻断对话。
      request.log.warn({ err: error }, 'DeepSeek file upload failed; keeping the local copy')
    }
  }

  const storageKey = fileKey()
  const tempPath = path.join(UPLOAD_DIR, `${storageKey}.tmp`)
  const targetPath = path.join(UPLOAD_DIR, storageKey)
  const contentHash = hashDocumentBuffer(buffer)
  await writeFile(tempPath, buffer, { mode: 0o600 })
  await rename(tempPath, targetPath)
  await pool.query(
    `INSERT INTO attachments(user_id,attachment_id,provider_file_id,filename,media_type,byte_size,storage_key,content_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(user_id,attachment_id) DO UPDATE SET provider_file_id=EXCLUDED.provider_file_id,filename=EXCLUDED.filename,
      media_type=EXCLUDED.media_type,byte_size=EXCLUDED.byte_size,storage_key=EXCLUDED.storage_key,
      content_hash=EXCLUDED.content_hash,created_at=now()`,
    [
      request.chatUser.id,
      attachmentId,
      providerFile?.id ?? null,
      part.filename,
      part.mimetype,
      buffer.length,
      storageKey,
      contentHash,
    ]
  )
  await purgeOrphanDocumentExtractions(request.chatUser.id)
  return (
    providerFile ?? {
      id: localFileId,
      type: 'file',
      size_bytes: buffer.length,
      created_at: new Date().toISOString(),
      filename: part.filename,
      mime_type: part.mimetype,
    }
  )
})

app.delete('/api/anthropic/v1/files/:fileId', async (request, reply) => {
  const fileId = request.params.fileId
  if (fileId.startsWith('local_')) {
    const attachmentId = fileId.slice(6)
    const { rows } = await pool.query(
      'SELECT storage_key FROM attachments WHERE user_id=$1 AND attachment_id=$2',
      [request.chatUser.id, attachmentId]
    )
    if (rows[0]) {
      await unlink(path.join(UPLOAD_DIR, path.basename(rows[0].storage_key))).catch(() => {})
      await pool.query('DELETE FROM attachments WHERE user_id=$1 AND attachment_id=$2', [
        request.chatUser.id,
        attachmentId,
      ])
      await purgeOrphanDocumentExtractions(request.chatUser.id)
    }
    return { ok: true }
  }
  const apiKey = await getDeepSeekApiKey(request.chatUser.id)
  if (!apiKey) {
    return errorResponse(reply, 400, 'Configure a DeepSeek API Key first.')
  }
  await deleteDeepSeekFile(apiKey, fileId, request.raw.signal)
  return { ok: true }
})

app.post('/api/v1/generations', async (request, reply) => {
  const userId = request.chatUser.id
  const body = request.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResponse(reply, 400, 'Invalid generation payload.')
  }
  if (body.id !== undefined && !validId(body.id)) {
    return errorResponse(reply, 400, 'Invalid generation ID.')
  }
  if (body.sessionId !== undefined && body.sessionId !== null && !validId(body.sessionId)) {
    return errorResponse(reply, 400, 'Invalid session ID.')
  }
  const assistant = body.assistant
  if (
    !assistant ||
    typeof assistant !== 'object' ||
    !validId(assistant.id) ||
    assistant.role !== 'assistant' ||
    !Array.isArray(assistant.blocks) ||
    (body.assistantMessageId !== undefined && body.assistantMessageId !== assistant.id)
  ) {
    return errorResponse(reply, 400, 'Invalid starting assistant message.')
  }
  const requestBody = body.request
  if (
    !requestBody ||
    typeof requestBody !== 'object' ||
    Array.isArray(requestBody) ||
    !Array.isArray(requestBody.messages)
  ) {
    return errorResponse(reply, 400, 'Invalid generation request.')
  }
  const reference =
    typeof requestBody.model === 'string' && requestBody.model ? requestBody.model : DEFAULT_MODEL
  const resolved = await resolveModelConfig(userId, reference)
  if (!resolved) {
    return errorResponse(reply, 400, 'The selected model is no longer available.', 'model_missing')
  }
  if (!resolved.apiKey) {
    return errorResponse(
      reply,
      400,
      resolved.kind === 'deepseek'
        ? 'Configure a DeepSeek API Key first.'
        : 'Configure an API key for this provider first.',
      'api_key_missing'
    )
  }
  let createdJob
  const titleEnabled = requestBody.title?.enabled === true
  try {
    createdJob = await generationRuntime.createJob({
      id: body.id,
      userId,
      sessionId: body.sessionId ?? null,
      assistant,
      model: reference,
      titleEnabled,
      titleFallback: titleEnabled ? fallbackTitleForRequest(requestBody) : null,
    })
  } catch (error) {
    if (error instanceof GenerationConflictError) {
      return generationConflictResponse(reply, error)
    }
    request.log.error({ err: error }, 'Unable to create generation')
    return errorResponse(reply, 500, 'Unable to create generation.')
  }
  if (createdJob.created) {
    void generationRuntime.startJob(createdJob.job.id, (ctx) =>
      runWebGeneration({ ...ctx, body: requestBody, resolved, reference })
    )
  }
  return reply.code(202).send({
    id: createdJob.job.id,
    status: createdJob.job.status,
    sessionId: createdJob.job.sessionId,
    assistantMessageId: createdJob.job.assistantMessageId,
    seq: createdJob.job.seq,
    createdAt: createdJob.job.createdAt,
  })
})

app.get('/api/v1/sessions/:sessionId/generations', async (request, reply) => {
  const sessionId = request.params.sessionId
  if (!validId(sessionId)) {
    return errorResponse(reply, 400, 'Invalid session ID.')
  }
  const limit = Number(request.query?.limit ?? 50)
  const jobs = await generationRuntime.listJobs(request.chatUser.id, sessionId, limit)
  return jobs.map((job) => ({
    id: job.id,
    sessionId: job.sessionId,
    assistantMessageId: job.assistantMessageId,
    status: job.status,
    title: job.title,
    error: job.error,
    errorCode: job.errorCode,
    seq: job.seq,
    cancelRequested: job.cancelRequested,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  }))
})

app.get('/api/v1/generations/:id', async (request, reply) => {
  const id = request.params.id
  if (!validId(id)) {
    return errorResponse(reply, 400, 'Invalid generation ID.')
  }
  const job = await generationRuntime.getJob(request.chatUser.id, id)
  if (!job) {
    return errorResponse(reply, 404, 'Generation not found.')
  }
  return job
})

app.get('/api/v1/generations/:id/events', async (request, reply) => {
  const id = request.params.id
  if (!validId(id)) {
    return errorResponse(reply, 400, 'Invalid generation ID.')
  }
  const userId = request.chatUser.id
  const job = await generationRuntime.getJob(userId, id)
  if (!job) {
    return errorResponse(reply, 404, 'Generation not found.')
  }
  const subscription = await generationRuntime.subscribe(userId, id, { snapshot: true })
  if (!subscription) {
    return errorResponse(reply, 404, 'Generation not found.')
  }
  await writeGenerationSubscription(reply, subscription, {
    forwardSnapshot: true,
    forwardStatus: true,
    log: (details, message) => app.log.error(details, message),
  })
})

app.post('/api/v1/generations/:id/cancel', async (request, reply) => {
  const id = request.params.id
  if (!validId(id)) {
    return errorResponse(reply, 400, 'Invalid generation ID.')
  }
  const job = await generationRuntime.cancelJob(request.chatUser.id, id)
  if (!job) {
    return errorResponse(reply, 404, 'Generation not found.')
  }
  return { ok: true, status: job.status, cancelRequested: job.cancelRequested }
})

app.get('/api/v1/sessions', async (request) => listSessions(request.chatUser.id))
app.get('/api/v1/sessions/:sessionId', async (request, reply) => {
  const session = await getSession(request.chatUser.id, request.params.sessionId)
  if (!session) {
    return errorResponse(reply, 404, 'Session not found.')
  }
  const etag = `W/"${session.revision}"`
  reply
    .header('etag', etag)
    .header('x-session-revision', String(session.revision))
    .header('cache-control', 'private, no-cache')
  if (etagMatches(request.headers['if-none-match'], etag)) {
    return reply.code(304).send()
  }
  return session.data
})
app.put('/api/v1/sessions/:sessionId', async (request, reply) => {
  const sessionId = request.params.sessionId
  const session = request.body
  if (
    !validId(sessionId) ||
    !session ||
    typeof session !== 'object' ||
    session.id !== sessionId ||
    !Array.isArray(session.messages)
  ) {
    return errorResponse(reply, 400, 'Invalid session payload.')
  }
  const revision = await saveSession(request.chatUser.id, session)
  return { ok: true, revision }
})
app.patch('/api/v1/sessions/:sessionId', async (request, reply) => {
  const title = request.body?.title
  if (typeof title !== 'string' || title.length > 2000) {
    return errorResponse(reply, 400, 'Invalid session title.')
  }
  const current = await getSession(request.chatUser.id, request.params.sessionId)
  if (!current) {
    return errorResponse(reply, 404, 'Session not found.')
  }
  const next = { ...current.data, title }
  const revision = await saveSession(request.chatUser.id, next)
  return { ok: true, revision }
})
app.delete('/api/v1/sessions/:sessionId', async (request) => {
  const userId = request.chatUser.id
  const sessionId = request.params.sessionId
  await generationRuntime.cancelJobsFor(userId, sessionId)
  await generationRuntime.waitForIdle(userId, sessionId)
  const deleted = await deleteSession(userId, sessionId)
  await deleteGenerationJobsForSession(userId, sessionId)
  if (deleted) {
    await cleanupUnusedAttachments(userId)
  }
  return { ok: deleted }
})
app.delete('/api/v1/sessions', async (request) => {
  const userId = request.chatUser.id
  await generationRuntime.cancelJobsFor(userId)
  await generationRuntime.waitForIdle(userId, undefined)
  const result = await pool.query('DELETE FROM chat_sessions WHERE user_id=$1', [userId])
  await deleteGenerationJobsForUser(userId)
  await cleanupUnusedAttachments(userId)
  return { ok: true, deleted: result.rowCount }
})
app.post('/api/v1/sessions/import', async (request, reply) => {
  const sessions = request.body?.sessions
  if (
    !Array.isArray(sessions) ||
    sessions.length > 1000 ||
    sessions.some(
      (session) => !session || typeof session.id !== 'string' || !Array.isArray(session.messages)
    )
  ) {
    return errorResponse(reply, 400, 'Invalid session import payload.')
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const session of sessions) {
      await client.query(
        `INSERT INTO chat_sessions(user_id,session_id,title,created_at,updated_at,data) VALUES($1,$2,$3,$4,$5,$6::jsonb)
         ON CONFLICT(user_id,session_id) DO UPDATE SET title=EXCLUDED.title,created_at=EXCLUDED.created_at,updated_at=EXCLUDED.updated_at,data=EXCLUDED.data,revision=chat_sessions.revision+1`,
        [
          request.chatUser.id,
          session.id,
          session.title ?? '',
          session.createdAt ?? Date.now(),
          session.updatedAt ?? Date.now(),
          JSON.stringify(session),
        ]
      )
    }
    await client.query('COMMIT')
    await cleanupUnusedAttachments(request.chatUser.id)
    return { ok: true, imported: sessions.length }
  } catch (error) {
    await client.query('ROLLBACK')
    request.log.error({ err: error }, 'Session import transaction failed')
    return errorResponse(reply, 500, 'Unable to import sessions.')
  } finally {
    client.release()
  }
})

app.post('/api/v1/sessions/replace', async (request, reply) => {
  const sessions = request.body?.sessions
  if (
    !Array.isArray(sessions) ||
    sessions.length > 1000 ||
    sessions.some(
      (session) => !session || typeof session.id !== 'string' || !Array.isArray(session.messages)
    )
  ) {
    return errorResponse(reply, 400, 'Invalid session replacement payload.')
  }
  await generationRuntime.cancelJobsFor(request.chatUser.id)
  await generationRuntime.waitForIdle(request.chatUser.id, undefined)
  await deleteGenerationJobsForUser(request.chatUser.id)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM chat_sessions WHERE user_id=$1', [request.chatUser.id])
    for (const session of sessions) {
      await client.query(
        'INSERT INTO chat_sessions(user_id,session_id,title,created_at,updated_at,data) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
        [
          request.chatUser.id,
          session.id,
          session.title ?? '',
          session.createdAt ?? Date.now(),
          session.updatedAt ?? Date.now(),
          JSON.stringify(session),
        ]
      )
    }
    await client.query('COMMIT')
    await cleanupUnusedAttachments(request.chatUser.id)
    return { ok: true, imported: sessions.length }
  } catch (error) {
    await client.query('ROLLBACK')
    request.log.error({ err: error }, 'Session replacement transaction failed')
    return errorResponse(reply, 500, 'Unable to replace sessions.')
  } finally {
    client.release()
  }
})

app.put('/api/v1/attachments/:attachmentId', async (request, reply) => {
  const attachmentId = request.params.attachmentId
  if (!validId(attachmentId)) {
    return errorResponse(reply, 400, 'Invalid attachment ID.')
  }
  const part = await request.file()
  if (!part) {
    return errorResponse(reply, 400, 'No file was uploaded.')
  }
  const buffer = await part.toBuffer()
  const storageKey = fileKey()
  const tempPath = path.join(UPLOAD_DIR, `${storageKey}.tmp`)
  const targetPath = path.join(UPLOAD_DIR, storageKey)
  await writeFile(tempPath, buffer, { mode: 0o600 })
  await rename(tempPath, targetPath)
  const providerFileId = request.headers['x-provider-file-id']
  const contentHash = hashDocumentBuffer(buffer)
  await pool.query(
    `INSERT INTO attachments(user_id,attachment_id,provider_file_id,filename,media_type,byte_size,storage_key,content_hash)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(user_id,attachment_id) DO UPDATE SET provider_file_id=coalesce(EXCLUDED.provider_file_id,attachments.provider_file_id),
      filename=EXCLUDED.filename,media_type=EXCLUDED.media_type,byte_size=EXCLUDED.byte_size,storage_key=EXCLUDED.storage_key,
      content_hash=EXCLUDED.content_hash,created_at=now()`,
    [
      request.chatUser.id,
      attachmentId,
      typeof providerFileId === 'string' ? providerFileId : null,
      part.filename,
      part.mimetype,
      buffer.length,
      storageKey,
      contentHash,
    ]
  )
  await purgeOrphanDocumentExtractions(request.chatUser.id)
  return { ok: true, attachmentId, size: buffer.length }
})

app.get('/api/v1/attachments/:attachmentId', async (request, reply) => {
  const { rows } = await pool.query(
    'SELECT filename,media_type,storage_key FROM attachments WHERE user_id=$1 AND attachment_id=$2',
    [request.chatUser.id, request.params.attachmentId]
  )
  const attachment = rows[0]
  if (!attachment) {
    return errorResponse(reply, 404, 'Attachment not found.')
  }
  const target = path.join(UPLOAD_DIR, path.basename(attachment.storage_key))
  reply
    .type(attachment.media_type)
    .header(
      'content-disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`
    )
  return reply.send(createReadStream(target))
})

async function getSessionMetrics(userId, sessionId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS generations,
      coalesce(sum(coalesce(model_rounds,1)),0)::int AS steps,
      coalesce(sum(coalesce(input_tokens,0)),0)::int AS input_tokens,
      coalesce(sum(coalesce(output_tokens,0)),0)::int AS output_tokens,
      coalesce(sum(coalesce(cache_read_input_tokens,0)),0)::int AS cache_read_input_tokens,
      coalesce(sum(coalesce(cache_creation_input_tokens,0)),0)::int AS cache_creation_input_tokens,
      coalesce(sum(coalesce(input_tokens,0)+coalesce(cache_read_input_tokens,0)+coalesce(cache_creation_input_tokens,0)),0)::int AS prompt_tokens,
      coalesce(sum(coalesce(duration_ms,0)),0)::int AS duration_ms,
      coalesce(sum(coalesce(tool_time_ms,0)),0)::int AS tool_time_ms,
      coalesce(sum(coalesce(generation_time_ms,0)),0)::int AS generation_time_ms,
      avg(first_content_ms)::float AS avg_first_token_ms,
      (SELECT coalesce(input_tokens,0)+coalesce(cache_read_input_tokens,0)+coalesce(cache_creation_input_tokens,0)
       FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1)::int AS current_prompt_tokens,
      (SELECT context_window FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS context_window,
      (SELECT system_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS system_tokens,
      (SELECT tools_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS tools_tokens,
      (SELECT message_tokens FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed' ORDER BY started_at DESC LIMIT 1) AS message_tokens
     FROM generations WHERE user_id=$1 AND session_id=$2 AND status='completed'`,
    [userId, sessionId]
  )
  const row = rows[0] ?? {}
  const generations = Number(row.generations ?? 0)
  const promptTokens = Number(row.prompt_tokens ?? 0)
  const outputTokens = Number(row.output_tokens ?? 0)
  const cacheReadTokens = Number(row.cache_read_input_tokens ?? 0)
  const generationTimeMs = Number(row.generation_time_ms ?? 0)
  const durationMs = Number(row.duration_ms ?? 0)
  const toolTimeMs = Number(row.tool_time_ms ?? 0)
  const context =
    row.current_prompt_tokens == null
      ? null
      : {
          used: Number(row.current_prompt_tokens),
          window: row.context_window == null ? null : Number(row.context_window),
          system: row.system_tokens == null ? null : Number(row.system_tokens),
          tools: row.tools_tokens == null ? null : Number(row.tools_tokens),
          messages: row.message_tokens == null ? null : Number(row.message_tokens),
        }
  return {
    generations,
    steps: Number(row.steps ?? generations),
    input_tokens: Number(row.input_tokens ?? 0),
    prompt_tokens: promptTokens,
    output_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
    cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: Number(row.cache_creation_input_tokens ?? 0),
    cache_hit_rate_pct: promptTokens > 0 ? (cacheReadTokens * 100) / promptTokens : null,
    avg_first_token_ms: row.avg_first_token_ms == null ? null : Number(row.avg_first_token_ms),
    tps: generationTimeMs > 0 ? (outputTokens * 1000) / generationTimeMs : null,
    llm_time_ms: Math.max(0, durationMs - toolTimeMs),
    tool_time_ms: toolTimeMs,
    context,
    // 兼容早期调用方：仍返回最近一次请求的上下文与平均速度字段。
    current_prompt_tokens:
      row.current_prompt_tokens == null ? null : Number(row.current_prompt_tokens),
    context_window: row.context_window == null ? null : Number(row.context_window),
    avg_tps: generationTimeMs > 0 ? (outputTokens * 1000) / generationTimeMs : null,
  }
}

app.get('/api/v1/metrics/sessions/:sessionId', async (request) =>
  getSessionMetrics(request.chatUser.id, request.params.sessionId)
)

app.post('/api/v1/dsh/pair-codes', async (request) => issuePairCode(request.chatUser.id))
app.post('/api/v1/dsh/pair', async (request, reply) => {
  const result = await redeemPairCode(request.body?.pairCode)
  return result ?? errorResponse(reply, 401, 'Pair code is invalid or expired.')
})
app.post('/api/v1/dsh/revoke', async (request, reply) => {
  if (!request.chatUser.tokenAuth || !request.chatUser.tokenHash) {
    return errorResponse(reply, 403, 'This endpoint requires a DSH bearer token.')
  }
  const { rowCount } = await pool.query(
    'DELETE FROM api_tokens WHERE user_id=$1 AND token_hash=$2',
    [request.chatUser.id, request.chatUser.tokenHash]
  )
  return { revoked: rowCount > 0 }
})
app.get('/api/v1/dsh/models', async (request) => {
  const catalog = await listAvailableModels(request.chatUser.id)
  return catalog.models.map((model) => ({
    id: model.id,
    name: `${model.providerName} · ${model.name}`,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }))
})

app.post('/api/v1/dsh/messages', async (request, reply) => {
  const userId = request.chatUser.id
  const reference =
    typeof request.body?.model === 'string' && request.body.model
      ? request.body.model
      : DEFAULT_MODEL
  const resolved = await resolveModelConfig(userId, reference)
  if (!resolved) {
    return errorResponse(reply, 400, 'The selected model is no longer available.', 'model_missing')
  }
  if (!resolved.apiKey) {
    return errorResponse(
      reply,
      400,
      resolved.kind === 'deepseek'
        ? 'Configure a DeepSeek API Key first.'
        : 'Configure an API key for this provider first.',
      'api_key_missing'
    )
  }
  let createdJob
  try {
    createdJob = await generationRuntime.createJob({
      userId,
      sessionId: null,
      model: reference,
      assistant: createGenerationAssistant(),
    })
  } catch (error) {
    if (error instanceof GenerationConflictError) {
      return generationConflictResponse(reply, error)
    }
    request.log.error({ err: error }, 'Unable to create DSH generation')
    return errorResponse(reply, 500, 'Unable to create generation.')
  }
  const subscription = await generationRuntime.subscribe(userId, createdJob.job.id, {
    snapshot: false,
  })
  if (!subscription) {
    return errorResponse(reply, 500, 'Unable to open generation stream.')
  }
  if (createdJob.created) {
    void generationRuntime.startJob(createdJob.job.id, (ctx) =>
      runDshGeneration({ ...ctx, body: request.body, resolved })
    )
  }
  await writeGenerationSubscription(reply, subscription, {
    forwardSnapshot: false,
    forwardStatus: false,
    log: (details, message) => app.log.error(details, message),
  })
})

const MAX_SKILL_ARCHIVE_BYTES = 25 * 1024 * 1024
const MAX_SKILL_FILES = 512
const MAX_SKILL_FILE_BYTES = 10 * 1024 * 1024
const MAX_SKILL_TOTAL_BYTES = 64 * 1024 * 1024

function normalizeSkillArchivePath(input) {
  const value = input.normalize('NFC').replaceAll('\\', '/')
  if (
    value.includes(String.fromCharCode(0)) ||
    value.startsWith('/') ||
    /^[a-z]:/i.test(value) ||
    value.split('/').some((part) => part === '..')
  ) {
    throw new Error('Skill ZIP contains an unsafe path.')
  }
  const parts = value.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part.startsWith('.') || part.toLowerCase() === 'node_modules')) {
    throw new Error('Skill ZIP contains a hidden or dependency path.')
  }
  return parts.join('/')
}

function inspectSkillArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.length > MAX_SKILL_ARCHIVE_BYTES) {
    throw new Error('Skill ZIP is empty or exceeds the 25 MB archive limit.')
  }
  const minimumOffset = Math.max(0, buffer.length - 65_557)
  let endRecord = -1
  for (let offset = buffer.length - 22; offset >= minimumOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) {
      continue
    }
    const commentLength = buffer.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === buffer.length) {
      endRecord = offset
      break
    }
  }
  if (endRecord < 0) {
    throw new Error('Skill ZIP directory is invalid.')
  }
  if (
    buffer.readUInt16LE(endRecord + 4) !== 0 ||
    buffer.readUInt16LE(endRecord + 6) !== 0 ||
    buffer.readUInt16LE(endRecord + 8) !== buffer.readUInt16LE(endRecord + 10)
  ) {
    throw new Error('Multi-disk Skill ZIP files are not supported.')
  }
  const count = buffer.readUInt16LE(endRecord + 10)
  const centralSize = buffer.readUInt32LE(endRecord + 12)
  const centralOffset = buffer.readUInt32LE(endRecord + 16)
  if (
    count < 1 ||
    count > MAX_SKILL_FILES ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    throw new Error('Skill ZIP has too many files or uses an unsupported ZIP64 format.')
  }
  const centralEnd = centralOffset + centralSize
  if (centralOffset < 0 || centralEnd > endRecord || centralEnd < centralOffset) {
    throw new Error('Skill ZIP directory is out of bounds.')
  }
  const entries = []
  const seen = new Set()
  let totalSize = 0
  let cursor = centralOffset
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > centralEnd || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Skill ZIP directory entry is invalid.')
    }
    const flags = buffer.readUInt16LE(cursor + 8)
    const compression = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const originalSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const externalAttributes = buffer.readUInt32LE(cursor + 38)
    const end = cursor + 46 + nameLength + extraLength + commentLength
    if (
      end > centralEnd ||
      (flags & 1) !== 0 ||
      ![0, 8].includes(compression) ||
      compressedSize === 0xffffffff ||
      originalSize === 0xffffffff ||
      originalSize > MAX_SKILL_FILE_BYTES
    ) {
      throw new Error('Skill ZIP contains an encrypted, oversized, or unsupported file.')
    }
    const fileType = (externalAttributes >>> 16) & 0xf000
    if (fileType === 0xa000) {
      throw new Error('Skill ZIP symlinks are not allowed.')
    }
    const rawPath = decoder.decode(buffer.subarray(cursor + 46, cursor + 46 + nameLength))
    const isDirectory = rawPath.endsWith('/')
    const name = normalizeSkillArchivePath(rawPath)
    if (name && seen.has(name)) {
      throw new Error('Skill ZIP contains duplicate paths.')
    }
    if (name) {
      seen.add(name)
    }
    if (!isDirectory) {
      totalSize += originalSize
      if (totalSize > MAX_SKILL_TOTAL_BYTES) {
        throw new Error('Skill ZIP expands beyond the 64 MB limit.')
      }
      entries.push({ name, originalSize })
    }
    cursor = end
  }
  if (cursor > centralEnd) {
    throw new Error('Skill ZIP directory is invalid.')
  }
  return entries
}

function skillSlug(value) {
  const slug = value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ? slug : ''
}

function skillMetadata(source, fallbackName) {
  const match = source.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/)
  const metadata = match?.[1] ?? ''
  const field = (key) => {
    const prefix = `${key}:`
    const line = metadata
      .split(String.fromCharCode(10))
      .find((entry) => entry.trimStart().startsWith(prefix))
    if (!line) {
      return undefined
    }
    let value = line.slice(line.indexOf(':') + 1).trim()
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1)
    }
    return value
  }
  const rawName = field('name')?.replace(/^['"]|['"]$/g, '') || fallbackName
  const rawDescription = field('description')?.replace(/^['"]|['"]$/g, '') || ''
  return {
    name: skillSlug(rawName),
    description: rawDescription.slice(0, 500),
    whenToUse: field('whenToUse')?.replace(/^['"]|['"]$/g, ''),
    content: match?.[2] ?? source,
  }
}

async function readSkillTextResources(root) {
  const allowedExtensions = new Set([
    '.md',
    '.txt',
    '.json',
    '.yaml',
    '.yml',
    '.py',
    '.js',
    '.ts',
    '.sh',
    '.toml',
  ])
  const resources = []
  let totalChars = 0
  const visit = async (directory, relative = '') => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
          await visit(path.join(directory, entry.name), rel)
        }
        continue
      }
      if (
        !entry.isFile() ||
        rel === 'SKILL.md' ||
        !allowedExtensions.has(path.extname(entry.name).toLowerCase())
      ) {
        continue
      }
      if (resources.length >= 12) {
        return
      }
      const filename = path.join(directory, entry.name)
      const info = await stat(filename).catch(() => null)
      if (!info || info.size > 24 * 1024) {
        continue
      }
      const text = await readFile(filename, 'utf8')
      if (totalChars + text.length > 64_000) {
        return
      }
      resources.push(`#### ${rel}\n${text}`)
      totalChars += text.length
    }
  }
  await visit(root)
  return resources
}

async function loadSkill(name, includeResources = false) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    return null
  }
  const filename = path.join(SKILLS_DIR, name, 'SKILL.md')
  try {
    const source = await readFile(filename, 'utf8')
    const match = source.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/)
    const skillBody = match?.[2] ?? source
    const resources = includeResources ? await readSkillTextResources(path.dirname(filename)) : []
    const content = resources.length
      ? `${skillBody}\n\n## Imported Skill resources\n\n${resources.join('\n\n')}`
      : skillBody
    const metadata = match?.[1] ?? ''
    const field = (key) => {
      const prefix = `${key}:`
      const line = metadata
        .split(String.fromCharCode(10))
        .find((entry) => entry.trimStart().startsWith(prefix))
      if (!line) {
        return undefined
      }
      let value = line.slice(line.indexOf(':') + 1).trim()
      if (
        value.length >= 2 &&
        (value[0] === '"' || value[0] === "'") &&
        value.at(-1) === value[0]
      ) {
        value = value.slice(1, -1)
      }
      return value
    }
    return {
      name: field('name') ?? name,
      description: field('description') ?? '',
      whenToUse: field('whenToUse'),
      content,
      source: 'user-dsh',
      provider: 'chat-server',
    }
  } catch {
    return null
  }
}

async function listSkills() {
  const { readdir } = await import('node:fs/promises')
  const entries = await readdir(SKILLS_DIR, { withFileTypes: true }).catch(() => [])
  const skills = []
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue
    }
    const skill = await loadSkill(entry.name)
    if (skill) {
      skills.push({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        invocation: { modelInvocable: true, userInvocable: true },
        source: skill.source,
        provider: skill.provider,
      })
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

app.get('/api/v1/skills', async () => listSkills())
app.get(
  '/api/v1/skills/:name',
  async (request, reply) =>
    (await loadSkill(request.params.name, true)) ?? errorResponse(reply, 404, 'Skill not found.')
)
app.get('/api/v1/dsh/skills', async () => listSkills())
app.get(
  '/api/v1/dsh/skills/:name',
  async (request, reply) =>
    (await loadSkill(request.params.name, true)) ?? errorResponse(reply, 404, 'Skill not found.')
)

function setSkillDirectoryName(source, name) {
  const lines = source.split(String.fromCharCode(10))
  const opening = lines[0]?.trim() === '---'
  if (opening) {
    const closing = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
    if (closing > 0) {
      const fields = lines.slice(1, closing).filter((line) => !line.trimStart().startsWith('name:'))
      fields.unshift(`name: ${name}`)
      return ['---', ...fields, '---', ...lines.slice(closing + 1)].join('\n')
    }
  }
  return `---\nname: ${name}\n---\n\n${source}`
}

app.post('/api/v1/skills/import', async (request, reply) => {
  const part = await request.file()
  if (!part) {
    return errorResponse(reply, 400, 'Choose a Skill folder to import.', 'skill_file_missing')
  }
  let stagingRoot
  const installed = []
  try {
    const archive = await part.toBuffer()
    const expectedEntries = inspectSkillArchive(archive)
    const expectedSizes = new Map(expectedEntries.map((entry) => [entry.name, entry.originalSize]))
    const unzipped = unzipSync(archive)
    const entries = []
    let extractedBytes = 0
    for (const [rawPath, data] of Object.entries(unzipped)) {
      if (rawPath.endsWith('/')) {
        continue
      }
      const name = normalizeSkillArchivePath(rawPath)
      const expectedSize = expectedSizes.get(name)
      if (!name || expectedSize === undefined || data.byteLength !== expectedSize) {
        throw new Error('Skill ZIP contents do not match its directory.')
      }
      extractedBytes += data.byteLength
      if (extractedBytes > MAX_SKILL_TOTAL_BYTES) {
        throw new Error('Skill ZIP expands beyond the 64 MB limit.')
      }
      entries.push({ name, data: Buffer.from(data) })
    }

    const manifestEntries = entries.filter(({ name }) => path.posix.basename(name) === 'SKILL.md')
    if (manifestEntries.length === 0) {
      return errorResponse(
        reply,
        400,
        'No SKILL.md file was found in the selected folder.',
        'skill_folder_missing_manifest'
      )
    }
    if (
      manifestEntries.length > 1 &&
      manifestEntries.some(({ name }) => path.posix.dirname(name) === '.')
    ) {
      return errorResponse(
        reply,
        400,
        'Place each SKILL.md in its own folder before importing.',
        'skill_folder_ambiguous'
      )
    }

    const plans = []
    const usedNames = new Set()
    for (let index = 0; index < manifestEntries.length; index += 1) {
      const manifestEntry = manifestEntries[index]
      const root =
        path.posix.dirname(manifestEntry.name) === '.' ? '' : path.posix.dirname(manifestEntry.name)
      const folderName = path.posix.basename(root || part.filename.replace(/\.zip$/i, ''))
      const parsed = skillMetadata(manifestEntry.data.toString('utf8'), folderName)
      const name = skillSlug(parsed.name) || skillSlug(folderName) || `skill-${index + 1}`
      if (usedNames.has(name)) {
        return errorResponse(reply, 409, `Duplicate Skill name: ${name}.`, 'skill_name_duplicate')
      }
      usedNames.add(name)
      const files = []
      for (const entry of entries) {
        if (root && !entry.name.startsWith(`${root}/`)) {
          continue
        }
        const relative = root ? entry.name.slice(root.length + 1) : entry.name
        if (!relative || relative.split('/').some((segment) => segment === '..')) {
          continue
        }
        files.push({
          relative,
          data:
            relative === 'SKILL.md'
              ? Buffer.from(setSkillDirectoryName(entry.data.toString('utf8'), name))
              : entry.data,
        })
      }
      if (!files.some((file) => file.relative === 'SKILL.md')) {
        continue
      }
      plans.push({ name, description: parsed.description, files })
    }
    if (plans.length === 0) {
      return errorResponse(reply, 400, 'No usable Skill folders were found.', 'skill_folder_empty')
    }

    for (const plan of plans) {
      try {
        await access(path.join(SKILLS_DIR, plan.name))
        return errorResponse(
          reply,
          409,
          `Skill "${plan.name}" already exists; remove it before re-importing.`,
          'skill_already_exists'
        )
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw error
        }
      }
    }

    stagingRoot = await mkdtemp(path.join(SKILLS_DIR, '.import-'))
    for (const plan of plans) {
      const skillDirectory = path.join(stagingRoot, plan.name)
      for (const file of plan.files) {
        const target = path.resolve(skillDirectory, ...file.relative.split('/'))
        if (!target.startsWith(`${path.resolve(skillDirectory)}${path.sep}`)) {
          throw new Error('Skill ZIP contains an unsafe relative path.')
        }
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, file.data, { mode: 0o600 })
      }
    }
    for (const plan of plans) {
      const destination = path.join(SKILLS_DIR, plan.name)
      await rename(path.join(stagingRoot, plan.name), destination)
      installed.push(destination)
    }
    return { ok: true, imported: plans.map(({ name, description }) => ({ name, description })) }
  } catch (error) {
    for (const directory of installed) {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
    request.log.warn({ err: error }, 'Skill folder import failed')
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Skill folder import failed.',
      'skill_folder_import_failed'
    )
  } finally {
    if (stagingRoot) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
    }
  }
})

app.post('/api/v1/skills', async (request, reply) => {
  const { name, description, whenToUse, content } = request.body ?? {}
  if (
    typeof name !== 'string' ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
    typeof content !== 'string' ||
    content.length > 250_000
  ) {
    return errorResponse(reply, 400, 'Skill name or content is invalid.')
  }
  const directory = path.join(SKILLS_DIR, name)
  await mkdir(directory, { recursive: true })
  const frontmatter = `---\nname: ${name}\ndescription: ${JSON.stringify(typeof description === 'string' ? description : '')}\n${typeof whenToUse === 'string' ? `whenToUse: ${JSON.stringify(whenToUse)}\n` : ''}---\n\n`
  await writeFile(path.join(directory, 'SKILL.md'), frontmatter + content, { mode: 0o600 })
  return { ok: true, name }
})

app.delete('/api/v1/skills/:name', async (request, reply) => {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(request.params.name)) {
    return errorResponse(reply, 400, 'Invalid skill name.')
  }
  const { rm } = await import('node:fs/promises')
  await rm(path.join(SKILLS_DIR, request.params.name), { recursive: true, force: true })
  return { ok: true }
})

app.post('/api/v1/mcp/servers', async (request, reply) => {
  try {
    const server = await saveMcpServer(request.chatUser.id, request.body)
    return { ok: true, server }
  } catch (error) {
    return errorResponse(
      reply,
      400,
      error instanceof Error ? error.message : 'Invalid MCP server configuration.'
    )
  }
})

app.get('/api/v1/mcp/servers', async (request) => listMcpServers(request.chatUser.id))

app.post('/api/v1/mcp/servers/:id/probe', async (request, reply) => {
  try {
    return await probeMcpServer(request.chatUser.id, request.params.id, request.raw.signal)
  } catch (error) {
    return errorResponse(reply, 502, error instanceof Error ? error.message : 'MCP probe failed.')
  }
})

app.get('/api/v1/mcp/tools', async (request, reply) => {
  try {
    return await listMcpTools(request.chatUser.id, true)
  } catch (error) {
    return errorResponse(
      reply,
      502,
      error instanceof Error ? error.message : 'MCP tool discovery failed.'
    )
  }
})

app.post('/api/v1/mcp/tools/call', async (request, reply) => {
  try {
    return await callMcpTool(
      request.chatUser.id,
      request.body?.qualifiedName,
      request.body?.args ?? {},
      request.raw.signal
    )
  } catch (error) {
    return errorResponse(
      reply,
      502,
      error instanceof Error ? error.message : 'MCP tool call failed.'
    )
  }
})

app.patch('/api/v1/mcp/servers/:id', async (request, reply) => {
  if (typeof request.body?.enabled !== 'boolean') {
    return errorResponse(reply, 400, 'enabled must be boolean.')
  }
  const { rowCount } = await pool.query(
    'UPDATE mcp_servers SET enabled=$3,updated_at=now() WHERE user_id=$1 AND server_id=$2',
    [request.chatUser.id, request.params.id, request.body.enabled]
  )
  return rowCount
    ? { ok: true, enabled: request.body.enabled }
    : errorResponse(reply, 404, 'MCP server not found.')
})

app.delete('/api/v1/mcp/servers/:id', async (request, reply) => {
  const removed = await deleteMcpServer(request.chatUser.id, request.params.id)
  return removed ? { ok: true } : errorResponse(reply, 404, 'MCP server not found.')
})

app.get('/api/v1/metrics/sessions/:sessionId/summary', async (request) =>
  getSessionMetrics(request.chatUser.id, request.params.sessionId)
)

app.post('/api/v1/tools/asr', async (request, reply) => {
  const apiKey = await getDeepSeekApiKey(request.chatUser.id)
  if (!apiKey) {
    return errorResponse(reply, 400, 'Configure a DeepSeek API Key first.')
  }
  const part = await request.file()
  if (!part) {
    return errorResponse(reply, 400, 'No audio file was uploaded.')
  }
  return transcribeDeepSeek(
    apiKey,
    { buffer: await part.toBuffer(), filename: part.filename, mimetype: part.mimetype },
    request.raw.signal
  )
})

app.post('/api/v1/tools/tts', async (request, reply) => {
  const apiKey = await getDeepSeekApiKey(request.chatUser.id)
  if (!apiKey) {
    return errorResponse(reply, 400, 'Configure a DeepSeek API Key first.')
  }
  const stream = await synthesizeDeepSeek(apiKey, request.body, request.raw.signal)
  reply.type('application/octet-stream').header('cache-control', 'no-store')
  return reply.send(Readable.fromWeb(stream))
})

const distDir = path.join(ROOT, 'dist')
await mkdir(distDir, { recursive: true })
// 构建产物带内容哈希，可以长期强缓存并直接下发预压缩版本；index.html 仍需每次协商，
// 以免升级后拿到旧的外壳。
await app.register(fastifyStatic, {
  root: path.join(distDir, 'static'),
  prefix: '/static/',
  decorateReply: false,
  wildcard: true,
  immutable: true,
  maxAge: '365d',
  preCompressed: true,
})
await app.register(fastifyStatic, {
  root: distDir,
  prefix: '/',
  decorateReply: false,
  wildcard: true,
})
app.setNotFoundHandler(async (request, reply) => {
  if (request.url.startsWith('/api/')) {
    return errorResponse(reply, 404, 'API route not found.')
  }
  if (request.method === 'GET' && request.headers.accept?.includes('text/html')) {
    try {
      return reply.type('text/html').send(await readFile(path.join(distDir, 'index.html')))
    } catch {
      /* Build frontend first. */
    }
  }
  return errorResponse(reply, 404, 'Not found.')
})

const port = Number(process.env.PORT ?? 3000)
const host = process.env.HOST ?? '0.0.0.0'
await app.listen({ port, host })

/** 停止接收请求，等待在途请求结束，再 checkpoint WAL；超过 10 秒强制退出。 */
const shutdown = async (signal) => {
  app.log.info({ signal }, 'shutting down')
  const force = setTimeout(() => process.exit(1), 10_000)
  force.unref()
  try {
    await app.close()
    checkpointAndCloseDatabase()
  } catch (error) {
    app.log.error({ err: error }, 'shutdown failed')
  } finally {
    clearTimeout(force)
    process.exit(0)
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'))
process.once('SIGINT', () => void shutdown('SIGINT'))
