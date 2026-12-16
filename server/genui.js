/**
 * GenUI：把模型正文里的 dsh-ui 围栏作为受控静态组件展示。
 * 开关分两层：GENUI_ENABLED 是部署级总开关（默认开启），账号偏好 genui 为个人开关（缺省开启）。
 * 历史里的围栏会原样保存在会话中供界面回放，发给模型前折叠成占位符，避免 JSON 占用上下文。
 */

const DISABLED_VALUES = new Set(['false', '0', 'off', 'no'])

export const genuiDeploymentEnabled = () => {
  const value = process.env.GENUI_ENABLED?.trim().toLowerCase()
  return !value || !DISABLED_VALUES.has(value)
}

export const genuiUserEnabled = (preferences) => preferences?.genui !== false

export const GENUI_SYSTEM_PROMPT = [
  'You may render structured visual blocks in the visible answer with a fenced code block whose info string is exactly dsh-ui and whose body is a single JSON object: {"items":[...]}. The UI renders natively as static components; it is not shown as code. Use it only when a visual layout genuinely helps (for example a comparison table, key metrics, a chart, steps, or a timeline). Simple answers and casual conversation should stay plain Markdown. Never mention the JSON format, fence, or component names to the user.',
  '',
  'Rules for dsh-ui blocks:',
  '- Output valid JSON only: double-quoted keys and strings, no comments, no trailing commas, no Markdown outside strings. The whole fence must be valid JSON.',
  '- The root must be an object with an items array. Use only the component types listed below. The interface is static: do not use forms, buttons, inputs, tabs, HTML, SVG, images, actions, or interactive components; unsupported nodes are dropped.',
  '- At most 2 dsh-ui blocks per answer. Keep the whole block under 32,000 characters, at most 200 nodes and nesting depth 8. Keep tables to at most 50 rows and 12 columns, lists to 50 items, and charts to 60 points per series and 6 series.',
  '- Do not repeat in the UI the same information already stated right next to it. Use normal Markdown prose for explanations, and let one component carry one task.',
  '- Every user-visible label, title, and content string must use the conversation language. JSON keys and component type names stay unchanged.',
  '- Plain text content may use newline characters as \\n and inline Markdown: **bold**, *italic*, `code`, and [label](https://example.com). Do not use HTML, images, or fenced code inside string fields.',
  '',
  'Supported components and fields:',
  '- text: {type:"text", content, size?:"display|h1|h2|h3|body|muted|caption", tone?:"info|success|warning|danger|muted", align?:"left|center|right", mono?:boolean}',
  '- row / col: {type:"row"|"col", items:[nodes], gap?:number (0-48), row wrap?:boolean, row justify?:"start|center|end|between", col width?:number (1-100)}',
  '- grid: {type:"grid", cols?:number (1-6, alias columns), items:[nodes]}; any direct child may add span:number',
  '- card: {type:"card", title?, tone?:"info|success|warning|danger", flat?:boolean, items:[nodes]}',
  '- divider: {type:"divider", label?}; spacer: {type:"spacer"}',
  '- list: {type:"list", items:[string | {title?, desc?}]}',
  '- keyvalue: {type:"keyvalue", pairs:[{key, value}]}',
  '- callout: {type:"callout", tone:"info|success|warning|error", title?, content}',
  '- badge: {type:"badge", label, tone?:"success|warning|danger|accent|info|muted"}',
  '- stat: {type:"stat", label, value, delta?, size?:"hero", spark?:number[] (2-60 numbers)}',
  '- progress: {type:"progress", label?, value:number (0-100), valueLabel?}',
  '- steps: {type:"steps", current?:number (0-based), steps:[{title, desc?}]}',
  '- timeline: {type:"timeline", items:[{title, desc?, time?}]}',
  '- table: {type:"table", columns:[string], rows:[[string|number]], types?:["text|num|badge|delta"]}; types align/style columns; use concise cells',
  '- chart: {type:"chart", kind:"bars|line|donut", title?, data?:[{label, value}], series?:[{label, data:[{label?, value}]}], horizontal?:boolean, stacked?:boolean}; use data for donut; use data or series for bars/line; omit colors to follow the theme',
  '- code: {type:"code", lang?, code}; code max 12,000 characters',
  '- diff: {type:"diff", diffs:[{path, oldText?:string|null, newText?:string}]}',
  '- link: {type:"link", label, href}; href must be http(s) or mailto',
  '',
  'Choose the component that fits the content: table for comparison, chart for trend or proportion, steps for process, timeline for sequence, callout for one key warning or summary, keyvalue for compact facts. It is fine to output no dsh-ui block when plain text is clearer.',
].join('\n')

