import { spawn, execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { join } from 'node:path'
import { dialog } from 'electron'
import { getMysqlPassword, getSettings, setMysqlPassword } from '../store'
import { homeDir } from '../paths'
import { compareVersions, isInstalled, resolveActive, versionDir } from './runtime-manager'
import { manager, readPrefixedLogs } from './process-manager'
import type {
  CreateAccountInput,
  MysqlAccount,
  MysqlColumn,
  MysqlLogs,
  MysqlOverview,
  MysqlQueryResult,
  MysqlTableData
} from '../../shared/types'

interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/** 单次查询超时（秒 → 毫秒） */
function queryTimeoutMs(): number {
  return getSettings().config.runtime.queryTimeoutSec * 1000
}

function dumpTimeoutMs(): number {
  return getSettings().config.runtime.dumpTimeoutMin * 60_000
}

/** 单次查询最多回传的行数，避免大结果把界面拖死 */
function maxRows(): number {
  return getSettings().config.runtime.maxRows
}

function previewRows(): number {
  return getSettings().config.runtime.tablePreviewRows
}

interface Connection {
  version: string
  port: number
  password: string
}

/** MySQL 管理面板当前操作的版本；为空时跟随默认版本 */
let selectedVersion: string | null = null

function portOf(version: string): number {
  const { ports, mysqlPorts } = getSettings()
  return mysqlPorts[version] ?? ports.mysql
}

function targetVersion(): string {
  if (selectedVersion && isInstalled('mysql', selectedVersion)) return selectedVersion
  const active = resolveActive('mysql')
  if (!active) throw new Error('MySQL 还没有安装任何版本')
  return active
}

function mysqlExe(version: string): string {
  return join(versionDir('mysql', version), 'bin', 'mysql.exe')
}

function dumpExe(version: string): string {
  return join(versionDir('mysql', version), 'bin', 'mysqldump.exe')
}

function requireRunning(): Connection {
  const version = targetVersion()
  if (!manager.isVersionRunning('mysql', version)) throw new Error(`请先启动 MySQL ${version}`)
  return { version, port: portOf(version), password: getMysqlPassword(version) }
}

function exec(
  exe: string,
  args: string[],
  password: string,
  timeout = queryTimeoutMs(),
  signal?: AbortSignal
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      {
        timeout,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
        signal,
        env: { ...process.env, MYSQL_PWD: password }
      },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new Error(`找不到 MySQL 客户端：${exe}`))
          return
        }
        const rawCode = error ? (error as { code?: unknown }).code : 0
        resolve({
          code: error ? (typeof rawCode === 'number' ? rawCode : 1) : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? ''
        })
      }
    )
  })
}

function execWithFile(
  exe: string,
  args: string[],
  password: string,
  file: string,
  signal?: AbortSignal
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      windowsHide: true,
      env: { ...process.env, MYSQL_PWD: password },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const onAbort = (): void => {
      child.kill()
    }
    if (signal?.aborted) onAbort()
    signal?.addEventListener('abort', onAbort)
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), dumpTimeoutMs())
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code: code ?? 1, stdout, stderr })
    })
    const stream = createReadStream(file)
    stream.on('error', (error) => {
      clearTimeout(timer)
      child.kill()
      reject(error)
    })
    stream.pipe(child.stdin)
    child.stdin?.on('error', () => undefined)
  })
}

function clientArgs(port: number, extra: string[]): string[] {
  return [
    '-h',
    '127.0.0.1',
    '-P',
    String(port),
    '-u',
    'root',
    '--default-character-set=utf8mb4',
    '--batch',
    ...extra
  ]
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function ident(value: string): string {
  return `\`${value.replace(/`/g, '``')}\``
}

function cleanError(stderr: string): string {
  const lines = stderr
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('mysql: [Warning]') && !line.startsWith('mysqldump: [Warning]'))
  return lines.join('\n') || 'MySQL 执行失败'
}

function unescapeField(value: string): string {
  return value.replace(/\\(.)/g, (_match, ch: string) => {
    if (ch === 't') return '\t'
    if (ch === 'n') return '\n'
    if (ch === '0') return '\0'
    return ch
  })
}

