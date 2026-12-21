import path from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { extractImages, extractText, getDocumentProxy, inspectPages } from 'unpdf'

export const DOCUMENT_PARSER_VERSION = 2
const MAX_PDF_TEXT_PAGES = 500
export const MAX_EXTRACT_CHARS = 2_000_000
const MAX_SECTION_CHARS = 8000
const MAX_PDF_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_PDF_IMAGE_PAGES = 20
const MAX_ZIP_ENTRIES = 4096
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024

const extensionOf = (filename) =>
  path
    .extname(filename || '')
    .slice(1)
    .toLowerCase()

const decodeXml = (value) =>
  value.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X'
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code)
        } catch {
          return match
        }
      }
      return match
    }
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
    return entities[entity.toLowerCase()] ?? match
  })

const normalizeText = (value) =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

const xmlTextRuns = (xml) => {
  let text = ''
  const token = /<(?:w|a):t(?:\s[^>]*)?>([\s\S]*?)<\/(?:w|a):t>|<(?:w):(tab|br|cr)\b[^>]*\/>/g
  for (const match of xml.matchAll(token)) {
    if (match[1] !== undefined) {
      text += decodeXml(match[1])
    } else if (match[2] === 'tab') {
      text += '\t'
    } else {
      text += '\n'
    }
  }
  return text
}

const finalizePages = (pages, meta) => {
  let remaining = MAX_EXTRACT_CHARS
  let truncated = Boolean(meta.truncated)
  const output = []
  for (const page of pages) {
    const text = normalizeText(page.text)
    let kept = text
    if (remaining <= 0) {
      if (text) {
        truncated = true
      }
      kept = ''
    } else if (text.length > remaining) {
      kept = text.slice(0, remaining)
      remaining = 0
      truncated = true
    } else {
      remaining -= text.length
    }
    output.push({ ...page, text: kept })
  }
  const charCount = output.reduce((sum, page) => sum + page.text.length, 0)
  return {
    pages: output,
    meta: {
      ...meta,
      truncated,
      charCount,
    },
  }
}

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

const readZip = (buffer, label) => {
  let entries = 0
  let total = 0
  try {
    return unzipSync(new Uint8Array(buffer), {
      filter: (file) => {
        entries += 1
        total += file.originalSize
        if (
          entries > MAX_ZIP_ENTRIES ||
          file.originalSize > MAX_ZIP_ENTRY_BYTES ||
          total > MAX_ZIP_TOTAL_BYTES
        ) {
          throw new Error(`This ${label} document is too large to process.`)
        }
        return true
      },
    })
  } catch (error) {
    if (error instanceof Error && error.message.includes('too large to process')) {
      throw error
    }
    throw new Error(`Unable to read this ${label} document.`)
  }
}

