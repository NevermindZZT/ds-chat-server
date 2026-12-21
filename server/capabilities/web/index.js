import { builtinToolDefinitions, createBuiltinRunner } from './tools.js'

export const webCapability = {
  id: 'web',
  serverName: 'Web',
  setup({ searchBackend, searchEnabled, model }) {
    if (!searchBackend || model?.search === 'none') {
      return null
    }
    return {
      tools: builtinToolDefinitions({ search: searchEnabled }),
      execute: createBuiltinRunner(searchBackend, { search: searchEnabled }),
    }
  },
}
