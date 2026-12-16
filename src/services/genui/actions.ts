import { translate } from '../../i18n/index.js'

const ACTION_PREFIX = '[genui-action]'

export type ParsedGenuiAction = {
  action: string
  payload: unknown
}

/** 把界面动作转成对模型可识别的用户消息；格式与 DSH GenUI 动作协议保持一致。 */
export const createGenuiActionMessage = (
  action: string,
  payload: Record<string, unknown>
): string => {
  const payloadText =
    Object.keys(payload).length > 0
      ? translate('genuiActionPayload', { json: JSON.stringify(payload) })
      : ''
  return translate('genuiActionPrompt', { action, payload: payloadText })
}

/** 识别由界面动作生成的用户消息，供聊天列表展示紧凑样式。 */
export const parseGenuiActionMessage = (content: string): ParsedGenuiAction | null => {
  if (!content.startsWith(ACTION_PREFIX)) {
    return null
  }
  const actionMatch =
    /^\[genui-action\]\s*(.+?)(?:\.\s|。)/.exec(content) ??
    /^\[genui-action\]\s*(\S+)/.exec(content)
  if (!actionMatch) {
    return null
  }
  const payloadMatch = /(?:组件数据|Component data):\s*([\s\S]*)$/.exec(content)
  let payload: unknown
  if (payloadMatch) {
    try {
      payload = JSON.parse(payloadMatch[1])
    } catch {
      payload = undefined
    }
  }
  return { action: actionMatch[1].trim(), payload }
}
