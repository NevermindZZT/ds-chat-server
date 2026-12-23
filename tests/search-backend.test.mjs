import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const dir = await mkdtemp(path.join(tmpdir(), 'dsc-search-backend-'))
const outfile = path.join(dir, 'view.mjs')
await build({
  entryPoints: ['src/services/chat/view.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'silent',
})
globalThis.document = { documentElement: { style: { setProperty() {}, removeProperty() {} } } }
globalThis.window = {
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
}
const { buildReplyView } = await import(pathToFileURL(outfile).href)

test.after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const start = (id, backend) => ({
  type: 'server_tool_use',
  id,
  name: 'deepseek_web_search',
  input: { action: 'search', queries: [`query-${id}`] },
  caller: { type: 'direct' },
  kind: 'search',
  ...(backend ? { backend } : {}),
})

const result = (id, backend) => ({
  type: 'web_search_tool_result',
  tool_use_id: id,
  content: [
    {
      type: 'web_search_result',
      title: `Result ${id}`,
      url: `https://example.com/${id}`,
      snippet: 'snippet',
      site_icon: null,
      site_name: null,
      encrypted_content: '',
      page_age: null,
    },
  ],
  kind: 'search',
  ...(backend ? { backend } : {}),
})

const reply = (blocks) => ({
  id: 'reply',
  role: 'assistant',
  createdAt: 1,
  model: null,
  prefix: true,
  status: 'streaming',
  blocks,
})

const searchStep = (blocks) => buildReplyView(reply(blocks), true).steps[0]

test('merged search steps keep the known backend while the next result is pending', () => {
  assert.equal(searchStep([start('1', 'tavily'), result('1', 'tavily'), start('2', 'tavily')]).backend, 'tavily')
  assert.equal(
    searchStep([start('1'), result('1', 'tavily'), start('2')]).backend,
    'tavily'
  )
})

test('search start blocks expose the configured backend before results arrive', () => {
  assert.equal(searchStep([start('1', 'tavily')]).backend, 'tavily')
  assert.equal(searchStep([start('1')]).backend, 'deepseek')
})

test('a search result backend takes precedence over the call block', () => {
  assert.equal(searchStep([start('1', 'deepseek'), result('1', 'tavily')]).backend, 'tavily')
})
