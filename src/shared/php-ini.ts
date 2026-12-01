import type { PhpConfig } from './types'

/** 界面表单管理的标量键；保存时只回写这些键，其余行原样保留 */
const SCALAR_KEYS: Array<[string, keyof Pick<PhpConfig, 'timezone' | 'memoryLimit' | 'uploadMaxFilesize' | 'postMaxSize' | 'maxExecutionTime' | 'maxInputTime'>]> = [
  ['date.timezone', 'timezone'],
  ['memory_limit', 'memoryLimit'],
  ['upload_max_filesize', 'uploadMaxFilesize'],
  ['post_max_size', 'postMaxSize'],
  ['max_execution_time', 'maxExecutionTime'],
  ['max_input_time', 'maxInputTime']
]

interface Assignment {
  key: string
  value: string
}

/** 去掉值后面的行内注释（引号内的 ; 不算注释） */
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
    if (char === ';') return raw.slice(0, i).trim()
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

function parseAssignment(line: string): Assignment | null {
  const text = line.trim()
  if (!text || text.startsWith(';') || text.startsWith('[')) return null
  const eq = text.indexOf('=')
  if (eq <= 0) return null
  const key = text.slice(0, eq).trim()
  if (!/^[A-Za-z0-9_.\-/]+$/.test(key)) return null
  return { key, value: stripComment(text.slice(eq + 1)) }
}

/** 只认识 ext 目录里的裸文件名；带路径的扩展行视为用户自维护，不纳入管理 */
function extensionName(value: string): string | null {
  const bare = unquote(value).trim()
  if (!bare || /[\\/]/.test(bare)) return null
  return bare.replace(/^php_/i, '').replace(/\.dll$/i, '')
}

function isOpcacheExtension(value: string): boolean {
  const base = unquote(value).split(/[\\/]/).pop()?.toLowerCase() ?? ''
  return /^(php_)?opcache\.dll$/.test(base)
}

function isOn(value: string): boolean {
  return /^(1|on|true|yes)$/i.test(value.trim())
}

/** 解析 ini 中由界面管理的值；文件里没有的键不出现在结果里 */
export function parseManagedPhpIni(text: string): Partial<PhpConfig> {
  const values = new Map<string, string>()
  const extensions: string[] = []
  let opcache: boolean | undefined
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseAssignment(line)
    if (!parsed) continue
    const key = parsed.key.toLowerCase()
    if (key === 'extension' || key === 'zend_extension') {
      if (isOpcacheExtension(parsed.value)) {
        opcache = true
        continue
      }
      // xdebug 等非 opcache 的 zend_extension 由用户维护，保留原行、不进表单
      if (key === 'zend_extension') continue
      const name = extensionName(parsed.value)
      if (name && !extensions.includes(name)) extensions.push(name)
      continue
    }
    values.set(key, unquote(parsed.value))
  }
  const result: Partial<PhpConfig> = { extensions }
  for (const [key, field] of SCALAR_KEYS) {
    const value = values.get(key)
    if (value == null) continue
    if (field === 'maxExecutionTime' || field === 'maxInputTime') {
      const num = Number.parseInt(value, 10)
      if (Number.isFinite(num)) result[field] = num
    } else if (value) {
      result[field] = value
    }
  }
  const opcacheFlag = values.get('opcache.enable')
  if (opcacheFlag != null) opcache = isOn(opcacheFlag)
  if (opcache != null) result.opcache = opcache
  return result
}

/** [PHP] 段结束位置（下一个段头或文件末尾），用于插入缺失的受管项 */
function phpSectionEnd(lines: string[]): number {
  const start = lines.findIndex((line) => /^\s*\[PHP\]\s*$/i.test(line))
  if (start < 0) return lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[.+\]\s*$/.test(lines[i])) return i
  }
  return lines.length
}

/**
 * 只回写界面管理的键与扩展行：
 * - 已有的受管键原位替换，重复的删掉；
 * - 缺失的键插到 [PHP] 段末尾；
 * - 只管理裸文件名的 extension= 行与 opcache 的 zend_extension；
 * - 其他行（注释、用户自加配置、带路径的扩展）原样保留。
 */
export function patchManagedPhpIni(text: string, config: PhpConfig, extensionLines: string[]): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingEol = /\r?\n$/.test(text)
  const lines = text.split(/\r?\n/)
  if (hadTrailingEol) lines.pop()

  const replacements = new Map<number, string[]>()
  const removed = new Set<number>()
  const missing: string[] = []

  for (const [key, field] of SCALAR_KEYS) {
    const value = String(config[field])
    let found = false
    for (let i = 0; i < lines.length; i += 1) {
      const parsed = parseAssignment(lines[i])
      if (!parsed || parsed.key.toLowerCase() !== key) continue
      if (found) removed.add(i)
      else {
        replacements.set(i, [`${key} = ${value}`])
        found = true
      }
    }
    if (!found) missing.push(`${key} = ${value}`)
  }

  {
    const key = 'opcache.enable'
    let found = false
    for (let i = 0; i < lines.length; i += 1) {
      const parsed = parseAssignment(lines[i])
      if (!parsed || parsed.key.toLowerCase() !== key) continue
      if (found) removed.add(i)
      else {
        replacements.set(i, [`${key} = ${config.opcache ? '1' : '0'}`])
        found = true
      }
    }
    if (!found) missing.push(`${key} = ${config.opcache ? '1' : '0'}`)
  }

  let extensionInserted = false
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseAssignment(lines[i])
    if (!parsed) continue
    const key = parsed.key.toLowerCase()
    if (key === 'zend_extension') {
      if (!isOpcacheExtension(parsed.value)) continue
    } else if (key !== 'extension') {
      continue
    }
    if (extensionName(parsed.value) === null && key === 'extension') continue
    if (extensionInserted) removed.add(i)
    else {
      replacements.set(i, [...extensionLines])
      extensionInserted = true
    }
  }

  const insertAt = new Map<number, string[]>()
  const anchor = phpSectionEnd(lines)
  const block: string[] = []
  if (missing.length) block.push(...missing)
  if (!extensionInserted && extensionLines.length) {
    if (block.length) block.push('')
    block.push(...extensionLines)
  }
  if (block.length) insertAt.set(anchor, block)

  const output: string[] = []
  for (let i = 0; i <= lines.length; i += 1) {
    const inserts = insertAt.get(i)
    if (inserts) output.push(...inserts)
    if (i === lines.length) break
    const replacement = replacements.get(i)
    if (replacement) output.push(...replacement)
    else if (!removed.has(i)) output.push(lines[i])
  }
  const body = output.join(eol)
  return hadTrailingEol ? body + eol : body
}
