function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 行内语法：先摘出行内代码，避免其中的 * 与链接被二次处理 */
function renderInline(raw: string): string {
  const codes: string[] = []
  let value = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codes.push(`<code>${code}</code>`)
    return `\u0000${codes.length - 1}\u0000`
  })
  value = value
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noreferrer">$1</a>'
    )
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    // 不支持 __加粗__：避免把 __construct、__xss 这类标识符误判成强调
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?!\*)/g, '$1<em>$2</em>')
  return value.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codes[Number(index)] ?? '')
}

/**
 * 聊天消息用的安全 Markdown 子集渲染：
 * 先整体转义 HTML，再只输出受控标签（标题、列表、表格、代码块、引用、链接、加粗、斜体、删除线、分割线）
 */
export function renderChatMarkdown(source: string): string {
  const lines = escapeHtml(source).replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let index = 0

  const isTableSeparator = (line: string): boolean =>
    line.includes('-') && /^\|?[\s:|-]+\|?$/.test(line.trim())

  const isBlockStart = (text: string): boolean =>
    !text ||
    /^```/.test(text) ||
    /^#{1,6}\s+/.test(text) ||
    text.startsWith('|') ||
    text.startsWith('&gt;') ||
    /^[-*+]\s+/.test(text) ||
    /^\d+[.)]\s+/.test(text) ||
    /^(-{3,}|\*{3,}|_{3,})$/.test(text)

  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()

    if (/^```/.test(trimmed)) {
      const code: string[] = []
      index++
      while (index < lines.length && !/^```/.test(lines[index].trim())) {
        code.push(lines[index])
        index++
      }
      if (index < lines.length) index++
      output.push(`<pre><code>${code.join('\n')}</code></pre>`)
      continue
    }
    if (!trimmed) {
      index++
      continue
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      output.push('<hr>')
      index++
      continue
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      const level = heading[1].length
      output.push(`<h${level}>${renderInline(heading[2])}</h${level}>`)
      index++
      continue
    }

    if (trimmed.startsWith('&gt;')) {
      const quote: string[] = []
      while (index < lines.length && lines[index].trim().startsWith('&gt;')) {
        quote.push(lines[index].trim().replace(/^&gt;\s?/, ''))
        index++
      }
      output.push(`<blockquote>${quote.map(renderInline).join('<br>')}</blockquote>`)
      continue
    }

    if (trimmed.startsWith('|')) {
      const block: string[] = []
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        block.push(lines[index].trim())
        index++
      }
      const rows = block
        .filter((item) => !isTableSeparator(item))
        .map((item) =>
          item
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((cell) => cell.trim())
        )
      if (rows.length) {
        const head = rows.shift() ?? []
        output.push(
          `<table><thead><tr>${head
            .map((cell) => `<th>${renderInline(cell)}</th>`)
            .join('')}</tr></thead><tbody>`
        )
        for (const row of rows) {
          output.push(`<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`)
        }
        output.push('</tbody></table>')
      }
      continue
    }

    const ordered = /^\d+[.)]\s+/.test(trimmed)
    const unordered = /^[-*+]\s+/.test(trimmed)
    if (ordered || unordered) {
      const pattern = ordered ? /^\d+[.)]\s+/ : /^[-*+]\s+/
      const items: string[] = []
      while (index < lines.length && pattern.test(lines[index].trim())) {
        items.push(lines[index].trim().replace(pattern, ''))
        index++
      }
      const tag = ordered ? 'ol' : 'ul'
      output.push(
        `<${tag}>${items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`
      )
      continue
    }

    const paragraph: string[] = []
    while (index < lines.length && !isBlockStart(lines[index].trim())) {
      paragraph.push(lines[index].trim())
      index++
    }
    if (!paragraph.length) {
      index++
      continue
    }
    output.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`)
  }
  return output.join('')
}
