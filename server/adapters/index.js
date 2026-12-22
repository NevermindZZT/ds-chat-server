import { createAnthropicAdapter } from './anthropic.js'
import { createChatAdapter } from './openai-chat.js'
import { createResponsesAdapter } from './openai-responses.js'

/** 为自定义供应商创建适配器；内置 DeepSeek 不走这里。 */
export const createAdapter = (resolved, loadFile, retryOptions = {}) => {
  const provider = { ...resolved.provider, loadFile }
  const model = resolved.model
  switch (resolved.kind) {
    case 'openai-chat':
      return createChatAdapter(provider, model, retryOptions)
    case 'openai-responses':
      return createResponsesAdapter(provider, model, retryOptions)
    case 'anthropic':
      return createAnthropicAdapter(provider, model, retryOptions)
    default:
      throw new Error(`Unsupported provider protocol: ${resolved.kind}`)
  }
}
