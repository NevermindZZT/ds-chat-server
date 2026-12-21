import { createHash } from 'node:crypto'
import { pool } from '../../db.js'
import { DOCUMENT_PARSER_VERSION } from './parsers/index.js'

export const hashDocumentBuffer = (buffer) => createHash('sha256').update(buffer).digest('hex')

export const readDocumentExtraction = async (userId, contentHash) => {
  if (!contentHash) {
    return null
  }
  const { rows } = await pool.query(
    `SELECT pages,meta FROM document_extractions
     WHERE user_id=$1 AND content_hash=$2 AND parser_version=$3`,
    [userId, contentHash, DOCUMENT_PARSER_VERSION]
  )
  const row = rows[0]
  if (!row) {
    return null
  }
  try {
    const pages = JSON.parse(row.pages)
    const meta = JSON.parse(row.meta)
    if (!Array.isArray(pages) || !meta || typeof meta !== 'object') {
      return null
    }
    return { pages, meta }
  } catch {
    return null
  }
}

export const writeDocumentExtraction = async (userId, contentHash, file, extraction) => {
  if (!contentHash) {
    return
  }
  await pool.query(
    `INSERT INTO document_extractions
      (user_id,content_hash,parser_version,filename,media_type,pages,meta,char_count)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(user_id,content_hash,parser_version) DO UPDATE SET
       filename=EXCLUDED.filename,media_type=EXCLUDED.media_type,pages=EXCLUDED.pages,
       meta=EXCLUDED.meta,char_count=EXCLUDED.char_count`,
    [
      userId,
      contentHash,
      DOCUMENT_PARSER_VERSION,
      file.filename || '',
      file.mediaType || '',
      JSON.stringify(extraction.pages),
      JSON.stringify(extraction.meta),
      extraction.meta.charCount ?? 0,
    ]
  )
}

export const rememberAttachmentHash = async (userId, attachmentId, contentHash) => {
  if (!attachmentId || !contentHash) {
    return
  }
  await pool.query(
    `UPDATE attachments SET content_hash=$3
     WHERE user_id=$1 AND attachment_id=$2 AND coalesce(content_hash,'') <> $3`,
    [userId, attachmentId, contentHash]
  )
}

export const purgeOrphanDocumentExtractions = async (userId) => {
  await pool.query(
    `DELETE FROM document_extractions
     WHERE user_id=$1 AND content_hash NOT IN (
       SELECT DISTINCT content_hash FROM attachments
       WHERE user_id=$1 AND content_hash IS NOT NULL AND content_hash <> ''
     )`,
    [userId]
  )
}
