const BR_TOKEN = '\u0000dsh-br\u0000'
const FENCE_RE =
  /(^|\n)([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\3[ \t]*(?=\n|$)|$)/g

const sanitizeHref = (value) => {
  const url = value.trim()
  if (!url) {
    return null
  }
  if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) {
    return url
  }
  if (/^\/\//.test(url)) {
    return `https:${url}`
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) {
    return `https://${url}`
  }
  return null
}

/** Convert the common inline HTML used inside model-authored tables to Markdown. */
const inlineHtmlToMarkdown = (html) => {
  let text = html
  text = text.replace(/<(script|style|iframe|object|embed|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  text = text.replace(/<br\s*\/?>/gi, BR_TOKEN)
  text = text.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) =>
    `**${inner.trim()}**`
  )
  text = text.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) =>
    `*${inner.trim()}*`
  )
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
    const code = inner.replace(/<[^>]+>/g, '')
    const fence = code.includes('`') ? '``' : '`'
    return `${fence}${code}${fence}`
  })
  text = text.replace(
    /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi,
    (_, doubleQuoted, singleQuoted, bare, inner) => {
      const href = sanitizeHref(doubleQuoted ?? singleQuoted ?? bare ?? '')
      const label = inner.replace(/<[^>]+>/g, ' ').trim()
      return href ? `[${label}](${href})` : label
    }
  )
  text = text.replace(/<[^>]+>/g, ' ')
  text = text
    .split(BR_TOKEN)
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .join('<br>')
  return text.replace(/\|/g, '\\|')
}

const tableToMarkdown = (table) => {
  const rows = []
  let rowMatch
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  while ((rowMatch = rowRe.exec(table))) {
    const cells = []
    let cellMatch
    const cellRe = /<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi
    while ((cellMatch = cellRe.exec(rowMatch[1]))) {
      cells.push({
        tag: cellMatch[1].toLowerCase(),
        value: inlineHtmlToMarkdown(cellMatch[2]),
      })
    }
    if (cells.length > 0) {
      rows.push(cells)
    }
  }
  if (rows.length === 0) {
    return null
  }
  const columns = Math.max(...rows.map((row) => row.length))
  const firstRowIsHeader = rows[0].some((cell) => cell.tag === 'th')
  const header = firstRowIsHeader
    ? rows[0].map((cell) => cell.value)
    : Array.from({ length: columns }, () => '')
  const body = firstRowIsHeader ? rows.slice(1) : rows
  const pad = (cells) => [...cells, ...Array.from({ length: columns - cells.length }, () => '')]
  const line = (cells) => `| ${pad(cells).join(' | ')} |`
  return [line(header), line(Array.from({ length: columns }, () => '---')), ...body.map((row) => line(row.map((cell) => cell.value)))].join('\n')
}

/**
 * Model responses occasionally contain HTML tables instead of GFM tables. Convert only
 * complete table blocks outside fenced code so the normal Markdown/citation pipeline can render them.
 */
export const convertHtmlTablesToMarkdown = (input) => {
  if (typeof input !== 'string' || !/<table\b/i.test(input)) {
    return input
  }
  const fences = []
  const protectedInput = input.replace(FENCE_RE, (match) => {
    const token = `\u0000dsh-fence-${fences.length}\u0000`
    fences.push(match)
    return token
  })
  let converted = protectedInput.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (match) => {
    const markdown = tableToMarkdown(match)
    return markdown ? `\n\n${markdown}\n\n` : match
  })
  converted = converted.replace(/\u0000dsh-fence-(\d+)\u0000/g, (_, index) => fences[Number(index)] ?? '')
  return converted
}
