import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = await mkdtemp(path.join(tmpdir(), 'dsc-session-metrics-'))
process.env.DATA_DIR = dir
const { initializeDatabase, pool } = await import('../server/db.js')
const { getSessionMetrics } = await import('../server/session-metrics.js')
await initializeDatabase()

const userId = '22222222-2222-4222-8222-222222222222'
await pool.query(
  "INSERT INTO users(id,username,password_salt,password_hash) VALUES($1,$1,x'00',x'00')",
  [userId]
)

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

const insertGeneration = async ({
  id,
  sessionId,
  startedAt,
  status = 'completed',
  inputTokens = 0,
  outputTokens = 0,
  cacheCreationInputTokens = 0,
  cacheReadInputTokens = 0,
  contextWindow = 8000,
  contextTokens = null,
  modelRounds = 1,
  systemTokens = null,
  toolsTokens = null,
  messageTokens = null,
}) => {
  await pool.query(
    `INSERT INTO generations(id,user_id,session_id,model,started_at,status,input_tokens,output_tokens,
       cache_creation_input_tokens,cache_read_input_tokens,context_window,context_tokens,model_rounds,
       system_tokens,tools_tokens,message_tokens)
     VALUES($1,$2,$3,'test-model',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      id,
      userId,
      sessionId,
      startedAt,
      status,
      inputTokens,
      outputTokens,
      cacheCreationInputTokens,
      cacheReadInputTokens,
      contextWindow,
      contextTokens,
      modelRounds,
      systemTokens,
      toolsTokens,
      messageTokens,
    ]
  )
}

test('context usage is the final request while totals include every tool round', async () => {
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await insertGeneration({
    id: 'gen-tool-rounds',
    sessionId,
    startedAt: '2026-12-22T00:00:00.000Z',
    inputTokens: 200,
    cacheCreationInputTokens: 100,
    cacheReadInputTokens: 800,
    outputTokens: 30,
    contextTokens: 1100,
    modelRounds: 4,
    systemTokens: 100,
    toolsTokens: 50,
    messageTokens: 400,
  })
  await insertGeneration({
    id: 'gen-earlier',
    sessionId,
    startedAt: '2026-12-21T00:00:00.000Z',
    inputTokens: 400,
    cacheReadInputTokens: 600,
    outputTokens: 50,
    contextTokens: null,
    modelRounds: 3,
    systemTokens: 100,
    toolsTokens: 50,
    messageTokens: 250,
  })
  await insertGeneration({
    id: 'gen-running',
    sessionId,
    startedAt: '2026-12-23T00:00:00.000Z',
    status: 'running',
    inputTokens: 9000,
    outputTokens: 9000,
    contextTokens: 9000,
  })

  const metrics = await getSessionMetrics(pool, userId, sessionId)
  assert.equal(metrics.generations, 2)
  assert.equal(metrics.steps, 7)
  assert.deepEqual(metrics.context, {
    used: 1100,
    window: 8000,
    system: 100,
    tools: 50,
    messages: 400,
  })
  // 会话总消耗仍覆盖全部轮次：第一次 1000，第二次 1100，输出 80。
  assert.equal(metrics.prompt_tokens, 2100)
  assert.equal(metrics.total_tokens, 2180)
  assert.equal(metrics.current_prompt_tokens, 1100)
})

test('legacy generations without a stored context total fall back to the breakdown estimate', async () => {
  const sessionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  await insertGeneration({
    id: 'gen-legacy-breakdown',
    sessionId,
    startedAt: '2026-12-22T00:00:00.000Z',
    inputTokens: 300,
    cacheReadInputTokens: 700,
    outputTokens: 20,
    contextTokens: null,
    modelRounds: 3,
    systemTokens: 100,
    toolsTokens: 50,
    messageTokens: 250,
  })

  const metrics = await getSessionMetrics(pool, userId, sessionId)
  assert.deepEqual(metrics.context, {
    used: 400,
    window: 8000,
    system: 100,
    tools: 50,
    messages: 250,
  })
  assert.equal(metrics.total_tokens, 1020)
})
