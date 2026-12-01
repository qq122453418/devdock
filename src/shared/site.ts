/** PHP 站点与纯静态站点的默认 index 顺序 */
export function defaultIndexFiles(hasPhp: boolean): string {
  return hasPhp ? 'index.php index.html index.htm' : 'index.html index.htm'
}

/** 校验并归一化 index 文件列表：空格分隔、最多 10 个、只允许常见文件名字符 */
export function normalizeIndexFiles(raw: unknown, hasPhp: boolean): string {
  const fallback = defaultIndexFiles(hasPhp)
  if (typeof raw !== 'string') return fallback
  const names = raw
    .trim()
    .split(/\s+/)
    .filter((name) => /^[A-Za-z0-9._-]{1,64}$/.test(name))
    .slice(0, 10)
  return names.length ? names.join(' ') : fallback
}

/** 自定义 Nginx 片段：去掉首尾空白，限制长度；只做空值归一，语法交给 nginx -t */
export function normalizeExtraConfig(raw: unknown, maxLength = 8000): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().slice(0, maxLength)
}
