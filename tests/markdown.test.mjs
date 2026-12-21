import test from 'node:test'
import assert from 'node:assert/strict'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { convertHtmlTablesToMarkdown } from '../shared/html-table.js'

const htmlTable = `<table> <thead><tr><th>日期</th><th>领域</th><th>新闻要点</th></tr></thead>
<tbody> <tr><td>12-21</td><td>资本市场</td><td>Anthropic 正式纳入<strong>纳斯达克 100 指数</strong>，市值一度突破 <strong>2 万亿美元</strong> [citation:33][citation:54]</td></tr>
<tr><td>12-21</td><td>开源内核</td><td>Linus 发布 <strong>Linux 7.4</strong>：<code>io_uring</code> 新增 DMA-BUF 支持</td></tr>
</tbody></table>`

const findTable = (node) => {
  if (node.type === 'table') {
    return node
  }
  for (const child of node.children ?? []) {
    const found = findTable(child)
    if (found) {
      return found
    }
  }
  return null
}

test('model-authored HTML tables become renderable GFM tables', () => {
  const output = convertHtmlTablesToMarkdown(`以下是近期动态：\n\n${htmlTable}\n\n后续说明`)
  assert.equal(output.includes('<table>'), false)
  assert.match(output, /\| 日期 \| 领域 \| 新闻要点 \|/)
  assert.match(output, /Anthropic 正式纳入\*\*纳斯达克 100 指数\*\*/)
  assert.match(output, /\[citation:33\]\[citation:54\]/)
  assert.match(output, /`io_uring`/)
  const tree = fromMarkdown(output, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  })
  const table = findTable(tree)
  assert.ok(table, 'converted Markdown should contain a table node')
  assert.equal(table.children.length, 3)
  assert.equal(table.children[0].children[2].children[0].value, '新闻要点')
})

test('an HTML table inside a fenced code block is left untouched', () => {
  const fenced = '```html\n' + htmlTable + '\n```'
  assert.equal(convertHtmlTablesToMarkdown(fenced), fenced)
  const mixed = `before\n\n${fenced}\n\n${htmlTable}`
  const output = convertHtmlTablesToMarkdown(mixed)
  assert.ok(output.includes(htmlTable))
  assert.match(output, /\| 日期 \| 领域 \| 新闻要点 \|/)
})

test('HTML table cells escape pipes and preserve line breaks', () => {
  const output = convertHtmlTablesToMarkdown(
    '<table><tr><th>A</th><th>B</th></tr><tr><td>a | b</td><td>x<br>y</td></tr></table>'
  )
  assert.match(output, /a \\| b/)
  assert.match(output, /x<br>y/)
})
