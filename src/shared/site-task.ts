import type {
  GlobalTaskConfig,
  SiteTaskConfig,
  SiteTaskKind,
  SiteTaskRunner,
  TaskScriptConfig
} from './types'

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const COMMAND_MAX = 2000
const NAME_MAX = 40
const NOTE_MAX = 200
const CRON_MAX = 100

export function taskDefaultName(kind: SiteTaskKind): string {
  return kind === 'cron' ? '定时任务' : '队列进程'
}

/** 校验命令文本：单行、非空、长度受限；返回 trim 后的值，非法时返回空串 */
export function normalizeTaskCommand(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  if (!text || text.length > COMMAND_MAX) return ''
  if (/[\r\n\0]/.test(text)) return ''
  return text
}

function normalizeScriptId(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return ID_PATTERN.test(text) ? text : ''
}

/**
 * 读取 settings 时的脚本归一化：非法条目返回 null（丢弃）。
 * 名称与命令缺一不可，`seenIds` 用于同批去重。
 */
export function normalizeTaskScript(
  raw: unknown,
  seenIds: Set<string> = new Set()
): TaskScriptConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const name = typeof value.name === 'string' ? value.name.trim().slice(0, NAME_MAX) : ''
  const command = normalizeTaskCommand(value.command)
  if (!ID_PATTERN.test(id) || seenIds.has(id) || !name || !command) return null
  seenIds.add(id)

  const now = Date.now()
  const note = typeof value.note === 'string' ? value.note.trim().slice(0, NOTE_MAX) : ''
  const createdAt = Number(value.createdAt)
  const updatedAt = Number(value.updatedAt)
  return {
    id,
    name,
    runner: value.runner === 'node' ? 'node' : 'php',
    command,
    note,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
  }
}

/**
 * 读取 settings 时的任务归一化：非法条目返回 null（丢弃）。
 * `seenIds` 用于同批去重；`siteIds` 用于丢弃站点已不存在的孤儿任务。
 * 引用脚本（scriptId 非空）时命令可以为空，表示跟随脚本最新命令。
 */
export function normalizeSiteTask(
  raw: unknown,
  siteIds: Set<string>,
  seenIds: Set<string> = new Set()
): SiteTaskConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const kind = value.kind === 'cron' || value.kind === 'queue' ? value.kind : null
  const runner: SiteTaskRunner = value.runner === 'node' ? 'node' : 'php'
  const siteId = typeof value.siteId === 'string' ? value.siteId.trim() : ''
  const command = normalizeTaskCommand(value.command)
  const scriptId = normalizeScriptId(value.scriptId)
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  if (!kind || !siteId || !siteIds.has(siteId)) return null
  if (!command && !scriptId) return null
  if (!ID_PATTERN.test(id) || seenIds.has(id)) return null
  seenIds.add(id)

  const now = Date.now()
  const nameText = typeof value.name === 'string' ? value.name.trim().slice(0, NAME_MAX) : ''
  const cronText = typeof value.cron === 'string' ? value.cron.trim().slice(0, CRON_MAX) : ''
  const createdAt = Number(value.createdAt)
  const updatedAt = Number(value.updatedAt)

  return {
    id,
    siteId,
    kind,
    runner,
    scriptId,
    name: nameText || taskDefaultName(kind),
    command,
    cron: kind === 'cron' ? cronText : '',
    enabled: kind === 'cron' ? value.enabled !== false : false,
    autoStart: kind === 'queue' ? value.autoStart !== false : false,
    autoRestart: kind === 'queue' ? value.autoRestart !== false : false,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
  }
}

/**
 * 判断是否为 Windows 绝对路径（盘符或 UNC）。全局任务的执行目录只接受这两种写法，
 * 不接受相对路径与环境变量，避免执行时落到别处。
 */
export function isAbsoluteTaskDir(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value)
}

/**
 * 读取 settings 时的全局任务归一化：非法条目返回 null（丢弃）。
 * 与站点任务不同，必须带绝对路径 `cwd`；目录是否存在交给保存与执行时校验，
 * 这里只保留配置，避免目录临时不可用时把任务丢掉。
 */
export function normalizeGlobalTask(
  raw: unknown,
  seenIds: Set<string> = new Set()
): GlobalTaskConfig | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const kind = value.kind === 'cron' || value.kind === 'queue' ? value.kind : null
  const runner: SiteTaskRunner = value.runner === 'node' ? 'node' : 'php'
  const command = normalizeTaskCommand(value.command)
  const scriptId = normalizeScriptId(value.scriptId)
  const id = typeof value.id === 'string' ? value.id.trim() : ''
  const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : ''
  if (!kind) return null
  if (!command && !scriptId) return null
  if (!cwd || !isAbsoluteTaskDir(cwd)) return null
  if (!ID_PATTERN.test(id) || seenIds.has(id)) return null
  seenIds.add(id)

  const now = Date.now()
  const nameText = typeof value.name === 'string' ? value.name.trim().slice(0, NAME_MAX) : ''
  const cronText = typeof value.cron === 'string' ? value.cron.trim().slice(0, CRON_MAX) : ''
  const createdAt = Number(value.createdAt)
  const updatedAt = Number(value.updatedAt)

  return {
    id,
    kind,
    runner,
    scriptId,
    name: nameText || taskDefaultName(kind),
    command,
    cwd,
    cron: kind === 'cron' ? cronText : '',
    enabled: kind === 'cron' ? value.enabled !== false : false,
    autoStart: kind === 'queue' ? value.autoStart !== false : false,
    autoRestart: kind === 'queue' ? value.autoRestart !== false : false,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? createdAt : now,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : now
  }
}

/**
 * 拆分传给 php.exe / node.exe 的参数：只按空白与引号，双引号内支持 \" 与 \\，单引号原样。
 * 不解析变量、管道、通配；永远不经过 shell。
 */
export function splitCommandLine(text: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false

  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote === '"') {
      if (char === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += text[i + 1]
        i += 1
        started = true
        continue
      }
      if (char === '"') {
        quote = null
        continue
      }
      current += char
      started = true
      continue
    }
    if (quote === "'") {
      if (char === "'") {
        quote = null
        continue
      }
      current += char
      started = true
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }

  if (quote) throw new Error('命令中的引号没有闭合')
  if (started) args.push(current)
  return args
}