function parseTable(output: string): MysqlQueryResult {
  const text = output.replace(/\r\n/g, '\n').replace(/\n+$/, '')
  if (!text.trim()) return { columns: [], rows: [], truncated: false }
  const lines = text.split('\n')
  const columns = lines[0].split('\t').map(unescapeField)
  let rows = lines.slice(1).map((line) => line.split('\t').map(unescapeField))
  let truncated = false
  if (rows.length > maxRows()) {
    rows = rows.slice(0, maxRows())
    truncated = true
  }
  return { columns, rows, truncated }
}

async function query(sql: string, database?: string, password?: string): Promise<MysqlQueryResult> {
  const connection = requireRunning()
  const args = clientArgs(connection.port, database ? [database, '-e', sql] : ['-e', sql])
  const result = await exec(mysqlExe(connection.version), args, password ?? connection.password)
  if (result.code !== 0) throw new Error(cleanError(result.stderr))
  return parseTable(result.stdout)
}

async function runStatement(sql: string, password?: string): Promise<void> {
  await query(sql, undefined, password)
}

export async function mysqlOverview(): Promise<MysqlOverview> {
  const version = selectedVersion && isInstalled('mysql', selectedVersion) ? selectedVersion : resolveActive('mysql')
  if (!version) {
    return {
      installed: false,
      running: false,
      port: getSettings().ports.mysql,
      version: '',
      passwordSet: false,
      reachable: false
    }
  }
  const port = portOf(version)
  const password = getMysqlPassword(version)
  const running = manager.isVersionRunning('mysql', version)
  let reachable = false
  if (running) {
    try {
      const result = await exec(mysqlExe(version), clientArgs(port, ['-e', 'SELECT 1']), password)
      reachable = result.code === 0
    } catch {
      reachable = false
    }
  }
  return {
    installed: true,
    running,
    port,
    version,
    passwordSet: Boolean(password),
    reachable
  }
}

/** 切换管理面板操作的 MySQL 版本（主面板版本列表的「管理」入口） */
export async function selectMysql(version: string): Promise<MysqlOverview> {
  if (!isInstalled('mysql', version)) throw new Error(`MySQL ${version} 尚未安装`)
  selectedVersion = version
  return mysqlOverview()
}

/** 修改 root 密码；用传入的当前密码连接，成功后同步到 settings（空串表示清空密码） */
export async function setRootPassword(currentPassword: string, newPassword: string): Promise<void> {
  const connection = requireRunning()
  // ALTER USER 从 5.7.6 才有；5.6 及更早用 SET PASSWORD，空串同样可用于清空
  const sql =
    compareVersions(connection.version, '5.7.6') < 0
      ? `SET PASSWORD FOR 'root'@'localhost' = PASSWORD(${quote(newPassword)})`
      : `ALTER USER 'root'@'localhost' IDENTIFIED BY ${quote(newPassword)}`
  const result = await exec(
    mysqlExe(connection.version),
    clientArgs(connection.port, ['-e', sql]),
    currentPassword
  )
  if (result.code !== 0) throw new Error(cleanError(result.stderr))
  setMysqlPassword(connection.version, newPassword)
}

export async function listAccounts(): Promise<MysqlAccount[]> {
  const result = await query('SELECT user, host FROM mysql.user ORDER BY user, host')
  return result.rows
    .filter((row) => row.length >= 2)
    .map((row) => ({ user: row[0], host: row[1] }))
}

