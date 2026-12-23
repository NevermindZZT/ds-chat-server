import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = await mkdtemp(path.join(tmpdir(), 'dsc-mcp-tools-'))
process.env.DATA_DIR = dir
const { initializeDatabase, pool } = await import('../server/db.js')
const { streamDeepSeekWithMcp } = await import('../server/mcp-agent.js')
await initializeDatabase()
await pool.query(
  "INSERT INTO users(id,username,password_salt,password_hash) VALUES('11111111-1111-4111-8111-111111111111','11111111-1111-4111-8111-111111111111',x'00',x'00')"
)

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'

const usage = {
  input_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
}

const finalTextRound = (text) =>
  [
    frame('message_start', {
      type: 'message_start',
      message: { id: 'msg-2', model: 'test', usage },
    }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage,
    }),
    frame('message_stop', { type: 'message_stop' }),
  ].join('')

const toolCallRound = (name) =>
  [
    frame('message_start', {
      type: 'message_start',
      message: { id: 'msg-1', model: 'test', usage },
    }),
    frame('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'call-1', name, input: {} },
    }),
    frame('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{}' },
    }),
    frame('content_block_stop', { type: 'content_block_stop', index: 0 }),
    frame('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use' },
      usage,
    }),
    frame('message_stop', { type: 'message_stop' }),
  ].join('')

const createOutput = (events) => ({
  mode: 'job',
  begin() {},
  async write(eventName, data) {
    events.push({ eventName, data })
  },
  preStreamError() {},
  async streamError() {},
  end() {},
  isWritable() {
    return true
  },
})

test('known builtin tools publish a running state before execution and update in place', async () => {
  const events = []
  const requests = []
  const openStream = async (body) => {
    requests.push(body)
    const sse = requests.length === 1 ? toolCallRound('slow_tool') : finalTextRound('finished')
    return {
      response: new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }
  }
  let entered
  const toolEntered = new Promise((resolve) => {
    entered = resolve
  })
  let release
  const toolGate = new Promise((resolve) => {
    release = resolve
  })
  const builtinTools = [
    {
      name: 'slow_tool',
      description: 'slow test tool',
      input_schema: { type: 'object', properties: {} },
      serverName: 'Docs',
    },
  ]
  const builtinRunner = async () => {
    entered()
    await toolGate
    return { text: 'slow result' }
  }
  const pending = streamDeepSeekWithMcp({
    apiKey: 'test',
    body: { messages: [] },
    userId: '11111111-1111-4111-8111-111111111111',
    output: createOutput(events),
    openStream,
    builtinTools,
    builtinRunner,
    maxToolRounds: 3,
  })
  await toolEntered
  const running = events.find(
    (entry) =>
      entry.data?.type === 'content_block_start' &&
      entry.data.content_block?.type === 'mcp_tool_activity'
  )
  assert.ok(running, 'the activity block must be emitted before the tool resolves')
  assert.equal(running.data.content_block.status, 'running')
  assert.equal(running.data.content_block.source, 'builtin')
  assert.equal(running.data.content_block.serverName, 'Docs')
  assert.equal(running.data.content_block.toolName, 'slow_tool')
  assert.equal(
    events.some(
      (entry) =>
        entry.data?.type === 'content_block_delta' &&
        entry.data.delta?.type === 'mcp_tool_activity_delta'
    ),
    false,
    'completion must wait for the tool result'
  )
  release()
  const result = await pending
  assert.equal(result.status, 'completed')
  const index = running.data.index
  const delta = events.find(
    (entry) =>
      entry.data?.type === 'content_block_delta' &&
      entry.data.index === index &&
      entry.data.delta?.type === 'mcp_tool_activity_delta'
  )
  assert.equal(delta?.data.delta.status, 'done')
  assert.ok(
    events.some((entry) => entry.data?.type === 'content_block_stop' && entry.data.index === index)
  )
  assert.equal(requests.length, 2)
  const resultMessage = requests[1].messages.find(
    (message) =>
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
  )
  const toolResult = resultMessage.content.find((block) => block.type === 'tool_result')
  assert.equal(toolResult.tool_use_id, 'call-1')
  assert.equal(toolResult.content[0].text, 'slow result')
})

