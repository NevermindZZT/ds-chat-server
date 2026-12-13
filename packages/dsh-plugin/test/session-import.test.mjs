import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../index.js'

const BASE_URL = 'http://127.0.0.1:3000'

/** A conversation shaped like `/api/v1/sessions/:id`, with every block kind we import. */
function conversation() {
  return {
    id: 'session-with-tools',
    title: 'Tool call import',
    createdAt: 1_760_000_000_000,
    updatedAt: 1_760_000_010_000,
    rootMessageId: 'user-1',
    messages: [
      {
        id: 'user-1',
        role: 'user',
        content: '帮我搜一下最近的科技新闻',
        files: [
          {
            id: 'file-1',
            serverId: 'server-file-1',
            name: 'notes.txt',
            size: 12,
            isImage: false,
            mimeType: 'text/plain',
          },
        ],
        createdAt: 1_760_000_000_000,
        parentId: null,
        selectedChildId: 'assistant-1',
      },
      {
        id: 'assistant-1',
        role: 'assistant',
        model: 'zero-flash',
        status: 'done',
        createdAt: 1_760_000_001_000,
        parentId: 'user-1',
        selectedChildId: null,
        blocks: [
          { type: 'thinking', thinking: '先搜索科技新闻。', signature: '' },
          {
            type: 'server_tool_use',
            id: 'call-1',
            name: 'deepseek_web_search',
            input: { action: 'search', queries: ['科技新闻'] },
          },
          {
            type: 'web_search_tool_result',
            tool_use_id: 'call-1',
            content: [
              {
                type: 'web_search_result',
                title: '科技新闻',
                url: 'https://example.com/news',
                snippet: '摘要',
              },
            ],
          },
          { type: 'text', text: '这是最近的三条科技新闻。' },
        ],
      },
    ],
  }
}

const ROSTER = {
  list: async () => [
    { id: 'standard', name: 'Standard', description: 'General purpose' },
    { id: 'chat', name: 'Chat', description: 'Concise chat' },
    { id: 'broken-preset', name: 'Broken', broken: 'tool-fs: invalid config' },
  ],
  defaultId: 'standard',
  async resolve(id) {
    const known = ['standard', 'chat']
    if (id !== undefined && !known.includes(id)) {
      throw new Error(`Unknown agent preset "${id}"`)
    }
    return { id: id ?? this.defaultId }
  },
}

function fixture(options = {}) {
  const events = []
  const headers = []
  const created = []
  let handler
  const presets = options.presets
  const ctx = {
    get(name) {
      return name === 'agentPresets' ? presets : undefined
    },
    credentials: {
      async readRecord() {
        return {
          kind: 'grant',
          payload: { baseUrl: BASE_URL, token: 'test-token', expiresAt: Date.now() + 60_000 },
        }
      },
    },
    workspaceRegistry: {
      get() {
        return {
          async status() {
            return 'ok'
          },
          path: '/tmp/dsh-import-test',
          title: 'Import test',
          async attachSession() {},
        }
      },
    },
    // DSH 0.3.0 builds writable Session data from the header and the seed, then the
    // Agent factory stores the seed, announces the Session and closes the data.
    sessionData: {
      async create(id, meta, createOptions) {
        headers.push({ id, ...meta })
        events.push(...createOptions.seed)
        return { id, seed: createOptions.seed }
      },
    },
    agents: {
      async createFromData(data, createOptions) {
        created.push({ data, mode: createOptions.mode })
        return { async dispose() {} }
      },
    },
    connection: {
      fetch: {
        register(options) {
          handler = options.fetch
          return () => {}
        },
      },
    },
    skills: { registerProvider() {} },
    effect(fn) {
      return fn()
    },
    emit() {},
    logger: { warn() {} },
  }
  apply(ctx, { baseUrl: BASE_URL })
  assert.equal(typeof handler, 'function')
  return { events, headers, created, handler }
}

