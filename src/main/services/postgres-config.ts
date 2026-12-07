import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { shell } from 'electron'
import { getPgConfig, normalizePgConfig, setPgConfig } from '../store'
import { postgresDataDir } from '../paths'
import { isInstalled } from './runtime-manager'
import type { PgConfig, PgConfigState } from '../../shared/types'

const BLOCK_BEGIN = '# >>> DevDock managed >>>'
const BLOCK_END = '# <<< DevDock managed <<<'

const DEFAULT_PG_CONFIG: PgConfig = {
  maxConnections: 100,
  sharedBuffers: '128MB',
  workMem: '4MB',
  maintenanceWorkMem: '64MB',
  effectiveCacheSize: '4GB'
}

export function pgConfPath(version: string): string {
  return join(postgresDataDir(version), 'postgresql.conf')
}

/** 从 postgresql.conf 里读取受管键（取最后一次出现的值） */
function parseConf(text: string): Partial<PgConfig> {
  const read = (key: string): string | null => {
    const pattern = new RegExp(`^\\s*${key}\\s*=\\s*'?([^'\\s#]+)'?`, 'gim')
    let last: string | null = null
    let match: RegExpExecArray | null
    while ((match = pattern.exec(text))) last = match[1]
    return last
  }
  const parts: Partial<PgConfig> = {}
  const max = Number(read('max_connections'))
  if (Number.isInteger(max) && max > 0) parts.maxConnections = max
  for (const [key, field] of [
    ['shared_buffers', 'sharedBuffers'],
    ['work_mem', 'workMem'],
    ['maintenance_work_mem', 'maintenanceWorkMem'],
    ['effective_cache_size', 'effectiveCacheSize']
  ] as [string, 'sharedBuffers' | 'workMem' | 'maintenanceWorkMem' | 'effectiveCacheSize'][]) {
    const value = read(key)
    if (value) parts[field] = value
  }
  return parts
}

function managedBlock(config: PgConfig): string {
  return [
    BLOCK_BEGIN,
    `max_connections = ${config.maxConnections}`,
    `shared_buffers = '${config.sharedBuffers}'`,
    `work_mem = '${config.workMem}'`,
    `maintenance_work_mem = '${config.maintenanceWorkMem}'`,
    `effective_cache_size = '${config.effectiveCacheSize}'`,
    BLOCK_END,
    ''
  ].join('\n')
}

/** 删除旧的 DevDock 管理块后追加新块；同名键最后一次出现生效 */
function replaceBlock(text: string, config: PgConfig): string {
  const start = text.indexOf(BLOCK_BEGIN)
  let body = text
  if (start >= 0) {
    const end = text.indexOf(BLOCK_END, start)
    body = end >= 0 ? `${text.slice(0, start)}${text.slice(end + BLOCK_END.length)}` : text.slice(0, start)
  }
  return `${body.replace(/\s*$/, '')}\n\n${managedBlock(config)}`
}

export function pgConfigState(version: string): PgConfigState {
  if (!isInstalled('postgresql', version)) throw new Error(`PostgreSQL ${version} 尚未安装`)
  const file = pgConfPath(version)
  const fromFile = existsSync(file)
  if (!fromFile) {
    return {
      version,
      installed: true,
      confPath: file,
      fromFile: false,
      config: normalizePgConfig(getPgConfig(version) ?? DEFAULT_PG_CONFIG)
    }
  }
  const text = readFileSync(file, 'utf8')
  return {
    version,
    installed: true,
    confPath: file,
    fromFile: true,
    config: normalizePgConfig({ ...DEFAULT_PG_CONFIG, ...getPgConfig(version), ...parseConf(text) })
  }
}

/** 把设置写进数据目录的 postgresql.conf；首次启动 initdb 之后才会调用到 */
export function applyPgConfig(version: string): void {
  const file = pgConfPath(version)
  if (!existsSync(file)) return
  const config = normalizePgConfig(getPgConfig(version) ?? DEFAULT_PG_CONFIG)
  writeFileSync(file, replaceBlock(readFileSync(file, 'utf8'), config), 'utf8')
}

export function savePgConfig(version: string, raw: unknown): PgConfigState {
  if (!isInstalled('postgresql', version)) throw new Error(`PostgreSQL ${version} 尚未安装`)
  const config = normalizePgConfig(raw)
  setPgConfig(version, config)
  applyPgConfig(version)
  return pgConfigState(version)
}

function spawnNotepad(file: string): void {
  const child = spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' })
  child.unref()
}

/** Windows 是否给 .conf 配了打开方式（用户选择或 HKCR 扩展关联） */
function hasConfHandler(): boolean {
  const query = (args: string[]): string => {
    const result = spawnSync('reg', args, { windowsHide: true, encoding: 'utf8', timeout: 8000 })
    return result.status === 0 ? `${result.stdout || ''}` : ''
  }
  const choice = query([
    'query',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.conf\\UserChoice',
    '/v',
    'ProgId'
  ])
  if (/ProgId\s+REG_SZ\s+\S+/.test(choice)) return true
  const extension = query(['query', 'HKCR\\.conf', '/ve'])
  return /REG_SZ\s+\S+/.test(extension)
}

export async function openPgConf(version: string): Promise<void> {
  const file = pgConfPath(version)
  if (!existsSync(file)) {
    throw new Error('数据目录尚未初始化：先启动一次 PostgreSQL，再打开 postgresql.conf')
  }
  // 没有关联程序时 shell.openPath 会弹系统「打开方式」选择框，直接退回记事本更符合预期
  if (!hasConfHandler()) {
    spawnNotepad(file)
    return
  }
  const failure = await shell.openPath(file)
  if (failure) spawnNotepad(file)
}
