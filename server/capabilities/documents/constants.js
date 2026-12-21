export const DOCUMENTS_SERVER_NAME = 'Documents'

/** 仅作为内存/请求体的极高保护上限；实际注入量由模型上下文窗口按 Token 决定。 */
export const MAX_INJECT_CHARS = Math.max(
  100_000,
  Number(process.env.DOCUMENT_MAX_CHARS) || 1_000_000
)
export const MAX_PAGE_IMAGES = 8
export const MAX_OCR_PAGES = 12
export const CHUNK_CHARS = 1800
export const CHUNK_OVERLAP = 200
export const MAX_AUTO_RETRIEVAL_TOKENS = 12_000
export const MAX_DOCUMENT_READ_CHARS = 24_000
export const MAX_OUTLINE_ENTRIES = 60
export const MAX_STRUCTURE_ENTRIES = 120
