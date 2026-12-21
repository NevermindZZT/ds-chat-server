import { unzipSync } from 'fflate'

export const MAX_EXTRACT_CHARS = 2_000_000
const MAX_SECTION_CHARS = 8000
const MAX_ZIP_ENTRIES = 4096
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024
const MAX_ZIP_TOTAL_BYTES = 64 * 1024 * 1024

export const decodeXml = (value) =>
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

export const normalizeText = (value) =>
  String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

export const xmlTextRuns = (xml) => {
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

export const finalizePages = (pages, meta) => {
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

export const readZip = (buffer, label) => {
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
export const heuristicHeadingLevel = (text, nextText = '') => {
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

export const buildParagraphSections = (paragraphs, maxChars = MAX_SECTION_CHARS) => {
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

export const buildLineSections = (text, maxChars = MAX_SECTION_CHARS) => {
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
