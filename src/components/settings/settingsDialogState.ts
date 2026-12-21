import type { ChatModel } from '../../services/api/types.js'
import { useModels } from '../../services/models.js'
import { create } from 'zustand'
import { useSettings } from '../../services/settings.js'
import { useChatStore } from '../../services/chat/store.js'
import { showToast } from '../base/toastState.js'

/** 设置弹窗的分组：通用设置 / 数据管理 */
export type SettingsSection =
  | 'general'
  | 'account'
  | 'providers'
  | 'data'
  | 'mcp'
  | 'skills'
  | 'dsh'

/** 设置弹窗：侧边栏底部、没有 API Key 时的操作与 401 提示都可以打开；section 为打开时选中的分组 */
export const useSettingsDialog = create(() => ({
  open: false,
  section: 'general' as SettingsSection,
}))

export const openSettings = (section: SettingsSection) =>
  useSettingsDialog.setState({ open: true, section })

export const closeSettings = () => useSettingsDialog.setState({ open: false })

/** 发送、编辑或重试前确认模型可用；未配置任何模型时直接引导到模型服务。 */
export const ensureModelAvailable = (model?: ChatModel) => {
  const target = model ?? useSettings.getState().model
  const models = useModels.getState().models
  const info = models.find((item) => item.id === target)
  if (info?.available) {
    return true
  }
  if (models.some((item) => item.available)) {
    showToast({ key: 'modelUnavailable', type: 'error' })
  } else {
    showToast({ key: 'modelSetupRequired', type: 'error' })
    openSettings('providers')
  }
  return false
}

/** 会话可能固定了自己的模型，操作消息时按会话模型判断可用性。 */
export const ensureSessionModelAvailable = (sessionId: string) => {
  const sessionModel = useChatStore.getState().sessionCache[sessionId]?.model
  return ensureModelAvailable(sessionModel ?? useSettings.getState().model)
}
