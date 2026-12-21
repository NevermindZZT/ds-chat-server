import { buildLineSections, finalizePages } from './common.js'

const decodePlainText = (buffer) => {
  try {
    let encoding = 'utf-8'
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
      encoding = 'utf-16le'
    } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
      encoding = 'utf-16be'
    }
    const text = new TextDecoder(encoding, { fatal: true }).decode(buffer)
    if (text.includes('\0')) {
      return null
    }
    return text.replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

export const extractText = (buffer) => {
  const decoded = decodePlainText(buffer)
  if (decoded === null) {
    return null
  }
  const sections = buildLineSections(decoded)
  if (sections.length === 0) {
    throw new Error('This document has no readable text.')
  }
  return finalizePages(sections, {
    parser: 'text',
    pageCount: sections.length,
    locationLabel: 'Section',
    paged: true,
    scannedPages: [],
  })
}