const sectionLabel = (text) => {
  const firstLine = normalizeText(text).split('\n')[0] ?? ''
  const value = firstLine.replace(/^#{1,6}\s*/, '').replace(/\s+/g, ' ')
  return value.length > 60 ? `${value.slice(0, 60)}…` : value
}

/** 无标题样式时按常见公文章节/报告标题规则拆分；返回 0 表示正文。 */
const heuristicHeadingLevel = (text, nextText = '') => {
  const value = text.trim()
  if (!value || value.length > 100) {
    return 0
  }
  if (/^#{1,6}\s+/.test(value)) {
    return Math.min(6, /^#+/.exec(value)[0].length)
  }
  if (/^\d+[.、．]\s*/.test(value)) {
    return 0
  }
  if (/^（?\d{4}年/.test(value) || /通过[）)]$/.test(value)) {
    return 0
  }
  if (/^第[一二三四五六七八九十百千万0-9]+(?:部分|篇|章|卷|编|节)/.test(value)) {
    return 1
  }
  if (/工作报告$/.test(value)) {
    return 1
  }
  if (/^[一二三四五六七八九十百]+、/.test(value)) {
    return 2
  }
  if (/^（[一二三四五六七八九十]+）/.test(value)) {
    return value.length <= 80 && !/[。；;！？!?，,：:]$/.test(value) ? 2 : 0
  }
  if (
    value.length <= 60 &&
    !/[。；;！？!?，,：:]/.test(value) &&
    nextText.trim().length > 120 &&
    !/^目录$/.test(value)
  ) {
    return 2
  }
  return 0
}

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

const buildParagraphSections = (paragraphs, maxChars = MAX_SECTION_CHARS) => {
  const sections = []
  let current = []
  let currentChars = 0

  const flush = () => {
    if (current.length === 0) {
      return
    }
    const first = current[0]
    sections.push({
      page: sections.length + 1,
      label: sectionLabel(first.text),
      text: current.map((entry) => entry.text).join('\n\n'),
    })
    current = []
    currentChars = 0
  }

  const appendText = (text, heading) => {
    const value = normalizeText(text)
    if (!value) {
      return
    }
    if (heading && current.length > 0) {
      flush()
    }
    current.push({ text: value, heading })
    currentChars += value.length + (current.length > 1 ? 2 : 0)
    if (currentChars >= maxChars) {
      flush()
    }
  }

  for (const paragraph of paragraphs) {
    const text = normalizeText(paragraph.text)
    if (!text) {
      continue
    }
    const heading = paragraph.level >= 1 && paragraph.level <= 2
    if (text.length > maxChars) {
      if (current.length > 0) {
        flush()
      }
      let rest = text
      while (rest.length > maxChars) {
        let cut = maxChars
        const candidate = rest.lastIndexOf('\n', maxChars)
        if (candidate > maxChars * 0.5) {
          cut = candidate
        }
        const part = rest.slice(0, cut).trim()
        if (part) {
          sections.push({
            page: sections.length + 1,
            label: sectionLabel(part),
            text: part,
          })
        }
        rest = rest.slice(cut).trimStart()
      }
      appendText(rest, false)
      continue
    }
    appendText(text, heading)
  }
  flush()
  return sections
}

const buildLineSections = (text, maxChars = MAX_SECTION_CHARS) => {
  const lines = normalizeText(text).split('\n')
  const paragraphs = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trimEnd()
    if (!line.trim()) {
      if (paragraphs.length > 0) {
        paragraphs[paragraphs.length - 1].text += '\n'
      }
      continue
    }
    let next = ''
    for (let lookahead = index + 1; lookahead < lines.length; lookahead += 1) {
      if (lines[lookahead].trim()) {
        next = lines[lookahead].trim()
        break
      }
    }
    const level = heuristicHeadingLevel(line, next)
    if (level >= 1 && level <= 2) {
      paragraphs.push({ text: line.trim(), level })
    } else if (paragraphs.length === 0) {
      paragraphs.push({ text: line.trim(), level: 0 })
    } else {
      paragraphs[paragraphs.length - 1].text += `\n${line}`
    }
  }
  if (paragraphs.length === 0) {
    return []
  }
  return buildParagraphSections(paragraphs, maxChars).map((section, index) => ({
    ...section,
    page: index + 1,
  }))
}