test('a model call to dsh-ui is reported as an unknown tool instead of an MCP failure', async () => {
  const events = []
  const requests = []
  const openStream = async (body) => {
    requests.push(body)
    const sse = requests.length === 1 ? toolCallRound('dsh-ui') : finalTextRound('recovered')
    return {
      response: new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }
  }
  const result = await streamDeepSeekWithMcp({
    apiKey: 'test',
    body: { messages: [] },
    userId: '11111111-1111-4111-8111-111111111111',
    output: createOutput(events),
    openStream,
    maxToolRounds: 3,
  })
  assert.equal(result.status, 'completed')
  const activity = events.find(
    (entry) =>
      entry.data?.type === 'content_block_start' &&
      entry.data.content_block?.type === 'mcp_tool_activity'
  )
  assert.ok(activity)
  assert.equal(activity.data.content_block.status, 'error')
  assert.equal(activity.data.content_block.source, 'unknown')
  assert.equal(activity.data.content_block.serverName, '')
  assert.equal(activity.data.content_block.toolName, 'dsh-ui')
  assert.match(activity.data.content_block.error, /code-fence label, not a tool/)
  assert.equal(
    events.some((entry) => entry.data?.content_block?.serverName === 'MCP server'),
    false
  )
  const resultMessage = requests[1].messages.find(
    (message) =>
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
  )
  const toolResult = resultMessage.content.find((block) => block.type === 'tool_result')
  assert.equal(toolResult.is_error, true)
  assert.match(toolResult.content[0].text, /code-fence label, not a tool/)
})

test('builtin web search publishes its configured backend before results arrive', async () => {
  const events = []
  const requests = []
  const openStream = async (body) => {
    requests.push(body)
    const sse = requests.length === 1 ? toolCallRound('web_search') : finalTextRound('finished')
    return {
      response: new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }
  }
  let startBackend
  const builtinTools = [
    {
      name: 'web_search',
      description: 'web search',
      input_schema: { type: 'object', properties: {} },
      backend: 'tavily',
    },
  ]
  const builtinRunner = async () => {
    const start = events.find(
      (entry) =>
        entry.data?.type === 'content_block_start' &&
        entry.data.content_block?.type === 'server_tool_use'
    )
    startBackend = start?.data.content_block?.backend
    return {
      text: 'result',
      backend: 'tavily',
      display: {
        kind: 'search',
        results: [{ title: 'Example', url: 'https://example.com', snippet: 'snippet' }],
      },
    }
  }
  const result = await streamDeepSeekWithMcp({
    apiKey: 'test',
    body: { messages: [] },
    userId: '11111111-1111-4111-8111-111111111111',
    output: createOutput(events),
    openStream,
    builtinTools,
    builtinRunner,
    maxToolRounds: 3,
  })
  assert.equal(result.status, 'completed')
  assert.equal(startBackend, 'tavily')
  const resultBlock = events.find(
    (entry) =>
      entry.data?.type === 'content_block_start' &&
      entry.data.content_block?.type === 'web_search_tool_result'
  )
  assert.equal(resultBlock?.data.content_block?.backend, 'tavily')
})

test('failed builtin web search keeps its configured backend', async () => {
  const events = []
  const requests = []
  const openStream = async (body) => {
    requests.push(body)
    const sse = requests.length === 1 ? toolCallRound('web_search') : finalTextRound('finished')
    return {
      response: new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }
  }
  const result = await streamDeepSeekWithMcp({
    apiKey: 'test',
    body: { messages: [] },
    userId: '11111111-1111-4111-8111-111111111111',
    output: createOutput(events),
    openStream,
    builtinTools: [
      {
        name: 'web_search',
        description: 'web search',
        input_schema: { type: 'object', properties: {} },
        backend: 'tavily',
      },
    ],
    builtinRunner: async () => {
      throw new Error('search unavailable')
    },
    maxToolRounds: 3,
  })
  assert.equal(result.status, 'completed')
  const resultBlock = events.find(
    (entry) =>
      entry.data?.type === 'content_block_start' &&
      entry.data.content_block?.type === 'web_search_tool_result'
  )
  assert.equal(resultBlock?.data.content_block?.backend, 'tavily')
  assert.equal(resultBlock?.data.content_block?.content?.[0]?.type, 'web_search_tool_result_error')
})

