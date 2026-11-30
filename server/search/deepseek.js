import { combineSignal, hostnameOf, readJsonResponse } from './common.js'

const API_ORIGIN = process.env.DEEPSEEK_TOOLS_ORIGIN ?? 'https://api.deepseek.com'
const TIMEOUT_MS = 30_000

const headers = (apiKey) => ({
  Authorization: `Bearer ${apiKey}`,
  'Content-Type': 'application/json',
})

const normalizeResult = (item) => {
  if (!item || typeof item !== 'object') {
    return null
  }
  const url = typeof item.url === 'string' ? item.url : ''
  if (!/^https?:\/\//i.test(url)) {
    return null
  }
  const title = typeof item.title === 'string' && item.title ? item.title : hostnameOf(url)
  const content =
    typeof item.summary === 'string' && item.summary
      ? item.summary
      : typeof item.snippet === 'string'
        ? item.snippet
        : ''
  return {
    title,
    url,
    content,
    siteName: typeof item.site_name === 'string' ? item.site_name : hostnameOf(url),
    siteIcon: typeof item.site_icon === 'string' ? item.site_icon : null,
    pageAge: typeof item.date === 'string' ? item.date : null,
  }
}

/** DeepSeek 官方 Search / Fetch API 后端。 */
export const createDeepSeekSearch = (apiKey) => ({
  id: 'deepseek',
  label: 'DeepSeek',
  async search(query, { count = 8, signal } = {}) {
    const response = await fetch(`${API_ORIGIN}/v1/tools/search`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify({ query, count, ori_question: query, need_content: false }),
      signal: combineSignal(signal, TIMEOUT_MS),
      redirect: 'error',
    })
    const body = await readJsonResponse(response, 'DeepSeek search failed.')
    const results = Array.isArray(body?.results)
      ? body.results.map(normalizeResult).filter(Boolean)
      : []
    return { results }
  },
  async readUrl(url, { signal } = {}) {
    const response = await fetch(`${API_ORIGIN}/v1/tools/fetch`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify({ url }),
      signal: combineSignal(signal, TIMEOUT_MS),
      redirect: 'error',
    })
    const body = await readJsonResponse(response, 'DeepSeek page fetch failed.')
    return {
      url,
      title: typeof body?.title === 'string' ? body.title : '',
      content: typeof body?.content === 'string' ? body.content : '',
    }
  },
})
