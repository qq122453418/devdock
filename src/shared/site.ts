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

/** 项目目录归一化：去掉末尾分隔符，盘符根保留 `C:\` */
export function normalizeProjectDir(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  const stripped = text.replace(/[\\/]+$/, '')
  return /^[A-Za-z]:$/.test(stripped) ? `${stripped}\\` : stripped
}

/** 校验网站子目录：只允许项目目录内的相对路径；空串 / `.` 表示项目目录本身 */
export function parsePublicDir(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw.trim().replace(/\\/g, '/')
  if (!text || text === '.' || text === './') return ''
  const segments = text.split('/').filter((item) => item && item !== '.')
  if (!segments.length) return ''
  if (segments.some((item) => item === '..' || /^[A-Za-z]:$/.test(item) || item.includes(':') || item.includes('"'))) {
    throw new Error('网站子目录必须是项目目录内的相对路径，不能包含 ..、盘符或双引号')
  }
  return segments.join('/').slice(0, 200)
}

/** 读取旧数据时用：不合法的网站子目录回落项目目录本身 */
export function normalizePublicDir(raw: unknown): string {
  try {
    return parsePublicDir(raw)
  } catch {
    return ''
  }
}

/** 站点对外文档根：Nginx root 与静态文件位置（`projectDir/publicDir`） */
export function siteDocumentRoot(projectDir: string, publicDir: string): string {
  const project = normalizeProjectDir(projectDir)
  const sub = normalizePublicDir(publicDir)
  if (!sub) return project
  return `${project.replace(/[\\/]$/, '')}/${sub}`
}
