import type { MysqlConfig } from './types'

/** MySQL 配置模板：所有项先以注释列出，生成时由 DevDock 把受管项写成生效行 */
export const MYSQL_INI_TEMPLATE = `# ============================================================
# MySQL 配置文件（DevDock 生成）
# 生成时会把 DevDock 管理的项写成生效行；其余默认项以注释保留，可直接搜索 key
# 启动时只同步受管项（端口 / 目录 / 字符集 / 连接数等），其他手改行保留
# ============================================================

[mysqld]
# MySQL 安装目录
#basedir =
# 数据目录
#datadir =
# 监听端口
#port = 3306
# 字符集与排序规则
#character-set-server = utf8mb4
#collation-server = utf8mb4_general_ci
# 默认存储引擎
#default-storage-engine = INNODB
# SQL 模式（严格模式等）
#sql_mode = NO_ENGINE_SUBSTITUTION
# 最大连接数
#max_connections = 151
# 单条 SQL / 结果包上限
#max_allowed_packet = 64M
# InnoDB 缓冲池（建议为物理内存的 50%~70%）
#innodb_buffer_pool_size = 128M
# 每张表独立表空间
#innodb_file_per_table = 1
# 事务提交刷盘策略（1 最安全，2 性能更好）
#innodb_flush_log_at_trx_commit = 1
# 表缓存与临时表
#table_open_cache = 2000
#tmp_table_size = 16M
#max_heap_table_size = 16M
# 慢查询
#slow_query_log = 1
#slow_query_log_file =
#long_query_time = 10
# 错误日志
#log-error =
# 二进制日志（需要主从 / 恢复时开启）
#log_bin = mysql-bin
#binlog_expire_logs_seconds = 604800
# 关闭 DNS 反查，连接更快
#skip-name-resolve
# Windows 下忽略表名大小写（初始化后不可改）
#lower_case_table_names = 1
# 时区（不写则使用系统时区）
#default-time-zone = '+08:00'
# 连接超时（秒）
#wait_timeout = 28800
#interactive_timeout = 28800
# 限制导入导出目录（空串表示不限制）
#secure_file_priv =
# 单个用户最大连接数（0 不限制）
#max_user_connections = 0

[client]
# 客户端连接端口
#port = 3306
# 客户端字符集
#default-character-set = utf8mb4
`

export interface MysqlIniEntry {
  section: string
  key: string
  value: string
}

interface Directive {
  key: string
  commented: boolean
}

/** 去掉值后面的行内注释（引号内的 # / ; 不算） */
function stripComment(raw: string): string {
  let quote = ''
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i]
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '#' || char === ';') return raw.slice(0, i).trim()
  }
  return raw.trim()
}

function unquote(value: string): string {
  const text = value.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1)
  }
  return text
}

/** 解析一行配置（注释行也返回），说明性注释与段头返回 null */
function parseDirective(line: string): Directive | null {
  const text = line.trim()
  if (!text || text.startsWith('[')) return null
  let body = text
  let commented = false
  if (body.startsWith(';') || body.startsWith('#')) {
    commented = true
    body = body.replace(/^[;#]+\s*/, '')
  }
  const eq = body.indexOf('=')
  if (eq <= 0) return null
  const key = body.slice(0, eq).trim()
  if (!/^[A-Za-z0-9_.\-]+$/.test(key)) return null
  return { key: key.toLowerCase(), commented }
}

/** 取出生效值（去掉行内注释与引号） */
function directiveValue(line: string): string {
  const eq = line.indexOf('=')
  if (eq < 0) return ''
  return unquote(stripComment(line.slice(eq + 1)))
}

/** 每行所属的段名（段头之前为空串） */
function sectionOfLines(lines: string[]): string[] {
  let current = ''
  return lines.map((line) => {
    const match = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (match) {
      current = match[1].trim().toLowerCase()
      return current
    }
    return current
  })
}

function sectionBounds(lines: string[], section: string): { start: number; end: number } | null {
  const header = lines.findIndex((line) => /^\s*\[[^\]]+\]\s*$/.test(line) && line.trim().slice(1, -1).trim().toLowerCase() === section)
  if (header < 0) return null
  let end = lines.length
  for (let i = header + 1; i < lines.length; i += 1) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[i])) {
      end = i
      break
    }
  }
  return { start: header + 1, end }
}

function splitLines(text: string): { lines: string[]; eol: string; trailing: boolean } {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const trailing = /\r?\n$/.test(text)
  const lines = text.split(/\r?\n/)
  if (trailing) lines.pop()
  return { lines, eol, trailing }
}

function joinLines(lines: string[], eol: string, trailing: boolean): string {
  return lines.join(eol) + (trailing ? eol : '')
}

/**
 * 只回写受管项：按段定位，先替换生效行 / 注释行，缺失的追加到该段末尾；
 * 段不存在时在文件末尾补一个段。其余行（注释、用户自加配置）原样保留。
 */
