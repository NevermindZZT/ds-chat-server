import { getSetting, setSetting } from './db.js'
import { decryptSecret, encryptSecret } from './security.js'

/** 单次回答可执行的工具轮次：每轮可包含多个调用，账号设置优先于部署默认值。 */
export const TOOL_ROUNDS_MIN = 1
export const TOOL_ROUNDS_MAX = 40
export const TOOL_ROUNDS_DEFAULT = 16

const clampRounds = (value) =>
  Number.isInteger(value) && value >= TOOL_ROUNDS_MIN && value <= TOOL_ROUNDS_MAX ? value : null

/** 部署默认值：MAX_TOOL_ROUNDS 环境变量，非法或缺失时用 16。 */
export const defaultToolRounds = () => clampRounds(Number(process.env.MAX_TOOL_ROUNDS)) ?? TOOL_ROUNDS_DEFAULT

export const normalizeToolRounds = clampRounds

export async function readToolRounds(userId) {
  const encrypted = await getSetting(userId, 'toolRounds')
  if (!encrypted) {
    return defaultToolRounds()
  }
  try {
    const value = JSON.parse(await decryptSecret(encrypted))
    return clampRounds(value?.rounds) ?? defaultToolRounds()
  } catch {
    return defaultToolRounds()
  }
}

export async function saveToolRounds(userId, value) {
  const rounds = clampRounds(value)
  if (rounds === null) {
    throw new Error(`Tool rounds must be an integer between ${TOOL_ROUNDS_MIN} and ${TOOL_ROUNDS_MAX}.`)
  }
  await setSetting(userId, 'toolRounds', await encryptSecret(JSON.stringify({ rounds })))
  return rounds
}
