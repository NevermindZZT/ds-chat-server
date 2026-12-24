import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { GENUI_SYSTEM_PROMPT } from '../server/genui-prompt.js'
import { prepareGenuiRequestBody, stripClosedGenuiFences } from '../server/genui.js'
import { GENUI_MAX_CODE } from '../shared/genui-limits.js'
import { repairGenuiInputReferences } from '../shared/genui-repair.js'
import {
  isGenuiFenceLanguage,
  normalizeGenuiFenceLanguage,
} from '../shared/genui-fence-language.js'
import { applyEvent, settleReply } from '../shared/assistant-state.js'

const reply = () => ({
  id: 'assistant-1',
  role: 'assistant',
  createdAt: 1,
  model: null,
  prefix: true,
  status: 'streaming',
  blocks: [],
})

test('GenUI prompt is fence-only, has no tool examples, and matches native limits', () => {
  assert.equal(/https?:\/\//i.test(GENUI_SYSTEM_PROMPT), false)
  assert.match(GENUI_SYSTEM_PROMPT, /not a tool call/i)
  assert.match(GENUI_SYSTEM_PROMPT, /Never call or request a tool named dsh-ui/i)
  assert.match(GENUI_SYSTEM_PROMPT, /grid \{items, cols\?: 1-12/)
  assert.match(GENUI_SYSTEM_PROMPT, /60 points per series and 8 series/)
  assert.ok(GENUI_SYSTEM_PROMPT.includes(`code/svg/visual HTML ${GENUI_MAX_CODE} characters`))
  assert.match(GENUI_SYSTEM_PROMPT, /never put a slider\/input\/select\/textarea id directly in \{\{\.\.\.\}\}/)
  assert.match(GENUI_SYSTEM_PROMPT, /Do not call|Never call/)
  assert.equal(/\bpanel\b/i.test(GENUI_SYSTEM_PROMPT), false)
  assert.equal(/\bappend\b/i.test(GENUI_SYSTEM_PROMPT), false)
})

test('GenUI prompt covers every native component type', () => {
  const require = createRequire(import.meta.url)
  const packageDir = path.dirname(require.resolve('@changfenhuang/dsh-genui/package.json'))
  const skill = readFileSync(path.join(packageDir, 'SKILL.md'), 'utf8')
  const section = skill.match(/## 组件词汇[^\n]*\n([\s\S]*?)\n###/)
  assert.ok(section)
  const types = [...section[1].matchAll(/`([a-z0-9-]+)`/g)].map((match) => match[1])
  assert.ok(types.length > 50)
  for (const type of new Set(types)) {
    assert.ok(
      GENUI_SYSTEM_PROMPT.includes(type),
      `the Chat Server GenUI prompt is missing native component type ${type}`
    )
  }
})

test('GenUI fence language matches native normalization', () => {
  for (const value of ['dsh-ui', ' DSH-UI ', 'dsh-ui>', 'dsh-ui.', 'dsh-ui"', 'dsh-ui]', 'dsh-ui)']) {
    assert.equal(isGenuiFenceLanguage(value), true, value)
    assert.equal(normalizeGenuiFenceLanguage(value), 'dsh-ui', value)
  }
  for (const value of ['dsh-ui-extra', 'dshui', 'ds-ui', 'json', '', undefined, null]) {
    assert.equal(isGenuiFenceLanguage(value), false, String(value))
  }
  assert.equal(normalizeGenuiFenceLanguage('json'), 'json')
})

test('closed GenUI fences are stripped from history while other fences stay', () => {
  const closed = 'before\n\n```dsh-ui>\n{"items":[]}\n```\n\nafter'
  const stripped = stripClosedGenuiFences(closed)
  assert.ok(!stripped.includes('dsh-ui'))
  assert.ok(stripped.includes('before'))
  assert.ok(stripped.includes('after'))

  const ordinary = '```html\ndsh-ui\n```'
  assert.equal(stripClosedGenuiFences(ordinary), ordinary)

  const unclosed = '```dsh-ui\n{"items":[]}'
  assert.equal(stripClosedGenuiFences(unclosed), unclosed)
})

test('prepareGenuiRequestBody only transforms assistant text history', () => {
  const body = {
    system: 'base',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'intro\n\n```dsh-ui\n{"items":[]}\n```\n\noutro' },
        ],
      },
      { role: 'user', content: '```dsh-ui\n{"items":[]}\n```' },
    ],
  }
  const prepared = prepareGenuiRequestBody(body, true)
  assert.ok(prepared.system.includes('CHANNEL BOUNDARY'))
  assert.ok(!prepared.messages[0].content[0].text.includes('dsh-ui'))
  assert.equal(prepared.messages[1], body.messages[1])
  assert.equal(prepareGenuiRequestBody(body, false), body)
})

