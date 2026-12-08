import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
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

function fixture() {
  const events = []
  let handler
  const ctx = {
    get() {
      return undefined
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
    sessionPersistence: {
      async create() {
        return {
          async append(batch) {
            events.push(...batch)
          },
          async flush() {},
          async close() {},
        }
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
  return { events, handler }
}

test('importing a conversation with a web search keeps valid tool-call blocks', async () => {
  const { events, handler } = fixture()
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

  // The exact validation DSH applies before a session may be stored.
  Session.create(SessionId('import-test'), events, {
    version: SESSION_FORMAT_VERSION,
    id: SessionId('import-test'),
    createdAt: events[0].time,
    cwd: '/tmp/dsh-import-test',
    isSeeded: false,
  })
})
