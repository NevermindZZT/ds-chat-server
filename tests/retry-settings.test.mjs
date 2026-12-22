import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = await mkdtemp(path.join(tmpdir(), 'dsc-retry-settings-'))
process.env.DATA_DIR = dir
const { initializeDatabase, pool, checkpointAndCloseDatabase } = await import('../server/db.js')
const { readRequestRetries, saveRequestRetries } = await import('../server/retry-settings.js')

test('request retry setting defaults to two and persists per user', async () => {
  await initializeDatabase()
  try {
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u1','u1',x'00',x'00'),('u2','u2',x'00',x'00')"
    )
    assert.equal(await readRequestRetries('u1'), 2)
    assert.equal(await saveRequestRetries('u1', 0), 0)
    assert.equal(await readRequestRetries('u1'), 0)
    assert.equal(await saveRequestRetries('u1', 5), 5)
    assert.equal(await readRequestRetries('u1'), 5)
    assert.equal(await readRequestRetries('u2'), 2)
    await assert.rejects(saveRequestRetries('u1', 6), /between 0 and 5/)
    await assert.rejects(saveRequestRetries('u1', -1), /between 0 and 5/)
    await assert.rejects(saveRequestRetries('u1', 1.5), /between 0 and 5/)
  } finally {
    checkpointAndCloseDatabase()
    await rm(dir, { recursive: true, force: true })
  }
})

