/**
 * @typedef {Object} CapabilityTool
 * @property {string} name
 * @property {string} description
 * @property {object} input_schema
 * @property {string} [serverName]
 * @property {string} [backend] 可选的实际执行后端标识（如 deepseek / tavily）
 *
 * @typedef {Object} ToolResult
 * @property {string} text 发给模型的文本
 * @property {object} [display] 可选的界面展示数据
 * @property {string} [backend] 可选的工具后端标识
 * @property {boolean} [isError]
 *
 * @typedef {Object} CapabilityContext
 * @property {object} body
 * @property {object} model
 * @property {string} kind
 * @property {string} userId
 * @property {(fileId: string) => Promise<object | null>} loadFile
 * @property {AbortSignal} [signal]
 *
 * @typedef {Object} CapabilitySetup
 * @property {object} [body] 修改后的请求体
 * @property {CapabilityTool[]} [tools] 暴露给模型的工具定义
 * @property {(name: string, input: object, signal?: AbortSignal) => Promise<ToolResult | null>} [execute]
 *
 * @typedef {Object} Capability
 * @property {string} id
 * @property {string} serverName
 * @property {(context: CapabilityContext) => Promise<CapabilitySetup | null | undefined> | CapabilitySetup | null | undefined} setup
 */

/**
 * 按顺序执行能力准备，合并工具定义并生成统一执行器。
 * 新能力只需提供 setup()，无需修改聊天路由和工具循环。
 */
export const buildCapabilityRuntime = async (capabilities, context) => {
  let body = context.body
  const tools = []
  const runners = []
  const toolNames = new Set()

  for (const capability of capabilities) {
    if (typeof capability?.setup !== 'function') {
      continue
    }
    const setup = await capability.setup({ ...context, body })
    if (!setup) {
      continue
    }
    if (setup.body) {
      body = setup.body
    }
    const setupTools = Array.isArray(setup.tools) ? setup.tools : []
    const execute = typeof setup.execute === 'function' ? setup.execute : null
    if (setupTools.length > 0 && !execute) {
      const error = new Error(`Capability "${capability.id}" exposed tools without an executor.`)
      error.code = 'capability_setup_failed'
      error.statusCode = 500
      throw error
    }
    for (const tool of setupTools) {
      if (!tool || typeof tool.name !== 'string' || !tool.name) {
        const error = new Error(`Capability "${capability.id}" exposed a tool without a name.`)
        error.code = 'capability_setup_failed'
        error.statusCode = 500
        throw error
      }
      if (toolNames.has(tool.name)) {
        const error = new Error(`Capability tool name conflict: ${tool.name}`)
        error.code = 'capability_tool_conflict'
        error.statusCode = 500
        throw error
      }
      toolNames.add(tool.name)
      tools.push({
        ...tool,
        serverName: tool.serverName || capability.serverName || capability.id || 'Capability',
      })
    }
    if (execute) {
      runners.push(execute)
    }
  }

  let execute = null
  if (runners.length === 1) {
    execute = runners[0]
  } else if (runners.length > 1) {
    execute = async (name, input, signal) => {
      for (const runner of runners) {
        const result = await runner(name, input, signal)
        if (result) {
          return result
        }
      }
      return null
    }
  }
  return { body, tools, execute }
}
