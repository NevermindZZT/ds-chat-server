import { getSetting, setSetting } from './db.js'
import { decryptSecret, encryptSecret } from './security.js'
import {
  REQUEST_RETRY_DEFAULT,
  REQUEST_RETRY_MAX,
  REQUEST_RETRY_MIN,
  normalizeRequestRetries,
} from './upstream-retry.js'

const SETTING_KEY = 'requestRetries'

export async function readRequestRetries(userId) {
  const encrypted = await getSetting(userId, SETTING_KEY)
  if (!encrypted) {
    return REQUEST_RETRY_DEFAULT
  }
  try {
    const value = JSON.parse(await decryptSecret(encrypted))
    return normalizeRequestRetries(value?.retries) ?? REQUEST_RETRY_DEFAULT
  } catch {
    return REQUEST_RETRY_DEFAULT
  }
}

export async function saveRequestRetries(userId, value) {
  const retries = normalizeRequestRetries(value)
  if (retries === null) {
    throw new Error(
      `Request retries must be an integer between ${REQUEST_RETRY_MIN} and ${REQUEST_RETRY_MAX}.`
    )
  }
  await setSetting(userId, SETTING_KEY, await encryptSecret(JSON.stringify({ retries })))
  return retries
}

