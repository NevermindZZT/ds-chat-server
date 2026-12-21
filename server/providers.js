import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { pool } from './db.js'
import { MODELS, contextWindowFor, findModel } from './models.js'
import { decryptSecret, encryptSecret, getDeepSeekApiKey } from './security.js'
import { getSearchAvailability } from './search/index.js'

/** 供应商协议：OpenAI Chat Completions / OpenAI Responses / Anthropic Messages */
export const PROVIDER_KINDS = ['openai-chat', 'openai-responses', 'anthropic']
export const REASONING_LEVELS = ['off', 'low', 'high', 'max']
export const SEARCH_MODES = ['client', 'none']
export const DOCUMENT_MODES = ['auto', 'text', 'images', 'retrieval', 'none']

const PROVIDER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const MODEL_ID = /^[\w.:/-]{1,128}$/
const MAX_MODELS = 50
const UPLOAD_DIR = path.resolve(process.env.DATA_DIR ?? '.data', 'uploads')

/** 云厂商元数据地址：即使允许内网也绝不访问 */
const METADATA_ADDRESSES = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
])

const isIPv4 = (value) => isIP(value) === 4
const isIPv6 = (value) => isIP(value) === 6

const ipv4Parts = (address) => address.split('.').map((part) => Number(part))

const isPrivateIPv4 = (address) => {
  const [a, b] = ipv4Parts(address)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

const isPrivateIPv6 = (address) => {
  const normalized = address.toLowerCase()
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized)
  if (mapped) {
    return isPrivateIPv4(mapped[1])
  }
  return (
    normalized === '::' ||
    normalized === '::1' ||
    normalized.startsWith('fc') ||
    normalized.startsWith('fd') ||
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb') ||
    normalized.startsWith('ff')
  )
}

export const isMetadataAddress = (address) =>
  METADATA_ADDRESSES.has(address.toLowerCase())

const isBlockedAddress = (address, allowPrivateNetwork) => {
  if (isMetadataAddress(address)) {
    return true
  }
  if (isIPv4(address)) {
    return !allowPrivateNetwork && isPrivateIPv4(address)
  }
  if (isIPv6(address)) {
    return !allowPrivateNetwork && isPrivateIPv6(address)
  }
  return true
}

/**
 * 校验供应商地址：只接受 http(s)、禁止 URL 内嵌凭据；默认拒绝回环/内网/链路本地地址。
 * 保存和每次请求前都会执行，降低 DNS 重绑定风险。
 */
export async function assertSafeBaseUrl(raw, allowPrivateNetwork = false) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Enter a base URL.')
  }
  let url
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('Enter a valid base URL.')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The base URL must use http or https.')
  }
  if (url.username || url.password) {
    throw new Error('Do not put credentials in the base URL.')
  }
  if (url.protocol === 'http:' && !allowPrivateNetwork) {
    throw new Error('Use HTTPS, or enable private network access for local endpoints.')
  }

  const host = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = []
  if (isIP(host)) {
    addresses.push(host)
  } else {
    try {
      const resolved = await lookup(host, { all: true })
      for (const item of resolved) {
        addresses.push(item.address)
      }
    } catch {
      throw new Error(`Unable to resolve ${host}.`)
    }
  }
  if (addresses.length === 0) {
    throw new Error(`Unable to resolve ${host}.`)
  }
  if (addresses.some((address) => isBlockedAddress(address, allowPrivateNetwork))) {
    throw new Error(
      allowPrivateNetwork
        ? 'This address is not allowed (link-local and metadata addresses are blocked).'
        : 'Private network addresses are blocked. Enable private network access for local endpoints.'
    )
  }
  return url
}

const normalizeDocumentMode = (value) =>
  DOCUMENT_MODES.includes(value) ? value : 'auto'