export function patchMysqlIni(text: string, entries: MysqlIniEntry[]): string {
  const { lines, eol, trailing } = splitLines(text)
  const sections = sectionOfLines(lines)
  const replacements = new Map<number, string>()
  const removed = new Set<number>()
  const inserts = new Map<number, string[]>()
  const missingSections = new Map<string, string[]>()

  for (const entry of entries) {
    const section = entry.section.toLowerCase()
    const key = entry.key.toLowerCase()
    const line = `${key} = ${entry.value}`
    const bounds = sectionBounds(lines, section)
    if (!bounds) {
      const list = missingSections.get(section) ?? []
      list.push(line)
      missingSections.set(section, list)
      continue
    }
    let active = -1
    let commented = -1
    for (let i = bounds.start; i < bounds.end; i += 1) {
      if (sections[i] !== section) continue
      const parsed = parseDirective(lines[i])
      if (!parsed || parsed.key !== key) continue
      if (parsed.commented) {
        if (commented < 0) commented = i
      } else if (active < 0) {
        active = i
      } else {
        removed.add(i)
      }
    }
    if (active >= 0) replacements.set(active, line)
    else if (commented >= 0) replacements.set(commented, line)
    else {
      const list = inserts.get(bounds.end) ?? []
      list.push(line)
      inserts.set(bounds.end, list)
    }
  }

  const output: string[] = []
  for (let i = 0; i <= lines.length; i += 1) {
    const pending = inserts.get(i)
    if (pending) output.push(...pending)
    if (i === lines.length) break
    const replacement = replacements.get(i)
    if (replacement) output.push(replacement)
    else if (!removed.has(i)) output.push(lines[i])
  }

  if (missingSections.size) {
    if (output.length) output.push('')
    for (const [name, list] of missingSections) {
      output.push(`[${name}]`, ...list)
    }
  }
  return joinLines(output, eol, trailing)
}

const NUMERIC_KEYS: Array<[string, keyof Pick<MysqlConfig, 'maxConnections' | 'longQueryTime'>]> = [
  ['max_connections', 'maxConnections'],
  ['long_query_time', 'longQueryTime']
]

const TEXT_KEYS: Array<[string, keyof Pick<MysqlConfig, 'maxAllowedPacket' | 'innodbBufferPoolSize' | 'characterSet' | 'collation' | 'sqlMode'>]> = [
  ['max_allowed_packet', 'maxAllowedPacket'],
  ['innodb_buffer_pool_size', 'innodbBufferPoolSize'],
  ['character-set-server', 'characterSet'],
  ['collation-server', 'collation'],
  ['sql_mode', 'sqlMode']
]

/** 解析 my.ini 中由界面管理的值；文件里没有的键不出现在结果里 */
export function parseManagedMysqlIni(text: string): Partial<MysqlConfig> {
  const lines = text.split(/\r?\n/)
  const sections = sectionOfLines(lines)
  const values = new Map<string, string>()
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseDirective(lines[i])
    if (!parsed || parsed.commented) continue
    if (sections[i] !== 'mysqld') continue
    if (!values.has(parsed.key)) values.set(parsed.key, directiveValue(lines[i]))
  }

  const result: Partial<MysqlConfig> = {}
  for (const [key, field] of NUMERIC_KEYS) {
    const value = values.get(key)
    if (value == null) continue
    const num = Number.parseFloat(value)
    if (Number.isFinite(num)) result[field] = field === 'longQueryTime' ? num : Math.round(num)
  }
  for (const [key, field] of TEXT_KEYS) {
    const value = values.get(key)
    if (value) result[field] = value
  }
  const slow = values.get('slow_query_log')
  if (slow != null) result.slowQueryLog = /^(1|on|true|yes)$/i.test(slow.trim())
  return result
}

/**
 * 把模板里当前 ini 缺少的项以注释追加到对应段末尾，方便搜索默认项；
 * 现有生效行一行不改，注释行不重复追加。
 */
export function completeMysqlIniText(text: string): { text: string; added: number } {
  const { lines, eol, trailing } = splitLines(text)
  const sections = sectionOfLines(lines)
  const present = new Set<string>()
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseDirective(lines[i])
    if (!parsed) continue
    const section = sections[i]
    if (!section) continue
    present.add(`${section}:${parsed.key}`)
  }

  const template = splitLines(MYSQL_INI_TEMPLATE)
  const templateSections = sectionOfLines(template.lines)
  const seen = new Set<string>()
  const missing = new Map<string, string[]>()
  let added = 0
  for (let i = 0; i < template.lines.length; i += 1) {
    const parsed = parseDirective(template.lines[i])
    const section = templateSections[i]
    if (!parsed || !section) continue
    const id = `${section}:${parsed.key}`
    if (seen.has(id)) continue
    seen.add(id)
    if (present.has(id)) continue
    const list = missing.get(section) ?? []
    list.push(`#${template.lines[i].trim().replace(/^[;#]+\s*/, '')}`)
    missing.set(section, list)
    added += 1
  }
  if (!added) return { text, added: 0 }

  const inserts = new Map<number, string[]>()
  const appended: string[] = []
  for (const [section, list] of missing) {
    const bounds = sectionBounds(lines, section)
    if (!bounds) {
      if (appended.length) appended.push('')
      appended.push(`[${section}]`, ...list)
      continue
    }
    const existing = inserts.get(bounds.end) ?? []
    existing.push(...list)
    inserts.set(bounds.end, existing)
  }

  const output: string[] = []
  for (let i = 0; i <= lines.length; i += 1) {
    const pending = inserts.get(i)
    if (pending) output.push(...pending)
    if (i === lines.length) break
    output.push(lines[i])
  }
  if (appended.length) {
    if (output.length) output.push('')
    output.push(...appended)
  }
  return { text: joinLines(output, eol, trailing), added }
}
