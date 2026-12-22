import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = await mkdtemp(path.join(tmpdir(), 'dsc-retry-adapters-'))
process.env.DATA_DIR = dir
const { createAnthropicAdapter } = await import('../server/adapters/anthropic.js')
const { streamDeepSeekMessage } = await import('../server/deepseek.js')
const { checkpointAndCloseDatabase } = await import('../server/db.js')

after(async () => {
  checkpointAndCloseDatabase()
  await rm(dir, { recursive: true, force: true })
})

const sse = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"test-model","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join('')

test('custom provider adapter retries a temporary status before streaming', async () => {
  let requests = 0
  const server = http.createServer((request, response) => {
    request.resume()
    requests += 1
    if (requests === 1) {
      response.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '0' })
      response.end('busy')
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sse)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  try {
    const adapter = createAnthropicAdapter(
      {
        kind: 'anthropic',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'test-key',
        allowPrivateNetwork: true,
        loadFile: async () => null,
      },
      { id: 'test-model', maxTokens: 1024, reasoning: ['off'] },
      { retryCount: 1 }
    )
    const opened = await adapter.openStream(
      {
        model: 'test-model',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hello' }],
        thinking: { type: 'disabled' },
      },
      new AbortController().signal
    )
    assert.equal(opened.error, undefined)
    const text = await opened.response.text()
    assert.match(text, /text_delta/)
    assert.match(text, /ok/)
    assert.equal(requests, 2)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('DeepSeek direct streaming retries a temporary status before streaming', async () => {
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init })
    if (requests.length === 1) {
      return new Response('busy', { status: 503, headers: { 'retry-after': '0' } })
    }
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const output = {
      preStreamError: async () => {},
      begin() {},
      write: async () => {},
      end() {},
      streamError: async () => {},
      isWritable: () => true,
    }
    const result = await streamDeepSeekMessage({
      apiKey: 'test-key',
      body: { messages: [{ role: 'user', content: 'hello' }] },
      signal: new AbortController().signal,
      output,
      retryCount: 1,
    })
    assert.equal(result.status, 'completed')
    assert.equal(requests.length, 2)
    assert.match(String(requests[0].url), /api\.deepseek\.com/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