const extractDocx = (buffer) => {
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

const extractPptx = (buffer) => {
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

const xmlAttributes = (tag) => {
  const attributes = {}
  for (const match of tag.matchAll(/([\w:]+)="([^"]*)"/g)) {
    attributes[match[1]] = decodeXml(match[2])
  }
  return attributes
}

const columnIndex = (ref) => {
  const letters = /^([A-Z]+)/i.exec(ref)?.[1]?.toUpperCase() ?? ''
  let index = 0
  for (const char of letters) {
    index = index * 26 + char.charCodeAt(0) - 64
  }
  return Math.max(0, index - 1)
}

const extractXlsx = (buffer) => {
  const files = readZip(buffer, 'XLSX')
  const sharedStrings = []
  const sharedXml = files['xl/sharedStrings.xml']
  if (sharedXml) {
    const xml = strFromU8(sharedXml)
    for (const match of xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) {
      const pieces = [...match[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
      sharedStrings.push(normalizeText(pieces.map((part) => decodeXml(part[1])).join('')))
    }
  }
  const rels = new Map()
  const relsXml = files['xl/_rels/workbook.xml.rels']
  if (relsXml) {
    for (const match of strFromU8(relsXml).matchAll(/<Relationship\b([^>]*)\/?>/g)) {
      const attributes = xmlAttributes(match[1])
      if (attributes.Id && attributes.Target) {
        rels.set(attributes.Id, attributes.Target)
      }
    }
  }
  const sheets = []
  const workbookXml = files['xl/workbook.xml']
  if (workbookXml) {
    for (const match of strFromU8(workbookXml).matchAll(/<sheet\b([^>]*)\/?>/g)) {
      const attributes = xmlAttributes(match[1])
      let target = rels.get(attributes['r:id'] ?? attributes.id)
      if (!target) {
        continue
      }
      target = target.replace(/^\/+/, '')
      if (!target.startsWith('xl/')) {
        target = `xl/${target.replace(/^\.\//, '')}`
      }
      sheets.push({ name: attributes.name || `Sheet ${sheets.length + 1}`, target })
    }
  }
  if (sheets.length === 0) {
    for (const name of Object.keys(files)
      .filter((key) => /^xl\/worksheets\/sheet[^/]*\.xml$/.test(key))
      .sort()) {
      sheets.push({ name: `Sheet ${sheets.length + 1}`, target: name })
    }
  }
  const pages = []
  for (const sheet of sheets) {
    const xml = files[sheet.target] ? strFromU8(files[sheet.target]) : ''
    const rows = []
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = []
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attributes = xmlAttributes(cellMatch[1])
        const inner = cellMatch[2] ?? ''
        const rawValue = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? ''
        let value = ''
        if (attributes.t === 's') {
          value = sharedStrings[Number(rawValue)] ?? ''
        } else if (attributes.t === 'inlineStr') {
          value = normalizeText(
            [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
              .map((part) => decodeXml(part[1]))
              .join('')
          )
        } else if (attributes.t === 'b') {
          value = rawValue === '1' ? 'TRUE' : 'FALSE'
        } else {
          value = decodeXml(rawValue)
        }
        const index = columnIndex(attributes.r ?? '')
        while (cells.length <= index) {
          cells.push('')
        }
        cells[index] = value
      }
      if (cells.some((cell) => cell.trim())) {
        rows.push(cells.join('\t').replace(/\t+$/g, ''))
      }
    }
    if (rows.length > 0) {
      pages.push({ page: pages.length + 1, label: sheet.name, text: rows.join('\n') })
    }
  }
  if (pages.length === 0) {
    throw new Error('This spreadsheet has no readable cells.')
  }
  return finalizePages(pages, {
    parser: 'xlsx',
    pageCount: pages.length,
    locationLabel: 'Sheet',
    paged: true,
    scannedPages: [],
  })
}

const extractPdf = async (buffer) => {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    maxImageSize: 16_777_216,
    verbosity: 0,
  })
  try {
    const totalPages = pdf.numPages
    const selected = Math.min(totalPages, MAX_PDF_TEXT_PAGES)
    const pageNumbers = Array.from({ length: selected }, (_, index) => index + 1)
    const [textResult, inspected] = await Promise.all([
      extractText(pdf, { mergePages: false, pages: pageNumbers }),
      inspectPages(pdf, { pages: pageNumbers }),
    ])
    const texts = Array.isArray(textResult.text) ? textResult.text : [textResult.text]
    const scannedPages = []
    pageNumbers.forEach((page, index) => {
      const info = inspected.pages[index]
      const visible = Math.max(0, (info?.textLength ?? 0) - (info?.invisibleTextLength ?? 0))
      if (
        (visible < 20 && (info?.imageCoverage ?? 0) >= 0.6) ||
        (visible === 0 && (info?.imageCount ?? 0) > 0)
      ) {
        scannedPages.push(page)
      }
    })
    return finalizePages(
      pageNumbers.map((page, index) => ({ page, text: texts[index] ?? '' })),
      {
        parser: 'pdf',
        pageCount: totalPages,
        locationLabel: 'Page',
        paged: true,
        scannedPages,
        truncated: totalPages > selected,
      }
    )
  } finally {
    await pdf.loadingTask?.destroy?.()
  }
}

export async function extractDocumentText({ buffer, filename, mediaType }) {
  const ext = extensionOf(filename)
  if (ext === 'pdf' || mediaType === 'application/pdf') {
    return extractPdf(buffer)
  }
  if (ext === 'docx') {
    return extractDocx(buffer)
  }
  if (ext === 'pptx') {
    return extractPptx(buffer)
  }
  if (ext === 'xlsx') {
    return extractXlsx(buffer)
  }
  if (['doc', 'ppt', 'xls'].includes(ext)) {
    throw new Error(
      `Legacy .${ext} files cannot be read directly. Save it as .${ext}x and try again.`
    )
  }
  const decoded = decodePlainText(buffer)
  if (decoded !== null) {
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
  throw new Error('This document format cannot be read as text.')
}

/** 从 PDF 页面提取嵌入图片（扫描件每页通常是一张整页图像），用于视觉模型或 OCR。 */
export async function extractPdfPageImages(buffer, pageNumbers) {
  const pdf = await getDocumentProxy(new Uint8Array(buffer), {
    maxImageSize: 16_777_216,
    verbosity: 0,
  })
  try {
    const pages = pageNumbers.slice(0, MAX_PDF_IMAGE_PAGES)
    const images = []
    for (const page of pages) {
      let extracted = []
      try {
        extracted = await extractImages(pdf, page, { format: 'png' })
      } catch {
        extracted = []
      }
      const best = extracted
        .filter((image) => image.data?.length && image.width > 0 && image.height > 0)
        .sort((left, right) => right.width * right.height - left.width * left.height)[0]
      if (best && best.data.length <= MAX_PDF_IMAGE_BYTES) {
        images.push({
          page,
          mediaType: 'image/png',
          data: Buffer.from(best.data),
          width: best.width,
          height: best.height,
        })
      }
    }
    return { images, pageCount: pdf.numPages }
  } finally {
    await pdf.loadingTask?.destroy?.()
  }
}

export const MAX_DOCUMENT_IMAGE_PAGES = MAX_PDF_IMAGE_PAGES
