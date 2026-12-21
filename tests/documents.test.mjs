import test from 'node:test'
import assert from 'node:assert/strict'
import { strToU8, zipSync } from 'fflate'
import {
  createContextBudget,
  estimateContextTokens,
} from '../server/capabilities/context-budget.js'
import { extractDocumentText } from '../server/capabilities/documents/parsers/index.js'
import { chunkDocument } from '../server/capabilities/documents/sections.js'
import { buildDocumentTooling } from '../server/capabilities/documents/tools.js'

test('context budget uses a CJK-aware conservative estimate', () => {
  assert.ok(estimateContextTokens('中文内容'.repeat(25)) >= 100)
  assert.ok(estimateContextTokens('a'.repeat(350)) < 120)
  const budget = createContextBudget({
    model: { contextWindow: 128_000, maxTokens: 8192 },
    system: 'system',
    messages: [],
    tools: [],
  })
  assert.ok(budget.availableTokens > 0)
  assert.ok(budget.availableTokens < 128_000 - budget.outputReserveTokens)
})

test('parser registry extracts DOCX sections and plain text', async () => {
  const paragraphs = [
    '2026年工作报告汇编',
    '一、总体情况',
    '这是第一段正文。'.repeat(80),
    '二、下一步建议',
    '这是第二段正文。'.repeat(80),
  ]
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('') +
    '</w:body></w:document>'
  const docx = await extractDocumentText({
    buffer: Buffer.from(zipSync({ 'word/document.xml': strToU8(xml) })),
    filename: 'sample.docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
  assert.equal(docx.meta.parser, 'docx')
  assert.ok(docx.pages.length >= 3)
  assert.ok(docx.pages.some((page) => page.label.includes('一、总体情况')))
  assert.ok(docx.pages.some((page) => page.label.includes('二、下一步建议')))

  const text = await extractDocumentText({
    buffer: Buffer.from('# Title\n\n## Part A\n\n' + 'body '.repeat(200)),
    filename: 'notes.md',
    mediaType: 'text/markdown',
  })
  assert.equal(text.meta.parser, 'text')
  assert.ok(text.pages.some((page) => page.label === 'Part A'))
})

test('parser registry reports legacy and unreadable formats', async () => {
  await assert.rejects(
    () =>
      extractDocumentText({
        buffer: Buffer.from('legacy'),
        filename: 'old.doc',
        mediaType: 'application/msword',
      }),
    /Legacy \.doc files cannot be read directly/
  )
  await assert.rejects(
    () =>
      extractDocumentText({
        buffer: Buffer.from([0, 1, 2, 3, 255]),
        filename: 'unknown.bin',
        mediaType: 'application/octet-stream',
      }),
    /cannot be read as text/
  )
})

test('document tools list, search and read sections', async () => {
  const document = {
    id: 'doc-1',
    filename: 'manual.txt',
    pages: [
      { page: 1, label: 'Overview', text: 'Alpha overview content. '.repeat(80) },
      { page: 2, label: 'Details', text: 'Beta detail content. '.repeat(80) },
      { page: 3, label: 'Notes', text: 'The secret revenue figure appears here. '.repeat(20) },
    ],
    meta: { pageCount: 3, locationLabel: 'Section', charCount: 0 },
  }
  document.meta.charCount = document.pages.reduce((sum, page) => sum + page.text.length, 0)
  document.chunks = chunkDocument(document)
  const tooling = buildDocumentTooling([document])
  assert.deepEqual(
    tooling.tools.map((entry) => entry.name),
    ['list_document_structure', 'search_document', 'read_document_section', 'read_document_page']
  )
  const structure = await tooling.runner('list_document_structure', { document: 'doc-1' })
  assert.match(structure.text, /Section 1: Overview/)
  assert.match(structure.text, /Section 3: Notes/)
  const read = await tooling.runner('read_document_section', {
    document: 'doc-1',
    sections: [1, 3],
  })
  assert.match(read.text, /Section 1: Overview/)
  assert.match(read.text, /Section 3: Notes/)
  const search = await tooling.runner('search_document', {
    document: 'doc-1',
    query: 'secret revenue',
  })
  assert.match(search.text, /secret revenue figure/)
  const legacy = await tooling.runner('read_document_page', { document: 'doc-1', page: 2 })
  assert.match(legacy.text, /Section 2: Details/)
})
