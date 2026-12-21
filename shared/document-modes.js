export const DOCUMENT_MODES = Object.freeze(['auto', 'text', 'images', 'retrieval', 'none'])

export const isDocumentMode = (value) => typeof value === 'string' && DOCUMENT_MODES.includes(value)
