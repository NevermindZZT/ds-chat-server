import { getSetting, setSetting } from './db.js'
import { decryptSecret, encryptSecret } from './security.js'

const SETTING_KEY = 'uiPreferences'
const MODEL_RE = /^[\w.:/-]{1,160}$/
const EFFORTS = new Set(['off', 'low', 'high', 'max'])
const VOICES = new Set(['stella', 'tide'])
const CONTENT_WIDTHS = new Set(['auto', 'compact', 'standard', 'wide', 'xwide', 'full'])

const sanitizeLocation = (value) => {
  if (value === null) {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const region = typeof value.region === 'string' ? value.region.trim().toUpperCase() : ''
  if (!/^[A-Z]{2}$/.test(region)) {
    return undefined
  }
  const location = { region }
  for (const key of ['province', 'city']) {
    if (value[key] === undefined) {
      continue
    }
    if (typeof value[key] !== 'string' || !/^[A-Za-z0-9-]{1,20}$/.test(value[key])) {
      return undefined
    }
    location[key] = value[key]
  }
  return location
}

const sanitizePreferences = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  const preferences = {}
  if (typeof value.model === 'string' && MODEL_RE.test(value.model)) {
    preferences.model = value.model
  }
  if (EFFORTS.has(value.effort)) {
    preferences.effort = value.effort
  }
  if (VOICES.has(value.ttsVoice)) {
    preferences.ttsVoice = value.ttsVoice
  }
  if (typeof value.search === 'boolean') {
    preferences.search = value.search
  }
  if (typeof value.genui === 'boolean') {
    preferences.genui = value.genui
  }
  if (CONTENT_WIDTHS.has(value.contentWidth)) {
    preferences.contentWidth = value.contentWidth
  }
  if (value.location === null) {
    preferences.location = null
  } else if (value.location !== undefined) {
    const location = sanitizeLocation(value.location)
    if (location !== undefined) {
      preferences.location = location
    }
  }
  return preferences
}

export const readPreferences = async (userId) => {
  const encrypted = await getSetting(userId, SETTING_KEY)
  if (!encrypted) {
    return {}
  }
  try {
    return sanitizePreferences(JSON.parse(await decryptSecret(encrypted)))
  } catch {
    return {}
  }
}

export const updatePreferences = async (userId, input) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Invalid preferences.')
  }
  const next = { ...(await readPreferences(userId)) }
  if ('model' in input) {
    if (typeof input.model !== 'string' || !MODEL_RE.test(input.model)) {
      throw new Error('Invalid model preference.')
    }
    next.model = input.model
  }
  if ('effort' in input) {
    if (!EFFORTS.has(input.effort)) {
      throw new Error('Invalid reasoning effort preference.')
    }
    next.effort = input.effort
  }
  if ('ttsVoice' in input) {
    if (!VOICES.has(input.ttsVoice)) {
      throw new Error('Invalid voice preference.')
    }
    next.ttsVoice = input.ttsVoice
  }
  if ('search' in input) {
    if (typeof input.search !== 'boolean') {
      throw new Error('Invalid search preference.')
    }
    next.search = input.search
  }
  if ('genui' in input) {
    if (typeof input.genui !== 'boolean') {
      throw new Error('Invalid GenUI preference.')
    }
    next.genui = input.genui
  }
  if ('contentWidth' in input) {
    if (!CONTENT_WIDTHS.has(input.contentWidth)) {
      throw new Error('Invalid content width preference.')
    }
    next.contentWidth = input.contentWidth
  }
  if ('location' in input) {
    const location = sanitizeLocation(input.location)
    if (location === undefined) {
      throw new Error('Invalid location preference.')
    }
    next.location = location
  }
  await setSetting(userId, SETTING_KEY, await encryptSecret(JSON.stringify(next)))
  return next
}