const normalizeModel = (value, kind) => {
  if (!value || typeof value !== 'object') {
    throw new Error('Each model must be an object.')
  }
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  if (!MODEL_ID.test(id)) {
    throw new Error('Model IDs may contain letters, numbers, and . _ : / - only.')
  }
  const reasoning = Array.isArray(value.reasoning)
    ? REASONING_LEVELS.filter((level) => value.reasoning.includes(level))
    : REASONING_LEVELS
  return {
    id,
    name:
      typeof value.name === 'string' && value.name.trim()
        ? value.name.trim().slice(0, 80)
        : id,
    contextWindow: clampInt(value.contextWindow, 1024, 2_000_000, 128_000),
    maxTokens: clampInt(value.maxTokens, 1, 1_000_000, 8192),
    vision: value.vision === true,
    // 原生文件块只由 Responses / Anthropic 协议直接支持；其余模型走服务端文档预处理。
    nativeDocuments:
      kind !== 'openai-chat' && (value.nativeDocuments === true || value.documents === true),
    documentMode: normalizeDocumentMode(value.documentMode),
    reasoning: reasoning.length > 0 ? reasoning : ['off'],
    search: SEARCH_MODES.includes(value.search) ? value.search : 'client',
    prefix: kind === 'anthropic' && value.prefix === true,
  }
}

const clampInt = (value, minimum, maximum, fallback) =>
  Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback

const normalizeModels = (models, kind) => {
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error('Add at least one model.')
  }
  if (models.length > MAX_MODELS) {
    throw new Error(`A provider can expose at most ${MAX_MODELS} models.`)
  }
  const normalized = models.map((model) => normalizeModel(model, kind))
  const seen = new Set()
  for (const model of normalized) {
    if (seen.has(model.id)) {
      throw new Error(`Duplicate model ID: ${model.id}`)
    }
    seen.add(model.id)
  }
  return normalized
}

const slugify = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)

export async function listProviders(userId) {
  const { rows } = await pool.query(
    'SELECT provider_id,name,kind,base_url,allow_private_network,models,updated_at FROM model_providers WHERE user_id=$1 ORDER BY created_at',
    [userId]
  )
  return rows.map((row) => ({
    id: row.provider_id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    allowPrivateNetwork: Number(row.allow_private_network) === 1,
    models: parseModels(row.models, row.kind),
    updatedAt: row.updated_at,
  }))
}

const parseModels = (value, kind) => {
  try {
    const parsed = JSON.parse(typeof value === 'string' ? value : '[]')
    return Array.isArray(parsed) ? parsed.map((model) => normalizeModel(model, kind)) : []
  } catch {
    return []
  }
}

export async function getProvider(userId, providerId) {
  const { rows } = await pool.query(
    'SELECT provider_id,name,kind,base_url,encrypted_api_key,allow_private_network,models FROM model_providers WHERE user_id=$1 AND provider_id=$2',
    [userId, providerId]
  )
  const row = rows[0]
  if (!row) {
    return null
  }
  return {
    id: row.provider_id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    allowPrivateNetwork: Number(row.allow_private_network) === 1,
    models: parseModels(row.models, row.kind),
    apiKey: await decryptSecret(row.encrypted_api_key),
  }
}

