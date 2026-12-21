import { strFromU8 } from 'fflate'
import { decodeXml, finalizePages, normalizeText, readZip } from './common.js'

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

export const extractXlsx = (buffer) => {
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
