import { strFromU8 } from 'fflate'
import {
  buildParagraphSections,
  finalizePages,
  heuristicHeadingLevel,
  normalizeText,
  readZip,
  xmlTextRuns,
} from './common.js'

const docxStyleLevels = (files) => {
  const levels = new Map()
  const styles = files['word/styles.xml']
  if (!styles) {
    return levels
  }
  const xml = strFromU8(styles)
  for (const match of xml.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = /\bw:styleId="([^"]*)"/.exec(match[1])?.[1]
    if (!id) {
      continue
    }
    const inner = match[2]
    const name = /<w:name\s+w:val="([^"]*)"/.exec(inner)?.[1] ?? ''
    const outline = /<w:outlineLvl\s+w:val="(\d+)"/.exec(inner)?.[1]
    const heading = /^(?:heading|标题)\s*([1-9])$/i.exec(name)
    let level = heading ? Number(heading[1]) : 0
    if (!level && /^(?:title|标题)$/i.test(name)) {
      level = 1
    } else if (!level && /^(?:subtitle|副标题)$/i.test(name)) {
      level = 2
    } else if (!level && outline !== undefined && Number(outline) <= 8) {
      level = Number(outline) + 1
    }
    levels.set(id, level)
  }
  return levels
}

export const extractDocx = (buffer) => {
  const files = readZip(buffer, 'DOCX')
  const documentXml = files['word/document.xml']
  if (!documentXml) {
    throw new Error('This DOCX document has no readable body.')
  }
  const xml = strFromU8(documentXml)
  const styleLevels = docxStyleLevels(files)
  const rawParagraphs = []
  const paragraphPattern = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g
  for (const match of xml.matchAll(paragraphPattern)) {
    const inner = match[1]
    const text = normalizeText(xmlTextRuns(inner))
    if (!text) {
      continue
    }
    const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(inner)?.[1] ?? ''
    const outline = /<w:outlineLvl\s+w:val="(\d+)"/.exec(inner)?.[1]
    let level = styleLevels.get(style) ?? 0
    if (!level && outline !== undefined && Number(outline) <= 8) {
      level = Number(outline) + 1
    }
    rawParagraphs.push({ text, level })
  }
  if (rawParagraphs.length === 0) {
    const fallback = normalizeText(xmlTextRuns(xml))
    if (fallback) {
      rawParagraphs.push({ text: fallback, level: 0 })
    }
  }
  const paragraphs = rawParagraphs.map((paragraph, index) => ({
    ...paragraph,
    level:
      paragraph.level ||
      heuristicHeadingLevel(paragraph.text, rawParagraphs[index + 1]?.text ?? ''),
  }))
  const sections = buildParagraphSections(paragraphs)
  if (sections.length === 0) {
    throw new Error('This DOCX document has no readable text.')
  }
  return finalizePages(sections, {
    parser: 'docx',
    pageCount: sections.length,
    locationLabel: 'Section',
    paged: true,
    scannedPages: [],
  })
}
