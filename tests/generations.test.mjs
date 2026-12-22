import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const assistant = (id) => ({
  id,
  role: 'assistant',
  createdAt: 1,
  model: null,
  prefix: true,
  status: 'pending',
  blocks: [],
})

const usage = {
  input_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 1,
}

test('generation continues after its subscriber disconnects', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u1','u1',x'00',x'00')"
    )
    const runtime = createGenerationRuntime()
    const created = await runtime.createJob({
      id: 'g1',
      userId: 'u1',
      sessionId: 's1',
      assistant: assistant('a1'),
      model: 'test-model',
    })
    assert.equal(created.created, true)
    const firstSubscription = await runtime.subscribe('u1', 'g1', { snapshot: true })
    const snapshot = await firstSubscription.next(100)
    assert.equal(snapshot.kind, 'snapshot')
    assert.equal(snapshot.assistant.status, 'pending')

    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const running = runtime.startJob('g1', async ({ signal, emit }) => {
      await emitTextStart(emit)
      await gate
      assert.equal(signal.aborted, false)
      await emit('message', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      await emit('message', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '后台完成' },
      })
      await emit('message', { type: 'content_block_stop', index: 0 })
      await emit('message', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', title: '后台标题' },
        usage,
      })
      await emit('message', { type: 'message_stop' })
      return { status: 'completed' }
    })

    const firstEvent = await firstSubscription.next(100)
    assert.equal(firstEvent.kind, 'event')
    firstSubscription.unsubscribe()
    release()
    await running

    const completed = await runtime.getJob('u1', 'g1')
    assert.equal(completed.status, 'completed')
    assert.equal(completed.title, '后台标题')
    assert.equal(completed.assistant.status, 'done')
    assert.equal(completed.assistant.generationId, 'g1')
    assert.equal(completed.assistant.blocks[0].text, '后台完成')

    const late = await runtime.subscribe('u1', 'g1', { snapshot: true })
    const lateSnapshot = await late.next(100)
    assert.equal(lateSnapshot.kind, 'snapshot')
    assert.equal(lateSnapshot.assistant.blocks[0].text, '后台完成')
    const lateStatus = await late.next(100)
    assert.equal(lateStatus.kind, 'status')
    assert.equal(lateStatus.status, 'completed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

async function emitTextStart(emit) {
  await emit('message', {
    type: 'message_start',
    message: { id: 'msg-1', model: 'test-model', usage },
  })
}

test('explicit cancel is the only thing that aborts a running generation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-cancel-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u2','u2',x'00',x'00')"
    )
    const runtime = createGenerationRuntime()
    await runtime.createJob({
      id: 'g2',
      userId: 'u2',
      sessionId: 's2',
      assistant: assistant('a2'),
      model: 'test-model',
    })
    let started
    const ready = new Promise((resolve) => {
      started = resolve
    })
    const running = runtime.startJob('g2', ({ signal }) => {
      started()
      return new Promise((resolve) => {
        if (signal.aborted) {
          resolve({ status: 'aborted' })
          return
        }
        signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true })
      })
    })
    await ready
    await runtime.cancelJob('u2', 'g2')
    await running
    const cancelled = await runtime.getJob('u2', 'g2')
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.cancelRequested, true)
    assert.equal(cancelled.assistant.status, 'stopped')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a session is idempotent per ID and rejects a second active generation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-conflict-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool } = await import('../server/db.js')
    const { createGenerationRuntime, GenerationConflictError } =
      await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u3','u3',x'00',x'00')"
    )
    const runtime = createGenerationRuntime()
    await runtime.createJob({
      id: 'g3',
      userId: 'u3',
      sessionId: 's3',
      assistant: assistant('a3'),
      model: 'test-model',
    })
    const retry = await runtime.createJob({
      id: 'g3',
      userId: 'u3',
      sessionId: 's3',
      assistant: assistant('a3'),
      model: 'test-model',
    })
    assert.equal(retry.created, false)
    assert.equal(retry.job.id, 'g3')
    await assert.rejects(
      () =>
        runtime.createJob({
          id: 'g4',
          userId: 'u3',
          sessionId: 's3',
          assistant: assistant('a4'),
          model: 'test-model',
        }),
      (error) => error instanceof GenerationConflictError && error.activeGenerationId === 'g3'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('active jobs left by a previous server process are marked interrupted', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-restart-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u4','u4',x'00',x'00')"
    )
    const previousProcess = createGenerationRuntime()
    await previousProcess.createJob({
      id: 'g5',
      userId: 'u4',
      sessionId: 's5',
      assistant: assistant('a5'),
      model: 'test-model',
    })
    const nextProcess = createGenerationRuntime()
    assert.ok((await nextProcess.recoverInterruptedJobs()) >= 1)
    const interrupted = await nextProcess.getJob('u4', 'g5')
    assert.equal(interrupted.status, 'interrupted')
    assert.equal(interrupted.errorCode, 'server_restarted')
    assert.equal(interrupted.assistant.status, 'error')
    assert.equal(interrupted.assistant.generationId, 'g5')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a generation persists its title on the session even if the browser never saves it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-title-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool, saveSession, getSession } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u6','u6',x'00',x'00')"
    )
    const session = {
      id: 's6',
      title: '',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        { id: 'm6', role: 'user', content: '帮我总结今天的新闻', files: [], createdAt: 1 },
      ],
    }
    await saveSession('u6', session)
    const runtime = createGenerationRuntime()
    await runtime.createJob({
      id: 'g6',
      userId: 'u6',
      sessionId: 's6',
      assistant: assistant('a6'),
      model: 'test-model',
      titleEnabled: true,
    })
    await runtime.startJob('g6', async ({ emit }) => {
      await emitTextStart(emit)
      await emit('message', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      await emit('message', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '今天的新闻如下' },
      })
      await emit('message', { type: 'content_block_stop', index: 0 })
      await emit('message', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', title: '今日新闻摘要' },
        usage,
      })
      await emit('message', { type: 'message_stop' })
      return { status: 'completed' }
    })
    const stored = await getSession('u6', 's6')
    assert.equal(stored.data.title, '今日新闻摘要')
    const row = await pool.query(
      "SELECT title FROM chat_sessions WHERE user_id='u6' AND session_id='s6'"
    )
    assert.equal(row.rows[0].title, '今日新闻摘要')

    // A stale browser copy with an empty title must not erase the generated title.
    await saveSession('u6', session)
    assert.equal((await getSession('u6', 's6')).data.title, '今日新闻摘要')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a generation without a model title falls back to the session attachment name', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-title-fallback-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool, saveSession, getSession } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u7','u7',x'00',x'00')"
    )
    await saveSession('u7', {
      id: 's7',
      title: '',
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          id: 'm7',
          role: 'user',
          content: '',
          files: [{ id: 'f7', name: '年度总结截图.png' }],
          createdAt: 1,
        },
      ],
    })
    const runtime = createGenerationRuntime()
    await runtime.createJob({
      id: 'g7',
      userId: 'u7',
      sessionId: 's7',
      assistant: assistant('a7'),
      model: 'test-model',
      titleEnabled: true,
    })
    await runtime.startJob('g7', async ({ emit }) => {
      await emitTextStart(emit)
      await emit('message', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '这张图的内容是……' },
      })
      await emit('message', { type: 'content_block_stop', index: 0 })
      await emit('message', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage,
      })
      await emit('message', { type: 'message_stop' })
      return { status: 'completed' }
    })
    assert.equal((await getSession('u7', 's7')).data.title, '年度总结截图')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('startup title backfill repairs existing unnamed sessions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-generations-title-backfill-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool, saveSession, getSession } = await import('../server/db.js')
    const { createGenerationRuntime } = await import('../server/generations.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u8','u8',x'00',x'00')"
    )
    await saveSession('u8', {
      id: 's8',
      title: '',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ id: 'm8', role: 'user', content: '会话标题回填测试', files: [], createdAt: 1 }],
    })
    await pool.query(
      "INSERT INTO generation_jobs(id,user_id,session_id,status,title) VALUES('g8','u8','s8','completed','已有任务标题')"
    )
    const runtime = createGenerationRuntime()
    await runtime.backfillSessionTitles()
    assert.equal((await getSession('u8', 's8')).data.title, '已有任务标题')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
