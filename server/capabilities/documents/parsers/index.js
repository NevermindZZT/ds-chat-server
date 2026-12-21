import path from 'node:path'
import { extractDocx } from './docx.js'
import { extractPdf, extractPdfPageImages, MAX_DOCUMENT_IMAGE_PAGES } from './pdf.js'
import { extractPptx } from './pptx.js'
import { extractText } from './text.js'
import { extractXlsx } from './xlsx.js'
export { MAX_EXTRACT_CHARS } from './common.js'

export const DOCUMENT_PARSER_VERSION = 2
export { extractPdfPageImages, MAX_DOCUMENT_IMAGE_PAGES }

const LEGACY_EXTENSIONS = new Set(['doc', 'ppt', 'xls'])

const extensionOf = (filename) =>
  path
    .extname(filename || '')
    .slice(1)
    .toLowerCase()

/** 解析器注册表：新增格式只需增加一个带 match/extract 的解析器。 */
const PARSERS = [
  {
    id: 'pdf',
    match: ({ ext, mediaType }) => ext === 'pdf' || mediaType === 'application/pdf',
    extract: extractPdf,
  },
  {
    id: 'docx',
    match: ({ ext }) => ext === 'docx',
    extract: (buffer) => extractDocx(buffer),
  },
  {
    id: 'pptx',
    match: ({ ext }) => ext === 'pptx',
    extract: (buffer) => extractPptx(buffer),
  },
  {
    id: 'xlsx',
    match: ({ ext }) => ext === 'xlsx',
    extract: (buffer) => extractXlsx(buffer),
  },
  {
    id: 'text',
    match: () => true,
    extract: (buffer) => extractText(buffer),
  },
]

export async function extractDocumentText({ buffer, filename, mediaType }) {
  const ext = extensionOf(filename)
  if (LEGACY_EXTENSIONS.has(ext)) {
    throw new Error(
      `Legacy .${ext} files cannot be read directly. Save it as .${ext}x and try again.`
    )
  }
  const context = { buffer, filename, mediaType, ext }
  for (const parser of PARSERS) {
    if (parser.match(context)) {
      const extraction = await parser.extract(buffer, context)
      if (extraction) {
        return extraction
      }
      break
    }
  }
  throw new Error('This document format cannot be read as text.')
}