export async function saveProvider(userId, input, providerId = null) {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid provider payload.')
  }
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 64) : ''
  if (name.length < 2) {
    throw new Error('Enter a provider name.')
  }
  if (!PROVIDER_KINDS.includes(input.kind)) {
    throw new Error('Choose a supported protocol.')
  }
  const allowPrivateNetwork = input.allowPrivateNetwork === true
  const baseUrl = (await assertSafeBaseUrl(input.baseUrl, allowPrivateNetwork)).toString()
  const models = normalizeModels(input.models, input.kind)
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (!providerId && apiKey.length < 8) {
    throw new Error('Enter an API key.')
  }
  if (apiKey.length > 2048) {
    throw new Error('The API key is too long.')
  }

  if (!providerId) {
    let id = PROVIDER_ID.test(input.id ?? '') ? input.id : slugify(name)
    if (!PROVIDER_ID.test(id)) {
      id = `provider-${randomUUID().slice(0, 8)}`
    }
    const existing = await getProvider(userId, id)
    if (existing) {
      throw new Error('A provider with this ID already exists.')
    }
    await pool.query(
      `INSERT INTO model_providers(user_id,provider_id,name,kind,base_url,encrypted_api_key,allow_private_network,models)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        userId,
        id,
        name,
        input.kind,
        baseUrl,
        await encryptSecret(apiKey),
        allowPrivateNetwork ? 1 : 0,
        JSON.stringify(models),
      ]
    )
    return { id }
  }

  const existing = await getProvider(userId, providerId)
  if (!existing) {
    throw new Error('Provider not found.')
  }
  await pool.query(
    `UPDATE model_providers SET name=$3,kind=$4,base_url=$5,
       encrypted_api_key=CASE WHEN $6='' THEN encrypted_api_key ELSE $6 END,
       allow_private_network=$7,models=$8,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE user_id=$1 AND provider_id=$2`,
    [
      userId,
      providerId,
      name,
      input.kind,
      baseUrl,
      apiKey ? await encryptSecret(apiKey) : '',
      allowPrivateNetwork ? 1 : 0,
      JSON.stringify(models),
    ]
  )
  return { id: providerId }
}

export async function deleteProvider(userId, providerId) {
  const { rowCount } = await pool.query(
    'DELETE FROM model_providers WHERE user_id=$1 AND provider_id=$2',
    [userId, providerId]
  )
  return rowCount > 0
}

/**
 * 解析请求里的模型引用：内置 DeepSeek 直接用裸 ID，自定义供应商用 `provider/model`。
 * 返回 null 表示模型不存在或供应商已被删除。
 */
export async function resolveModelConfig(userId, reference) {
  if (typeof reference !== 'string' || !reference) {
    return null
  }
  const builtin = findModel(reference)
  if (builtin) {
    return {
      kind: 'deepseek',
      providerId: 'deepseek',
      providerName: 'DeepSeek',
      reference,
      model: {
        id: builtin.id,
        name: builtin.name,
        contextWindow: contextWindowFor(builtin.id),
        maxTokens: builtin.maxTokens,
        vision: builtin.vision,
        nativeDocuments: true,
        documentMode: 'auto',
        reasoning: builtin.reasoning,
        search: 'server',
        prefix: true,
      },
      apiKey: await getDeepSeekApiKey(userId),
    }
  }
  const separator = reference.indexOf('/')
  if (separator <= 0 || separator === reference.length - 1) {
    return null
  }
  const providerId = reference.slice(0, separator)
  const modelId = reference.slice(separator + 1)
  const provider = await getProvider(userId, providerId)
  if (!provider) {
    return null
  }
  const model = provider.models.find((item) => item.id === modelId)
  if (!model) {
    return null
  }
  return {
    kind: provider.kind,
    providerId,
    providerName: provider.name,
    reference,
    provider,
    model,
    apiKey: provider.apiKey,
  }
}

/** 聚合目录：内置 DeepSeek + 全部自定义供应商模型 */
export async function listAvailableModels(userId) {
  const availability = await getSearchAvailability(userId)
  const deepseekConfigured = Boolean(await getDeepSeekApiKey(userId))
  const builtin = MODELS.map((model) => ({
    id: model.id,
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    name: model.name,
    available: deepseekConfigured,
    contextWindow: contextWindowFor(model.id),
    maxTokens: model.maxTokens,
    vision: model.vision,
    nativeDocuments: true,
    documentMode: 'auto',
    reasoning: model.reasoning,
    search: 'server',
    prefix: true,
    builtin: true,
  }))
  const providers = await listProviders(userId)
  const custom = providers.flatMap((provider) =>
    provider.models.map((model) => ({
      id: `${provider.id}/${model.id}`,
      providerId: provider.id,
      providerName: provider.name,
      name: model.name,
      available: true,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      vision: model.vision,
      nativeDocuments: model.nativeDocuments,
      documentMode: model.documentMode,
      reasoning: model.reasoning,
      search: model.search,
      prefix: model.prefix,
      builtin: false,
    }))
  )
  return {
    models: [...builtin, ...custom],
    searchAvailable: availability.available,
    searchBackend: availability.backend,
  }
}

/**
 * 读取附件原件：自定义供应商需要把 file_id 转成 base64。
 * 客户端上传时用本地 `local_<attachmentId>` 占位；已有 DeepSeek file_id 时按它反查。
 */
export async function loadAttachment(userId, fileId) {
  if (typeof fileId !== 'string' || !fileId) {
    return null
  }
  const localId = fileId.startsWith('local_') ? fileId.slice(6) : null
  const { rows } = localId
    ? await pool.query(
        'SELECT attachment_id,filename,media_type,storage_key FROM attachments WHERE user_id=$1 AND attachment_id=$2',
        [userId, localId]
      )
    : await pool.query(
        'SELECT attachment_id,filename,media_type,storage_key FROM attachments WHERE user_id=$1 AND provider_file_id=$2',
        [userId, fileId]
      )
  const row = rows[0]
  if (!row) {
    return null
  }
  const target = path.join(UPLOAD_DIR, path.basename(row.storage_key))
  try {
    return {
      buffer: await readFile(target),
      attachmentId: row.attachment_id,
      filename: row.filename,
      mediaType: row.media_type || 'application/octet-stream',
    }
  } catch {
    return null
  }
}


const firstPositiveInt = (...values) => {
  for (const value of values) {
    const number = Number(value)
    if (Number.isInteger(number) && number > 0) {
      return number
    }
  }
  return null
}

const includesModality = (value, modality) =>
  Array.isArray(value) && value.some((item) => String(item).toLowerCase() === modality)

/**
 * 把上游 /models 条目归一化为可编辑的模型建议。
 * 不同网关暴露的元数据差异很大：能读到的上下文、输出上限、图片/文档能力直接用，
 * 读不到的按协议给安全默认值，用户仍可在设置里调整。
 */
const providerModelSuggestion = (item, kind) => {
  if (!item || typeof item !== 'object') {
    return null
  }
  const id = typeof item.id === 'string' ? item.id.trim() : ''
  if (!MODEL_ID.test(id)) {
    return null
  }
  const modalities = item.architecture?.input_modalities ?? item.input_modalities
  const capabilities = item.capabilities ?? {}
  const contextWindow = clampInt(
    firstPositiveInt(
      item.context_length,
      item.context_window,
      item.max_context_length,
      item.max_input_tokens,
      item.top_provider?.context_length,
      item.limits?.context_window
    ),
    1024,
    2_000_000,
    128_000
  )
  const maxTokens = clampInt(
    firstPositiveInt(
      item.max_completion_tokens,
      item.max_output_tokens,
      item.top_provider?.max_completion_tokens,
      item.limits?.max_output_tokens
    ),
    1,
    1_000_000,
    Math.min(8192, contextWindow)
  )
  const vision =
    capabilities.vision === true ||
    item.supports_vision === true ||
    includesModality(modalities, 'image')
  const nativeDocuments =
    kind !== 'openai-chat' &&
    (capabilities.documents === true ||
      includesModality(modalities, 'file') ||
      includesModality(modalities, 'pdf'))
  const reasoning =
    capabilities.reasoning === false || capabilities.thinking === false
      ? ['off']
      : ['off', 'low', 'high', 'max']
  return {
    id,
    name:
      (typeof item.display_name === 'string' && item.display_name.trim()) ||
      (typeof item.name === 'string' && item.name.trim()) ||
      id,
    contextWindow,
    maxTokens,
    vision,
    nativeDocuments,
    documentMode: 'auto',
    reasoning,
    search: 'client',
    prefix: kind === 'anthropic',
  }
}

/** 明显非对话用途的模型（向量、语音、审核、图像生成等）不进入聊天模型目录 */
const NON_CHAT_MODEL =
  /(^|[-_/.:\s])(embedding|embed|tts|whisper|transcrib\w*|moderation|rerank\w*|dall-e|imagen|image|audio|speech|voice|realtime|diffusion|ocr)([-_/.:\s]|$)/i

const modelsEndpoint = (baseUrl) => {
  const base = normalizeBaseUrl(baseUrl)
  return new URL(`${base.endsWith('/v1') ? base : `${base}/v1`}/models`)
}

/**
 * 从上游拉取模型目录。仅接受经过 SSRF 校验的地址，拒绝重定向。
 * 支持 Anthropic 的 after_id 分页；其他兼容网关忽略该参数。
 */
export async function fetchProviderModels({ baseUrl, kind, apiKey, allowPrivateNetwork }) {
  if (!PROVIDER_KINDS.includes(kind)) {
    throw new Error('Choose a supported protocol.')
  }
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new Error('Enter an API key first.')
  }
  await assertSafeBaseUrl(baseUrl, allowPrivateNetwork)
  const headers =
    kind === 'anthropic'
      ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { Authorization: `Bearer ${apiKey}` }
  const collected = []
  let afterId = null
  for (let page = 0; page < 5; page += 1) {
    const url = modelsEndpoint(baseUrl)
    url.searchParams.set('limit', '1000')
    if (afterId) {
      url.searchParams.set('after_id', afterId)
    }
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(20_000),
      redirect: 'error',
    })
    if (!response.ok) {
      const text = (await response.text().catch(() => '')).slice(0, 500)
      if (response.status === 404 || response.status === 405) {
        throw new Error('This endpoint does not expose a model list.')
      }
      throw new Error(text || `Provider returned ${response.status}.`)
    }
    const body = await response.json().catch(() => null)
    const items = Array.isArray(body)
      ? body
      : Array.isArray(body?.data)
        ? body.data
        : Array.isArray(body?.models)
          ? body.models
          : []
    collected.push(...items)
    if (body?.has_more !== true || typeof body?.last_id !== 'string' || !body.last_id) {
      break
    }
    afterId = body.last_id
  }
  const seen = new Set()
  const models = []
  let skipped = 0
  for (const item of collected) {
    const model = providerModelSuggestion(item, kind)
    if (!model || seen.has(model.id)) {
      continue
    }
    seen.add(model.id)
    if (NON_CHAT_MODEL.test(model.id) || NON_CHAT_MODEL.test(model.name)) {
      skipped += 1
      continue
    }
    models.push(model)
    if (models.length >= 200) {
      break
    }
  }
  if (models.length === 0) {
    throw new Error('The provider returned no usable chat models.')
  }
  return { models, skipped, truncated: models.length >= 200 }
}

/** 供应商连通性测试：优先请求 /models，404 时只确认密钥格式可用 */

export async function testProvider(provider) {
  const base = normalizeBaseUrl(provider.baseUrl)
  const endpoint = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`
  const headers =
    provider.kind === 'anthropic'
      ? { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' }
      : { Authorization: `Bearer ${provider.apiKey}` }
  await assertSafeBaseUrl(provider.baseUrl, provider.allowPrivateNetwork)
  const response = await fetch(endpoint, {
    headers,
    signal: AbortSignal.timeout(15_000),
    // 供应商端点不应重定向到内网地址；重定向直接报错。
    redirect: 'error',
  })
  if (response.ok) {
    const body = await response.json().catch(() => null)
    const models = Array.isArray(body?.data)
      ? body.data.map((item) => item?.id).filter((id) => typeof id === 'string')
      : []
    return { ok: true, models }
  }
  const text = await response.text().catch(() => '')
  if (response.status === 404 || response.status === 405) {
    return { ok: true, models: [] }
  }
  throw new Error(text.slice(0, 500) || `Provider returned ${response.status}`)
}

/** 允许用户填 `https://host/v1`，也允许只填 `https://host` */
export function normalizeBaseUrl(raw) {
  const url = new URL(raw)
  const pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = pathname || ''
  return url.toString().replace(/\/+$/, '')
}

export function apiEndpoint(baseUrl, kind) {
  const base = normalizeBaseUrl(baseUrl)
  const suffix =
    kind === 'openai-chat'
      ? '/chat/completions'
      : kind === 'openai-responses'
        ? '/responses'
        : '/messages'
  return base.endsWith('/v1') ? `${base}${suffix}` : `${base}/v1${suffix}`
}