const normalizeFenceLanguage = (info) => {
  const token = String(info ?? '').trim().split(/\s+/)[0] ?? ''
  return token.toLowerCase().replace(/[>]+$/, '')
}

const isClosingFence = (line, char, minimumLength) => {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
  return Boolean(
    match && match[1][0] === char && match[1].length >= minimumLength
  )
}

const OMITTED = '[GenUI block omitted from model context.]'

/**
 * 只折叠完整的 dsh-ui 围栏；其他围栏内部即使出现 dsh-ui 字样也原样保留。
 * 未闭合的围栏原样保留，避免破坏正在续写的半截内容。
 */
export const stripClosedGenuiFences = (text) => {
  if (typeof text !== 'string' || !/dsh-ui/i.test(text)) {
    return text
  }
  const lines = text.split(/(?<=\n)/)
  const output = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const content = line.replace(/\r?\n$/, '')
    const open = content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    if (!open) {
      output.push(line)
      index += 1
      continue
    }

    const char = open[1][0]
    const length = open[1].length
    if (char === '`' && normalizeFenceLanguage(open[2]) === 'dsh-ui') {
      let closing = -1
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const candidate = lines[cursor].replace(/\r?\n$/, '')
        if (isClosingFence(candidate, char, length)) {
          closing = cursor
          break
        }
      }
      if (closing !== -1) {
        output.push(lines[closing].endsWith('\n') ? `${OMITTED}\n` : OMITTED)
        index = closing + 1
        continue
      }
    }

    // 普通围栏整体复制，避免把围栏里的 dsh-ui 示例误当成真实组件。
    output.push(line)
    index += 1
    if (char === '`' || char === '~') {
      for (let cursor = index; cursor < lines.length; cursor += 1) {
        const candidate = lines[cursor].replace(/\r?\n$/, '')
        output.push(lines[cursor])
        if (isClosingFence(candidate, char, length)) {
          index = cursor + 1
          break
        }
        index = cursor + 1
      }
    }
  }
  return output.join('')
}

/** 仅处理 assistant 消息中的文本块，用户内容与工具块保持原样。 */
export const stripGenuiFromMessages = (messages) => {
  if (!Array.isArray(messages)) {
    return messages
  }
  let changed = false
  const next = messages.map((message) => {
    if (!message || typeof message !== 'object' || message.role !== 'assistant') {
      return message
    }
    if (typeof message.content === 'string') {
      const stripped = stripClosedGenuiFences(message.content)
      if (stripped !== message.content) {
        changed = true
        return { ...message, content: stripped }
      }
      return message
    }
    if (!Array.isArray(message.content)) {
      return message
    }
    let blockChanged = false
    const blocks = message.content.map((block) => {
      if (block?.type !== 'text' || typeof block.text !== 'string') {
        return block
      }
      const stripped = stripClosedGenuiFences(block.text)
      if (stripped === block.text) {
        return block
      }
      blockChanged = true
      return { ...block, text: stripped }
    })
    if (!blockChanged) {
      return message
    }
    changed = true
    return { ...message, content: blocks }
  })
  return changed ? next : messages
}

export const applyGenuiPrompt = (system) => {
  const base = typeof system === 'string' ? system : ''
  return base ? `${base}\n\n${GENUI_SYSTEM_PROMPT}` : GENUI_SYSTEM_PROMPT
}

/** 给上游请求副本追加 GenUI 提示词并折叠历史围栏；不修改调用方传入的对象。 */
export const prepareGenuiRequestBody = (body, enabled) => {
  if (!enabled || !body || typeof body !== 'object' || Array.isArray(body)) {
    return body
  }
  return {
    ...body,
    system: applyGenuiPrompt(body.system),
    ...(Array.isArray(body.messages)
      ? { messages: stripGenuiFromMessages(body.messages) }
      : {}),
  }
}