test('input control references in computed placeholders are repaired with a computed alias', () => {
  const raw = JSON.stringify({
    computed: [{ id: 'total', expr: '59 + 129 + 38' }],
    items: [
      { type: 'slider', id: 'days', label: '天数', min: 1, max: 10, value: 3 },
      { type: 'callout', content: '预估总花费 **{{total}}**，当前为 **{{days}}** 天' },
      { type: 'chart', kind: 'donut', data: [{ label: 'A', value: { $computed: 'days' } }] },
    ],
  })
  const repaired = repairGenuiInputReferences(raw)
  assert.ok(repaired)
  const spec = JSON.parse(repaired)
  assert.equal(spec.computed.length, 2)
  const alias = spec.computed[1]
  assert.equal(alias.expr, 'days')
  assert.ok(spec.items[1].content.includes(`{{${alias.id}}}`))
  assert.ok(!spec.items[1].content.includes('{{days}}'))
  assert.deepEqual(spec.items[2].data[0].value, { $computed: alias.id })
  assert.equal(repairGenuiInputReferences(raw), repaired)
  assert.equal(repairGenuiInputReferences('{"items":[]}'), null)
  assert.equal(repairGenuiInputReferences('not json'), null)
})

test('running tool activity updates in place and settles on abort', () => {
  const blockIndexes = new Map()
  let current = applyEvent(
    reply(),
    {
      type: 'content_block_start',
      index: 4,
      content_block: {
        type: 'mcp_tool_activity',
        id: 'tool-1',
        serverName: 'Docs',
        toolName: 'slow_tool',
        status: 'running',
        source: 'builtin',
      },
    },
    10,
    blockIndexes
  )
  assert.equal(current.blocks[0].status, 'running')
  current = applyEvent(
    current,
    {
      type: 'content_block_delta',
      index: 4,
      delta: { type: 'mcp_tool_activity_delta', status: 'done' },
    },
    20,
    blockIndexes
  )
  assert.equal(current.blocks[0].status, 'done')

  const unknownIndexes = new Map()
  let unknown = applyEvent(
    reply(),
    {
      type: 'content_block_start',
      index: 5,
      content_block: {
        type: 'mcp_tool_activity',
        id: 'tool-2',
        serverName: '',
        toolName: 'dsh-ui',
        status: 'error',
        source: 'unknown',
        error: 'not available',
      },
    },
    30,
    unknownIndexes
  )
  assert.equal(unknown.blocks[0].source, 'unknown')

  const runningIndexes = new Map()
  const running = applyEvent(
    reply(),
    {
      type: 'content_block_start',
      index: 6,
      content_block: {
        type: 'mcp_tool_activity',
        id: 'tool-3',
        serverName: 'Web',
        toolName: 'read_url',
        status: 'running',
        source: 'builtin',
      },
    },
    40,
    runningIndexes
  )
  const settled = settleReply(running, 'stopped', 50)
  assert.equal(settled.blocks[0].status, 'error')
})