/** POST one plugin action through the Host route the browser uses. */
async function callAction(handler, body) {
  return handler(
    new Request('http://localhost/api/dsh-chat-server/plugin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  )
}

test('importing a conversation with a web search keeps valid tool-call blocks', async () => {
  const { events, created, handler } = fixture()
  const session = conversation()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === `/api/v1/sessions/${session.id}`) {
      return new Response(JSON.stringify(session), { status: 200 })
    }
    // Attachments are optional: a missing original becomes a file card.
    return new Response('{"error":{"message":"not found"}}', { status: 404 })
  }
  let response
  try {
    response = await handler(
      new Request(`http://localhost${'/api/dsh-chat-server/plugin'}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'import',
          sessionId: session.id,
          workspaceId: 'workspace-1',
        }),
      })
    )
  } finally {
    globalThis.fetch = originalFetch
  }

  const payload = await response.json()
  assert.equal(response.status, 200, JSON.stringify(payload))
  assert.equal(payload.ok, true)
  assert.equal(payload.value.title, 'Tool call import')

  // A tool call closes its step, so the answer after the result is a second one.
  const assistants = events.filter((event) => event.type === 'assistant/message')
  assert.equal(assistants.length, 2)
  const [thinkingStep, answerStep] = assistants
  const blocks = thinkingStep.data.message.content
  assert.deepEqual(
    blocks.map((block) => block.type),
    ['reasoning', 'tool-call']
  )
  assert.equal(blocks[0].text, '先搜索科技新闻。')
  assert.equal(blocks[1].name, 'web_search')
  assert.deepEqual(JSON.parse(blocks[1].arguments), { queries: ['科技新闻'] })
  assert.deepEqual(
    answerStep.data.message.content.map((block) => block.type),
    ['text']
  )
  assert.equal(answerStep.data.message.content[0].text, '这是最近的三条科技新闻。')

  const call = events.find((event) => event.type === 'tool/call')
  assert.equal(call.data.callId, blocks[1].id)
  const result = events.find((event) => event.type === 'tool/result')
  assert.equal(result.data.message.toolCallId, blocks[1].id)

  const user = events.find((event) => event.type === 'user/message')
  assert.deepEqual(
    user.data.content.map((block) => block.type),
    ['text', 'file']
  )

  // DSH validates the seed while it creates the Session data; check the shape we
  // hand over so a malformed event cannot reach that step unnoticed.
  events.forEach((event, index) => {
    assert.equal(event.seq, index)
    assert.equal(typeof event.type, 'string')
    assert.equal(typeof event.time, 'number')
    assert.equal(typeof event.data, 'object')
  })
  assert.deepEqual(created[0].mode, 'create')
})

test('the preset picker gets the usable roster and the Host default', async () => {
  const { handler } = fixture({ presets: ROSTER })
  const response = await callAction(handler, { action: 'presets' })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.deepEqual(
    payload.value.presets.map((preset) => preset.id),
    ['standard', 'chat']
  )
  assert.equal(payload.value.presets[1].description, 'Concise chat')
  assert.equal(payload.value.defaultId, 'standard')
})

test('a runtime without an Agent preset registry offers no choice', async () => {
  const { handler } = fixture()
  const payload = await (await callAction(handler, { action: 'presets' })).json()
  assert.deepEqual(payload.value, { presets: [], defaultId: null })
})

test('the import records the chosen Agent preset in the Session header', async () => {
  const { headers, handler } = fixture({ presets: ROSTER })
  const session = conversation()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify(session), { status: 200 })
  try {
    const response = await callAction(handler, {
      action: 'import',
      sessionId: session.id,
      workspaceId: 'workspace-1',
      agentPreset: 'chat',
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, true)
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(headers.length, 1)
  assert.equal(headers[0].agentPreset, 'chat')
})

test('an unknown Agent preset is refused before anything is written', async () => {
  const { events, headers, handler } = fixture({ presets: ROSTER })
  const response = await callAction(handler, {
    action: 'import',
    sessionId: conversation().id,
    workspaceId: 'workspace-1',
    agentPreset: 'missing-preset',
  })
  assert.equal(response.status, 409)
  const payload = await response.json()
  assert.equal(payload.error.code, 'agent-preset-not-found')
  assert.equal(headers.length, 0)
  assert.equal(events.length, 0)
})