export async function createAccount(input: CreateAccountInput): Promise<void> {
  const user = input.user.trim()
  const host = input.host.trim() || 'localhost'
  if (!/^[A-Za-z0-9_.-]{1,32}$/.test(user)) {
    throw new Error('用户名只能包含字母、数字、下划线、点、短横线，长度 1-32')
  }
  if (!host || /[\s'"]/.test(host)) throw new Error('主机名不合法')
  if (input.database && !/^[A-Za-z0-9_$-]{1,64}$/.test(input.database)) {
    throw new Error('数据库名不合法')
  }
  const scope = input.database ? `${ident(input.database)}.*` : '*.*'
  const privileges = input.readOnly ? 'SELECT' : 'ALL PRIVILEGES'
  const sql = [
    `CREATE USER ${quote(user)}@${quote(host)} IDENTIFIED BY ${quote(input.password)}`,
    `GRANT ${privileges} ON ${scope} TO ${quote(user)}@${quote(host)}`,
    'FLUSH PRIVILEGES'
  ].join('; ')
  await runStatement(sql)
}

export async function dropAccount(user: string, host: string): Promise<void> {
  if (!user || !host) throw new Error('账号信息不完整')
  await runStatement(`DROP USER ${quote(user)}@${quote(host)}`)
}

export async function listDatabases(): Promise<string[]> {
  const result = await query('SHOW DATABASES')
  return result.rows.map((row) => row[0]).filter((name) => Boolean(name))
}

export async function createDatabase(name: string): Promise<void> {
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(name)) {
    throw new Error('数据库名只能包含字母、数字、下划线、$、短横线，长度 1-64')
  }
  await runStatement(
    `CREATE DATABASE IF NOT EXISTS ${ident(name)} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`
  )
}

export async function listTables(database: string): Promise<string[]> {
  if (!database) throw new Error('请先选择数据库')
  const result = await query(`SHOW TABLES FROM ${ident(database)}`)
  return result.rows.map((row) => row[0]).filter((name) => Boolean(name))
}

export async function getTable(database: string, table: string, limit = previewRows()): Promise<MysqlTableData> {
  if (!database || !table) throw new Error('缺少数据库或表名')
  const structure = await query(`SHOW COLUMNS FROM ${ident(database)}.${ident(table)}`)
  const columns: MysqlColumn[] = structure.rows.map((row) => ({
    field: row[0] ?? '',
    type: row[1] ?? '',
    nullable: (row[2] ?? '').toUpperCase() === 'YES',
    key: row[3] ?? '',
    default: row[4] === undefined || row[4] === 'NULL' ? null : row[4],
    extra: row[5] ?? ''
  }))
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), maxRows())
  const data = await query(`SELECT * FROM ${ident(database)}.${ident(table)} LIMIT ${safeLimit}`)
  return { columns, rows: data.rows, truncated: data.truncated }
}

export async function runSql(sql: string, database: string): Promise<MysqlQueryResult> {
  const text = sql.trim()
  if (!text) throw new Error('SQL 不能为空')
  return query(text, database || undefined)
}

/** 导出 SQL；targetPath 为空时弹保存对话框（自动化测试可显式传路径） */
export async function exportSql(
  databases: string[],
  targetPath?: string,
  signal?: AbortSignal
): Promise<string> {
  const connection = requireRunning()
  const targets = databases.map((name) => name.trim()).filter(Boolean)
  if (!targets.length) throw new Error('没有可导出的数据库')

  let filePath = targetPath?.trim() ?? ''
  if (!filePath) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')
    const picked = await dialog.showSaveDialog({
      title: '导出 SQL',
      defaultPath: join(homeDir, `devdock-${stamp}.sql`),
      filters: [{ name: 'SQL 文件', extensions: ['sql'] }]
    })
    if (picked.canceled || !picked.filePath) return ''
    filePath = picked.filePath
  }

  // 单库导出不带 --databases，文件里不会写 CREATE DATABASE / USE，可导入到任意目标库
  const dbArgs = targets.length > 1 ? ['--databases', ...targets] : targets
  const args = [
    '-h',
    '127.0.0.1',
    '-P',
    String(connection.port),
    '-u',
    'root',
    '--default-character-set=utf8mb4',
    ...dbArgs,
    `--result-file=${filePath}`
  ]
  const result = await exec(dumpExe(connection.version), args, connection.password, dumpTimeoutMs(), signal)
  if (result.code !== 0) throw new Error(cleanError(result.stderr))
  return filePath
}

/** 导入 SQL；sourcePath 为空时弹文件选择框（自动化测试可显式传路径） */
export async function importSql(
  database: string,
  sourcePath?: string,
  signal?: AbortSignal
): Promise<string> {
  const connection = requireRunning()
  let file = sourcePath?.trim() ?? ''
  if (!file) {
    const picked = await dialog.showOpenDialog({
      title: '导入 SQL',
      filters: [{ name: 'SQL 文件', extensions: ['sql'] }],
      properties: ['openFile']
    })
    if (picked.canceled || !picked.filePaths.length) return ''
    file = picked.filePaths[0]
  }

  const args = clientArgs(connection.port, database ? [database] : [])
  const result = await execWithFile(mysqlExe(connection.version), args, connection.password, file, signal)
  if (result.code !== 0) throw new Error(cleanError(result.stderr))
  return file
}

export function mysqlLogs(): MysqlLogs {
  return {
    error: readPrefixedLogs('mysql-error', 400),
    slow: readPrefixedLogs('mysql-slow', 400)
  }
}
