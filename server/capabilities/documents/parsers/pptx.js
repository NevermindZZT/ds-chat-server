import { strFromU8 } from 'fflate'
import { finalizePages, normalizeText, readZip, xmlTextRuns } from './common.js'

export const extractPptx = (buffer) => {
  const files = readZip(buffer, 'PPTX')
  const slides = Object.keys(files)
    .map((name) => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/.exec(name) }))
    .filter((entry) => entry.match)
    .map((entry) => ({ name: entry.name, number: Number(entry.match[1]) }))
    .sort((left, right) => left.number - right.number)
  if (slides.length === 0) {
    throw new Error('This PPTX document has no readable slides.')
  }
  const pages = slides.map((slide) => {
    const xml = strFromU8(files[slide.name])
    const paragraphs = []
    for (const match of xml.matchAll(/<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g)) {
      const text = normalizeText(xmlTextRuns(match[1]))
      if (text) {
        paragraphs.push(text)
      }
    }
    if (paragraphs.length === 0) {
      const fallback = normalizeText(xmlTextRuns(xml))
      if (fallback) {
        paragraphs.push(fallback)
      }
    }
    return { page: slide.number, label: `Slide ${slide.number}`, text: paragraphs.join('\n') }
  })
  return finalizePages(pages, {
    parser: 'pptx',
    pageCount: pages.length,
    locationLabel: 'Slide',
    paged: true,
    scannedPages: [],
  })
}