test('each tool round exposes its own usage while the browser receives the cumulative total', async () => {
  const events = []
  const observed = []
  const roundUsages = [
    {
      input_tokens: 100,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 20,
      output_tokens: 10,
    },
    {
      input_tokens: 150,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 30,
      output_tokens: 20,
    },
  ]
  const round = (usage, toolCall) => {
    const frames = [
      frame('message_start', {
        type: 'message_start',
        message: { id: 'msg', model: 'test', usage },
      }),
    ]
    if (toolCall) {
      frames.push(
        frame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'call-1', name: 'echo_tool', input: {} },
        }),
        frame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{}' },
        }),
        frame('content_block_stop', { type: 'content_block_stop', index: 0 })
      )
    } else {
      frames.push(
        frame('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        }),
        frame('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'done' },
        }),
        frame('content_block_stop', { type: 'content_block_stop', index: 0 })
      )
    }
    frames.push(
      frame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: toolCall ? 'tool_use' : 'end_turn' },
        usage,
      }),
      frame('message_stop', { type: 'message_stop' })
    )
    return frames.join('')
  }
  const openStream = async () => {
    const index = observed.filter((entry) => entry.type === 'message_delta').length
    const sse = index < 2 ? round(roundUsages[index], index === 0) : finalTextRound('done')
    return {
      response: new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    }
  }
  const result = await streamDeepSeekWithMcp({
    apiKey: 'test',
    body: { messages: [] },
    userId: '11111111-1111-4111-8111-111111111111',
    output: createOutput(events),
    openStream,
    builtinTools: [
      {
        name: 'echo_tool',
        description: 'echo test tool',
        input_schema: { type: 'object', properties: {} },
      },
    ],
    builtinRunner: async () => ({ text: 'ok' }),
    maxToolRounds: 3,
    onEvent(event) {
      observed.push(event)
    },
  })
  assert.equal(result.status, 'completed')
  const observedUsages = observed
    .filter((event) => event.type === 'message_delta' && event.usage)
    .map((event) => event.usage)
  assert.deepEqual(observedUsages.slice(0, 2), roundUsages)
  const delivered = events
    .filter(
      (entry) =>
        entry.data?.type === 'message_delta' &&
        entry.data.delta?.stop_reason !== 'tool_use' &&
        entry.data.usage
    )
    .at(-1)
  assert.deepEqual(delivered?.data.usage, {
    input_tokens: 250,
    cache_creation_input_tokens: 5,
    cache_read_input_tokens: 50,
    output_tokens: 30,
  })
})

test('unavailable MCP servers are marked skipped without aborting the reply', async () => {
  const serverId = 'offline-test-server'
  await pool.query(
    `INSERT INTO mcp_servers(user_id,server_id,name,transport,config,enabled)
     VALUES($1,$2,$3,'streamable-http',$4,true)`,
    [
      '11111111-1111-4111-8111-111111111111',
      serverId,
      'Offline Test Server',
      JSON.stringify({ url: 'http://127.0.0.1:1/mcp' }),
    ]
  )
  try {
    const events = []
    const requests = []
    const openStream = async (body) => {
      requests.push(body)
      return {
        response: new Response(finalTextRound('still answered'), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      }
    }
    const result = await streamDeepSeekWithMcp({
      apiKey: 'test',
      body: { messages: [] },
      userId: '11111111-1111-4111-8111-111111111111',
      output: createOutput(events),
      openStream,
      maxToolRounds: 3,
    })
    assert.equal(result.status, 'completed')
    assert.equal(requests.length, 1)
    const skipped = events.find(
      (entry) =>
        entry.data?.type === 'content_block_start' &&
        entry.data.content_block?.type === 'mcp_tool_activity' &&
        entry.data.content_block?.status === 'skipped'
    )
    assert.ok(skipped, 'the unavailable server should be emitted as a skipped activity')
    assert.equal(skipped.data.content_block.serverName, 'Offline Test Server')
    assert.equal(skipped.data.content_block.source, 'mcp')
    assert.match(skipped.data.content_block.error, /Could not connect to MCP server/)
    assert.ok(
      events.some(
        (entry) =>
          entry.data?.type === 'content_block_delta' &&
          entry.data.delta?.type === 'text_delta' &&
          entry.data.delta?.text === 'still answered'
      )
    )
    assert.equal(
      events.some((entry) => entry.data?.type === 'error' || entry.eventName === 'error'),
      false
    )
  } finally {
    await pool.query('DELETE FROM mcp_servers WHERE user_id=$1 AND server_id=$2', [
      '11111111-1111-4111-8111-111111111111',
      serverId,
    ])
  }
})
