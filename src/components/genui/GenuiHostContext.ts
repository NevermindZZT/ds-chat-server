import { createContext, useContext } from 'react'

/** 当前会话/消息注入给 GenUI 栏的动作回调与持久化键前缀。 */
export type GenuiActionHandler = (action: string, payload: Record<string, unknown>) => void

export type GenuiHostValue = {
  action?: GenuiActionHandler | undefined
  stateBase?: string | undefined
  disabled?: boolean | undefined
}

const GenuiHostContext = createContext<GenuiHostValue>({})

export const GenuiHostProvider = GenuiHostContext.Provider

export const useGenuiHost = (): GenuiHostValue => useContext(GenuiHostContext)
