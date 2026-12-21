import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

test('document extraction cache reuses content across attachments', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsc-document-cache-'))
  process.env.DATA_DIR = dir
  try {
    const { initializeDatabase, pool } = await import('../server/db.js')
    const { prepareDocumentRequest } = await import('../server/capabilities/documents/service.js')
    const { purgeOrphanDocumentExtractions, hashDocumentBuffer } =
      await import('../server/capabilities/documents/store.js')
    await initializeDatabase()
    await pool.query(
      "INSERT INTO users(id,username,password_salt,password_hash) VALUES('u1','u1',x'00',x'00')"
    )
    await pool.query(
      `INSERT INTO attachments(user_id,attachment_id,filename,media_type,byte_size,storage_key)
       VALUES('u1','att-1','a.md','text/markdown',1,'k1'),('u1','att-2','b.md','text/markdown',1,'k2')`
    )
    const buffer = Buffer.from('# Section\n\n' + 'cache test content '.repeat(200))
    const hash = hashDocumentBuffer(buffer)
    const model = {
      nativeDocuments: false,
      contextWindow: 100_000,
      maxTokens: 4_000,
      vision: false,
      documentMode: 'auto',
    }
    const body = () => ({
      system: 'test',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '总结一下' },
            { type: 'document', source: { type: 'file', file_id: 'ignored' } },
          ],
        },
      ],
    })
    const prepare = (attachmentId) =>
      prepareDocumentRequest({
        body: body(),
        model,
        kind: 'openai-chat',
        userId: 'u1',
        loadFile: async () => ({
          filename: `${attachmentId}.md`,
          mediaType: 'text/markdown',
          attachmentId,
          buffer,
        }),
      })
    await prepare('att-1')
    await prepare('att-2')
    const cache = await pool.query(
      'SELECT content_hash,char_count FROM document_extractions WHERE user_id=$1',
      ['u1']
    )
    assert.equal(cache.rows.length, 1)
    assert.equal(cache.rows[0].content_hash, hash)
    assert.ok(cache.rows[0].char_count > 0)
    const attachments = await pool.query(
      'SELECT attachment_id,content_hash FROM attachments WHERE user_id=$1 ORDER BY attachment_id',
      ['u1']
    )
    assert.deepEqual(
      attachments.rows.map((row) => row.content_hash),
      [hash, hash]
    )
    await pool.query('DELETE FROM attachments WHERE user_id=$1', ['u1'])
    await purgeOrphanDocumentExtractions('u1')
    const remaining = await pool.query(
      'SELECT count(*) AS count FROM document_extractions WHERE user_id=$1',
      ['u1']
    )
    assert.equal(remaining.rows[0].count, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
