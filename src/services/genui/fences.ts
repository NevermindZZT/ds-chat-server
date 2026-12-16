/** dsh-ui 围栏识别与纯文本提取（复制、朗读时去掉界面 JSON）。 */

export const isGenuiFence = (lang: string | null | undefined): boolean => {
  if (!lang) {
    return false
  }
  return /^dsh-ui>?$/.test(lang.trim().toLowerCase())
}

const isClosingFence = (line: string, char: string, minimumLength: number): boolean => {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
  return Boolean(match && match[1][0] === char && match[1].length >= minimumLength)
}

/** 去掉完整的 dsh-ui 围栏；其他围栏内出现 dsh-ui 字样时保持不变。 */
export const stripGenuiFences = (text: string): string => {
  if (!/dsh-ui/i.test(text)) {
    return text
  }
  const lines = text.split(/(?<=\n)/)
  const output: string[] = []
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
    if (char === '`' && isGenuiFence(open[2].trim().split(/\s+/)[0])) {
      let closing = -1
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const candidate = lines[cursor].replace(/\r?\n$/, '')
        if (isClosingFence(candidate, char, length)) {
          closing = cursor
          break
        }
      }
      if (closing !== -1) {
        if (lines[closing].endsWith('\n')) {
          output.push('\n')
        }
        index = closing + 1
        continue
      }
    }
    output.push(line)
    index += 1
    if (char === '`' || char === '~') {
      for (let cursor = index; cursor < lines.length; cursor += 1) {
        const candidate = lines[cursor].replace(/\r?\n$/, '')
        output.push(lines[cursor])
        index = cursor + 1
        if (isClosingFence(candidate, char, length)) {
          break
        }
      }
    }
  }
  return output.join('').replace(/\n{3,}/g, '\n\n').trim()
}
