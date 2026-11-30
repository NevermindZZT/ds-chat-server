import {
  combineSignal,
  hostnameOf,
  isHttpUrl,
  readJsonResponse,
} from './common.js'

const API_ORIGIN = process.env.TAVILY_API_ORIGIN ?? 'https://api.tavily.com'
const SEARCH_TIMEOUT_MS = 30_000
const EXTRACT_TIMEOUT_MS = 30_000
const USAGE_TIMEOUT_MS = 15_000
const CJK = /[\u3400-\u9fff]/

const headers = (apiKey) => ({
  Authorization: `Bearer ${apiKey}`,
  'Content-Type': 'application/json',
})

const describeError = (error) => {
  const status = Number(error?.status)
  if (status === 401) {
    return new Error('Tavily API key is invalid.')
  }
  if (status === 429) {
    return new Error('Tavily rate limit reached. Try again later.')
  }
  if (status === 432 || status === 433 || status === 434) {
    return new Error(`Tavily rejected the request: ${error.message}`)
  }
  return error instanceof Error ? error : new Error('Tavily request failed.')
}

const request = async (path, init, fallbackMessage) => {
  const { apiKey: key, ...rest } = init
  let response
  try {
    response = await fetch(`${API_ORIGIN}${path}`, {
      ...rest,
      headers: headers(key),
      redirect: 'error',
    })
    return await readJsonResponse(response, fallbackMessage)
  } catch (error) {
    throw describeError(error)
  }
}

const normalizeResult = (item) => {
  if (!item || typeof item !== 'object' || !isHttpUrl(item.url)) {
    return null
  }
  const url = item.url
  const title =
    typeof item.title === 'string' && item.title.trim()
      ? item.title.trim()
      : hostnameOf(url)
  const content =
    typeof item.content === 'string' && item.content
      ? item.content
      : typeof item.raw_content === 'string'
        ? item.raw_content
        : ''
  return {
    title,
    url,
    content,
    siteName: hostnameOf(url),
    siteIcon: typeof item.favicon === 'string' ? item.favicon : null,
    pageAge: typeof item.published_date === 'string' ? item.published_date : null,
  }
}

const titleFromMarkdown = (content, fallback) => {
  const heading = /^\s{0,3}#{1,3}\s+(.+)$/m.exec(content)
  if (heading?.[1]) {
    return heading[1].replace(/[*_`]/g, '').trim().slice(0, 200)
  }
  return fallback
}

/** Tavily Search / Extract / Usage 后端。 */
export const createTavilySearch = (apiKey, { depth = 'basic', chinesePriority = true } = {}) => ({
  id: 'tavily',
  label: 'Tavily',
  async search(query, { count = 8, signal } = {}) {
    const body = {
      query,
      search_depth: depth === 'advanced' ? 'advanced' : 'basic',
      topic: 'general',
      max_results: Math.min(10, Math.max(1, count)),
      include_answer: false,
      include_raw_content: false,
      include_published_date: true,
      include_favicon: true,
      include_usage: true,
      safe_search: true,
      // Tavily 的站内知识卡片不是原始来源，排除后优先返回真实网页。
      exclude_domains: ['tavily.com'],
      ...(chinesePriority && CJK.test(query)
        ? { country: 'china', language: 'zh-cn' }
        : {}),
    }
    const result = await request(
      '/search',
      {
        apiKey,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: combineSignal(signal, SEARCH_TIMEOUT_MS),
      },
      'Tavily search failed.'
    )
    const results = Array.isArray(result?.results)
      ? result.results.map(normalizeResult).filter(Boolean)
      : []
    return { results, credits: result?.usage?.credits ?? null }
  },
  async readUrl(url, { signal } = {}) {
    if (!isHttpUrl(url)) {
      throw new Error('read_url requires an absolute http(s) URL.')
    }
    const result = await request(
      '/extract',
      {
        apiKey,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          urls: [url],
          extract_depth: 'basic',
          format: 'markdown',
          include_published_date: true,
          timeout: 20,
        }),
        signal: combineSignal(signal, EXTRACT_TIMEOUT_MS),
      },
      'Tavily page extraction failed.'
    )
    const page = result?.results?.[0]
    const content = typeof page?.raw_content === 'string' ? page.raw_content : ''
    if (!content) {
      const failed = result?.failed_results?.[0]
      throw new Error(
        `Tavily could not extract this page: ${failed?.error ?? 'empty content'}`
      )
    }
    return {
      url: typeof page.url === 'string' ? page.url : url,
      title: titleFromMarkdown(content, hostnameOf(url)),
      content,
    }
  },
  async test() {
    const result = await request(
      '/usage',
      {
        apiKey,
        method: 'GET',
        signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
      },
      'Unable to read Tavily usage.'
    )
    const key = result?.key ?? {}
    const account = result?.account ?? {}
    const used = Number(key.usage ?? account.plan_usage ?? 0) || 0
    const limit =
      typeof key.limit === 'number'
        ? key.limit
        : typeof account.plan_limit === 'number'
          ? account.plan_limit
          : null
    return {
      plan: typeof account.current_plan === 'string' ? account.current_plan : null,
      used,
      limit,
      remaining: limit === null ? null : Math.max(0, limit - used),
      searchUsage: Number(key.search_usage ?? account.search_usage ?? 0) || 0,
      extractUsage: Number(key.extract_usage ?? account.extract_usage ?? 0) || 0,
    }
  },
})
