const API_ORIGIN = 'https://api.deepseek.com'
const MAX_PAGE_CHARS = 40_000

/**
 * 第三方模型的内置联网工具：由服务端执行 DeepSeek 官方 Search/Fetch API，
 * 再把结果作为普通函数工具返回给当前模型。
 */
export const builtinToolDefinitions = ({ search }) => {
  const tools = [
    {
      name: 'read_url',
      description:
        'Read a web page and return its title and main text. Use it when the user asks about a specific URL.',
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute http(s) URL to read.' },
        },
        required: ['url'],
      },
    },
  ]
  if (search) {
    tools.push({
      name: 'web_search',
      description:
        'Search the web for current information. Returns ranked results with titles, URLs, and snippets. Prefer specific queries.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query, up to 128 characters.' },
          count: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: 'Number of results to return. Defaults to 8.',
          },
        },
        required: ['query'],
      },
    })
  }
  return tools
}

const authHeaders = (apiKey) => ({ Authorization: `Bearer ${apiKey}` })

const readJson = async (response) => {
  const text = await response.text().catch(() => '')
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(text.slice(0, 500) || `DeepSeek returned ${response.status}`)
  }
}

const searchWeb = async (apiKey, input, signal) => {
  const query = typeof input?.query === 'string' ? input.query.trim().slice(0, 128) : ''
  if (!query) {
    throw new Error('web_search requires a non-empty query.')
  }
  const count = Number.isInteger(input?.count) ? Math.min(10, Math.max(1, input.count)) : 8
  const response = await fetch(`${API_ORIGIN}/v1/tools/search`, {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, count, ori_question: query, need_content: false }),
    signal,
  })
  if (!response.ok) {
    throw new Error((await response.text().catch(() => '')).slice(0, 500) || 'Search failed.')
  }
  const body = await readJson(response)
  const results = Array.isArray(body?.results) ? body.results : []
  const lines = results.map((item, index) => {
    const title = typeof item.title === 'string' ? item.title : ''
    const url = typeof item.url === 'string' ? item.url : ''
    const summary =
      typeof item.summary === 'string' && item.summary
        ? item.summary
        : typeof item.snippet === 'string'
          ? item.snippet
          : ''
    return `${index + 1}. ${title}\n   ${url}\n   ${summary}`
  })
  return {
    text: lines.length
      ? `Search results for "${query}":\n\n${lines.join('\n\n')}`
      : `No web results found for "${query}".`,
    display: {
      kind: 'search',
      results: results.map((item) => ({
        title: typeof item.title === 'string' ? item.title : '',
        url: typeof item.url === 'string' ? item.url : '',
        snippet: typeof item.snippet === 'string' ? item.snippet : '',
        site_name: typeof item.site_name === 'string' ? item.site_name : null,
        site_icon: typeof item.site_icon === 'string' ? item.site_icon : null,
        page_age: typeof item.date === 'string' ? item.date : null,
      })),
    },
  }
}

const readUrl = async (apiKey, input, signal) => {
  const url = typeof input?.url === 'string' ? input.url.trim() : ''
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('read_url requires an absolute http(s) URL.')
  }
  const response = await fetch(`${API_ORIGIN}/v1/tools/fetch`, {
    method: 'POST',
    headers: { ...authHeaders(apiKey), 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
    signal,
  })
  if (!response.ok) {
    throw new Error((await response.text().catch(() => '')).slice(0, 500) || 'Page fetch failed.')
  }
  const body = await readJson(response)
  const title = typeof body?.title === 'string' ? body.title : ''
  const content = typeof body?.content === 'string' ? body.content : ''
  return {
    text: `Page: ${title || url}\nURL: ${url}\n\n${content.slice(0, MAX_PAGE_CHARS)}`,
    display: { kind: 'read_link', url, title },
  }
}

/** 返回执行器：非内置工具返回 null，交给 MCP 执行 */
export const createBuiltinRunner = ({ apiKey, search }) => {
  const handlers = { read_url: readUrl }
  if (search) {
    handlers.web_search = searchWeb
  }
  return async (name, input, signal) => {
    const handler = handlers[name]
    if (!handler) {
      return null
    }
    return handler(apiKey, input, signal)
  }
}
