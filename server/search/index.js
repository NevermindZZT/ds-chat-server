import { pool } from '../db.js'
import { decryptSecret, encryptSecret, getDeepSeekApiKey } from '../security.js'
import { createDeepSeekSearch } from './deepseek.js'
import { createTavilySearch } from './tavily.js'

const SETTING_KEY = 'searchSettings'
export const SEARCH_BACKENDS = ['auto', 'deepseek', 'tavily']
export const SEARCH_DEPTHS = ['basic', 'advanced']

const envTavilyKey = () => {
  const value = process.env.TAVILY_API_KEY?.trim()
  return value || null
}

const readStored = async (userId) => {
  const { rows } = await pool.query(
    'SELECT encrypted_value FROM user_settings WHERE user_id=$1 AND setting_key=$2',
    [userId, SETTING_KEY]
  )
  if (!rows[0]) {
    return {}
  }
  try {
    const value = JSON.parse(await decryptSecret(rows[0].encrypted_value))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/** 内部状态包含解密后的 Key，禁止直接返回给浏览器。 */
export const loadSearchState = async (userId) => {
  const stored = await readStored(userId)
  const deepseekKey = await getDeepSeekApiKey(userId)
  const storedTavilyKey =
    typeof stored.tavilyApiKey === 'string' ? stored.tavilyApiKey.trim() : ''
  const envKey = envTavilyKey()
  const tavilyKey = storedTavilyKey || envKey
  const backend = SEARCH_BACKENDS.includes(stored.backend) ? stored.backend : 'auto'
  const depth = stored.depth === 'advanced' ? 'advanced' : 'basic'
  const chinesePriority = stored.chinesePriority !== false

  let activeBackend = backend
  if (backend === 'auto') {
    activeBackend = deepseekKey ? 'deepseek' : tavilyKey ? 'tavily' : null
  } else if (backend === 'deepseek' && !deepseekKey) {
    activeBackend = null
  } else if (backend === 'tavily' && !tavilyKey) {
    activeBackend = null
  }

  return {
    backend,
    depth,
    chinesePriority,
    deepseekKey,
    tavilyKey,
    activeBackend,
    tavilyFromEnv: !storedTavilyKey && Boolean(envKey),
  }
}

/** 浏览器可见的搜索配置；Key 只暴露是否已配置。 */
export const getSearchConfig = async (userId) => {
  const state = await loadSearchState(userId)
  return {
    backend: state.backend,
    depth: state.depth,
    chinesePriority: state.chinesePriority,
    deepseekConfigured: Boolean(state.deepseekKey),
    tavilyConfigured: Boolean(state.tavilyKey),
    tavilyFromEnv: state.tavilyFromEnv,
    activeBackend: state.activeBackend,
  }
}

export const saveSearchSettings = async (userId, input) => {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid search settings.')
  }
  if (!SEARCH_BACKENDS.includes(input.backend)) {
    throw new Error('Choose a supported search backend.')
  }
  if (!SEARCH_DEPTHS.includes(input.depth)) {
    throw new Error('Choose a supported search depth.')
  }
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (apiKey && (apiKey.length < 8 || apiKey.length > 512)) {
    throw new Error('Enter a valid Tavily API key.')
  }
  const clearKey = input.clearTavilyKey === true
  const current = await readStored(userId)
  const next = {
    backend: input.backend,
    depth: input.depth,
    chinesePriority: input.chinesePriority !== false,
  }
  if (!clearKey) {
    const key = apiKey || (typeof current.tavilyApiKey === 'string' ? current.tavilyApiKey : '')
    if (key) {
      next.tavilyApiKey = key
    }
  }
  const encrypted = await encryptSecret(JSON.stringify(next))
  await pool.query(
    `INSERT INTO user_settings(user_id,setting_key,encrypted_value) VALUES($1,$2,$3)
     ON CONFLICT(user_id,setting_key) DO UPDATE SET encrypted_value=EXCLUDED.encrypted_value,updated_at=now()`,
    [userId, SETTING_KEY, encrypted]
  )
  return getSearchConfig(userId)
}

/** Tavily 的 /usage 不消耗搜索额度，适合做连接测试。 */
export const testTavilyConnection = async (userId, overrideKey) => {
  const state = await loadSearchState(userId)
  const key =
    typeof overrideKey === 'string' && overrideKey.trim()
      ? overrideKey.trim()
      : state.tavilyKey
  if (!key) {
    throw new Error('Enter a Tavily API key first.')
  }
  return createTavilySearch(key, state).test()
}

/** 为自定义模型解析当前生效的搜索后端；DeepSeek 原生模型不使用它。 */
export const resolveSearchBackend = async (userId) => {
  const state = await loadSearchState(userId)
  if (!state.activeBackend) {
    return null
  }
  return state.activeBackend === 'deepseek'
    ? createDeepSeekSearch(state.deepseekKey)
    : createTavilySearch(state.tavilyKey, state)
}

/** 真实执行一次搜索，用于确认当前保存的后端和 Key 可用（会消耗一次额度）。 */
export const probeSearchBackend = async (userId) => {
  const backend = await resolveSearchBackend(userId)
  if (!backend) {
    throw new Error('No search backend is configured. Save a DeepSeek or Tavily key first.')
  }
  const query = 'DeepSeek 官方网站'
  const { results, credits } = await backend.search(query, { count: 3 })
  return {
    backend: backend.id,
    query,
    count: results.length,
    credits: credits ?? null,
    results: results.slice(0, 3).map((item) => ({ title: item.title, url: item.url })),
  }
}

export const getSearchAvailability = async (userId) => {
  const state = await loadSearchState(userId)
  return {
    available: Boolean(state.activeBackend),
    backend: state.activeBackend,
  }
}
