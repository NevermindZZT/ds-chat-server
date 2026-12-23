import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCapabilityRuntime } from '../server/capabilities/registry.js'
import { webCapability } from '../server/capabilities/web/index.js'

const tool = (name) => ({ name, description: name, input_schema: { type: 'object' } })

test('capability runtime merges tools, bodies and execution', async () => {
  const calls = []
  const runtime = await buildCapabilityRuntime(
    [
      {
        id: 'alpha',
        serverName: 'Alpha',
        setup: () => ({
          tools: [tool('alpha_tool')],
          execute: async (name, input) => {
            calls.push([name, input])
            return name === 'alpha_tool' ? { text: 'alpha result' } : null
          },
        }),
      },
      {
        id: 'beta',
        serverName: 'Beta',
        setup: ({ body }) => ({
          body: { ...body, betaPrepared: true },
          tools: [tool('beta_tool')],
          execute: async (name, input) =>
            name === 'beta_tool' ? { text: 'beta result', display: { input } } : null,
        }),
      },
    ],
    { body: { messages: [], alphaPrepared: true }, model: {}, kind: 'openai-chat', userId: 'u' }
  )
  assert.deepEqual(
    runtime.tools.map((entry) => entry.name),
    ['alpha_tool', 'beta_tool']
  )
  assert.deepEqual(
    runtime.tools.map((entry) => entry.serverName),
    ['Alpha', 'Beta']
  )
  assert.equal(runtime.body.betaPrepared, true)
  assert.deepEqual(await runtime.execute('alpha_tool', { value: 1 }), { text: 'alpha result' })
  assert.deepEqual(await runtime.execute('beta_tool', { value: 2 }), {
    text: 'beta result',
    display: { input: { value: 2 } },
  })
  assert.equal(await runtime.execute('unknown', {}), null)
  assert.deepEqual(calls, [
    ['alpha_tool', { value: 1 }],
    ['beta_tool', { value: 2 }],
    ['unknown', {}],
  ])
})

test('capability runtime rejects duplicate tool names', async () => {
  await assert.rejects(
    () =>
      buildCapabilityRuntime(
        [
          {
            id: 'one',
            serverName: 'One',
            setup: () => ({ tools: [tool('dup')], execute: async () => null }),
          },
          {
            id: 'two',
            serverName: 'Two',
            setup: () => ({ tools: [tool('dup')], execute: async () => null }),
          },
        ],
        { body: {}, model: {}, kind: 'openai-chat', userId: 'u' }
      ),
    (error) => error.code === 'capability_tool_conflict' && error.statusCode === 500
  )
})

test('capability runtime rejects tools without executor', async () => {
  await assert.rejects(
    () =>
      buildCapabilityRuntime(
        [{ id: 'broken', serverName: 'Broken', setup: () => ({ tools: [tool('x')] }) }],
        { body: {}, model: {}, kind: 'openai-chat', userId: 'u' }
      ),
    (error) => error.code === 'capability_setup_failed' && error.statusCode === 500
  )
})

test('web capability exposes search and read_url tools when enabled', async () => {
  const runtime = await buildCapabilityRuntime([webCapability], {
    body: {},
    model: { search: 'client' },
    kind: 'openai-chat',
    userId: 'u',
    searchEnabled: true,
    searchBackend: {
      id: 'tavily',
      async search(query) {
        return {
          results: [
            { title: `Result for ${query}`, url: 'https://example.com', content: 'snippet' },
          ],
        }
      },
      async readUrl(url) {
        return { title: 'Example', url, content: 'page content' }
      },
    },
  })
  assert.deepEqual(
    runtime.tools.map((entry) => entry.name),
    ['read_url', 'web_search']
  )
  assert.equal(runtime.tools[0].serverName, 'Web')
  assert.deepEqual(
    runtime.tools.map((entry) => entry.backend),
    ['tavily', 'tavily']
  )
  const search = await runtime.execute('web_search', { query: 'hello', count: 1 })
  assert.match(search.text, /Search results for "hello"/)
  assert.equal(search.backend, 'tavily')
  assert.equal(search.display.kind, 'search')
  const page = await runtime.execute('read_url', { url: 'https://example.com' })
  assert.match(page.text, /page content/)
})

test('web capability is disabled without a search backend', async () => {
  const runtime = await buildCapabilityRuntime([webCapability], {
    body: {},
    model: { search: 'client' },
    kind: 'openai-chat',
    userId: 'u',
    searchEnabled: true,
    searchBackend: null,
  })
  assert.deepEqual(runtime.tools, [])
  assert.equal(runtime.execute, null)
})
