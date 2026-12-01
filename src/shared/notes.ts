/**
 * 站点「项目信息」存的是富文本 HTML。内容只来自本机用户，但 settings.json 可被手工修改，
 * 保存与渲染前都做一次保守过滤：去掉脚本类标签、事件属性与 javascript: 链接。
 */
const DANGEROUS_TAGS = /<\/?(script|style|iframe|frame|object|embed|link|meta|form|input|button|textarea|select)\b[^>]*>/gi
const EVENT_ATTR = /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const JS_URL = /\s(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi

export function sanitizeNotes(html: string): string {
  if (!html) return ''
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(DANGEROUS_TAGS, '')
    .replace(EVENT_ATTR, '')
    .replace(JS_URL, '')
}

/** 过滤后若只剩空标签 / &nbsp; / <br>，按空内容处理，避免详情里出现空白块 */
export function normalizeNotes(html: string): string {
  const clean = sanitizeNotes(html)
  const text = clean
    .replace(/<br\s*\/?>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .trim()
  return text ? clean : ''
}
