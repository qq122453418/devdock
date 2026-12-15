import { spawn, execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream, cpSync, existsSync, mkdirSync, openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import net from 'node:net'
import { logsDir, mysqlDataDir, redisDataDir, runtimeDir, genDir, postgresDataDir } from '../paths'
import {
  getRedisConfig,
  getSettings,
  setNotice,
  setPhpPorts,
  setMysqlPorts,
  setRedisPorts,
  setMongoPorts,
  setPostgresPorts
} from '../store'
import { compareVersions, getBinary, isInstalled, resolveActive, versionDir } from './runtime-manager'
import { phpIniPath, writeConfig, myIniPath, nginxConfPath, mongoConfPath, NGINX_PORT } from './config-generator'
import { ensurePhpPorts } from './php-ports'
import { ensureMysqlPorts } from './mysql-ports'
import { assertMysqlRuntime } from './mysql-runtime'
import { ensureRedisPorts } from './redis-ports'
import { ensureMongoPorts } from './mongo-ports'
import { ensurePostgresPorts } from './postgres-ports'
import { applyPgConfig } from './postgres-config'
import { findPortOwner, processPath } from './port-owner'
import type { PortOwner } from './port-owner'
import type { ServiceKind, ServiceStatus } from '../../shared/types'

interface RunningEntry {
  /** 本次进程内 spawn 出来的子进程；接管残留进程时没有句柄 */
  child?: ChildProcess
  pid: number
  version: string
  port: number
  startedAt: number
  stream?: WriteStream
  adopted?: boolean
}

interface Spec {
  exe: string
  args: string[]
  cwd: string
  env?: Record<string, string>
  readyTimeout: number
}

const ALL_KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql']

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function probe(port: number, timeout = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

function execFileP(exe: string, args: string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { timeout, windowsHide: true, env: env ? { ...process.env, ...env } : process.env },
      (error, _stdout, stderr) => {
        if (error) {
          reject(new Error(`${exe} 执行失败：${stderr?.toString().trim() || error.message}`))
        } else {
          resolve()
        }
      }
    )
  })
}


const SERVICE_PROCESS: Record<ServiceKind, string> = {
  nginx: 'nginx.exe',
  php: 'php-cgi.exe',
  mysql: 'mysqld.exe',
  redis: 'redis-server.exe',
  mongodb: 'mongod.exe',
  postgresql: 'postgres.exe'
}

function portConflictMessage(kind: ServiceKind, port: number, owner: PortOwner | null): string {
  // Nginx 固定监听 80（D13），冲突时只能释放占用，不能建议改端口
  const canChangePort = kind !== 'nginx'
  if (!owner) {
    return canChangePort
      ? `端口 ${port} 已被其他程序占用，请修改 ${label(kind)} 的端口或先停止占用程序`
      : `端口 ${port} 已被其他程序占用；Nginx 固定监听 ${port}，请先停止占用程序后重试`
  }
  const who = `${owner.name || '未知进程'}，PID ${owner.pid}`
  const isSameService = owner.name.toLowerCase() === SERVICE_PROCESS[kind]
  if (!canChangePort) {
    const tail = isSameService
      ? '。该进程是 nginx.exe，可能是上次退出残留或其他实例，请先结束它后重试'
      : `；Nginx 固定监听 ${port}，请先停止该程序后重试`
    return `端口 ${port} 被 ${who} 占用${tail}`
  }
  const tail = isSameService
    ? `。该进程是 ${SERVICE_PROCESS[kind]}，可能是上次退出残留或其他实例，请先结束它或修改端口`
    : '，请先停止该程序或修改端口'
  return `端口 ${port} 被 ${who} 占用${tail}`
}

/** 从可执行文件路径判断是否属于本应用的 runtime/<kind>/<version>，返回版本号 */
function versionFromExe(kind: ServiceKind, exePath: string): string {
  const rel = relative(join(runtimeDir, kind), exePath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return ''
  const version = rel.split(/[\\/]/)[0]
  return /^\d+(?:\.\d+){2,3}$/.test(version) ? version : ''
}

/** 读取文件末尾若干行，避免超大日志整文件载入 */
export function readTail(file: string, lines: number): string {
  if (!existsSync(file)) return ''
  const maxBytes = 256 * 1024
  const size = statSync(file).size
  const start = Math.max(0, size - maxBytes)
  const length = size - start
  if (length <= 0) return ''
  const buffer = Buffer.alloc(length)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buffer, 0, length, start)
  } finally {
    closeSync(fd)
  }
  return buffer.toString('utf8').split(/\r?\n/).slice(-lines).join('\n')
}

/** MySQL / Redis 每个版本一份日志，读取时按文件名合并并标注来源 */
export function readPrefixedLogs(prefix: string, lines: number): string {
  let files: string[] = []
  try {
    files = readdirSync(logsDir)
      .filter((name) => name === `${prefix}.log` || (name.startsWith(`${prefix}-`) && name.endsWith('.log')))
      .sort()
  } catch {
    return ''
  }
  return files
    .map((name) => {
      const text = readTail(join(logsDir, name), lines)
      return text ? `--- ${basename(name)} ---\n${text}` : ''
    })
    .filter(Boolean)
    .join('\n')
}


class ProcessManager {
  private running = new Map<string, RunningEntry>()

  private phpKey(version: string): string {
    return `php:${version}`
  }

  private mysqlKey(version: string): string {
    return `mysql:${version}`
  }

  private redisKey(version: string): string {
    return `redis:${version}`
  }

  private mongoKey(version: string): string {
    return `mongodb:${version}`
  }

  private postgresKey(version: string): string {
    return `postgresql:${version}`
  }

  private phpKeys(): string[] {
    return [...this.running.keys()].filter((key) => key.startsWith('php:'))
  }

  private mysqlKeys(): string[] {
    return [...this.running.keys()].filter((key) => key.startsWith('mysql:'))
  }

  private redisKeys(): string[] {
    return [...this.running.keys()].filter((key) => key.startsWith('redis:'))
  }

  private mongoKeys(): string[] {
    return [...this.running.keys()].filter((key) => key.startsWith('mongodb:'))
  }

  private postgresKeys(): string[] {
    return [...this.running.keys()].filter((key) => key.startsWith('postgresql:'))
  }

  isRunning(kind: ServiceKind): boolean {
    if (kind === 'php') return this.phpKeys().length > 0
    if (kind === 'mysql') return this.mysqlKeys().length > 0
    if (kind === 'redis') return this.redisKeys().length > 0
    if (kind === 'mongodb') return this.mongoKeys().length > 0
    if (kind === 'postgresql') return this.postgresKeys().length > 0
    return this.running.has(kind)
  }

  /** 当前运行中的版本快照，用于下次启动时恢复 */
  runningVersions(): Partial<Record<ServiceKind, string[]>> {
    const result: Partial<Record<ServiceKind, string[]>> = {
      nginx: [],
      php: [],
      mysql: [],
      redis: [],
      mongodb: [],
      postgresql: []
    }
    for (const [key, entry] of this.running) {
      if (key === 'nginx') result.nginx = [entry.version]
      else if (key.startsWith('php:')) result.php!.push(entry.version)
      else if (key.startsWith('mysql:')) result.mysql!.push(entry.version)
      else if (key.startsWith('redis:')) result.redis!.push(entry.version)
      else if (key.startsWith('mongodb:')) result.mongodb!.push(entry.version)
      else if (key.startsWith('postgresql:')) result.postgresql!.push(entry.version)
    }
    result.php!.sort(compareVersions)
    result.mysql!.sort(compareVersions)
    result.redis!.sort(compareVersions)
    result.mongodb!.sort(compareVersions)
    result.postgresql!.sort(compareVersions)
    return result
  }

  isVersionRunning(kind: ServiceKind, version: string): boolean {
    if (kind === 'php') return this.running.has(this.phpKey(version))
    if (kind === 'mysql') return this.running.has(this.mysqlKey(version))
    if (kind === 'redis') return this.running.has(this.redisKey(version))
    if (kind === 'mongodb') return this.running.has(this.mongoKey(version))
    if (kind === 'postgresql') return this.running.has(this.postgresKey(version))
    return false
  }

  async getStatuses(): Promise<ServiceStatus[]> {
    const { ports, phpPorts, mysqlPorts, redisPorts, mongoPorts, postgresPorts } = getSettings()
    return ALL_KINDS.map((kind) => {
      if (
        kind === 'php' ||
        kind === 'mysql' ||
        kind === 'redis' ||
        kind === 'mongodb' ||
        kind === 'postgresql'
      ) {
        const keys =
          kind === 'php'
            ? this.phpKeys()
            : kind === 'mysql'
              ? this.mysqlKeys()
              : kind === 'redis'
                ? this.redisKeys()
                : kind === 'mongodb'
                  ? this.mongoKeys()
                  : this.postgresKeys()
        const entries = keys
          .map((key) => this.running.get(key)!)
          .sort((a, b) => compareVersions(b.version, a.version))
        const mapping =
          kind === 'php'
            ? phpPorts
            : kind === 'mysql'
              ? mysqlPorts
              : kind === 'redis'
                ? redisPorts
                : kind === 'mongodb'
                  ? mongoPorts
                  : postgresPorts
        const active = resolveActive(kind)
        const primary = entries.find((entry) => entry.version === active) ?? entries[0]
        return {
          kind,
          running: entries.length > 0,
          pid: primary?.pid,
          port: primary?.port ?? mapping[active] ?? ports[kind],
          version: active || primary?.version || '',
          startedAt: primary?.startedAt,
          instances: entries.map((entry) => ({
            version: entry.version,
            port: entry.port,
            pid: entry.pid
          }))
        }
      }
      const entry = this.running.get(kind)
      return {
        kind,
        running: Boolean(entry),
        pid: entry?.pid,
        port: kind === 'nginx' ? NGINX_PORT : ports[kind],
        version: entry?.version || resolveActive(kind),
        startedAt: entry?.startedAt
      }
    })
  }

  /** 启动时接管上次异常退出遗留的服务进程：只认 runtime 目录下、监听本应用端口的同名进程 */
  async adoptExisting(): Promise<void> {
    const adopted: string[] = []

    if (!this.running.has('nginx') && (await probe(NGINX_PORT))) {
      const owner = await findPortOwner(NGINX_PORT)
      if (owner && owner.name.toLowerCase() === SERVICE_PROCESS.nginx) {
        const version = versionFromExe('nginx', await processPath(owner.pid))
        if (version) {
          this.running.set('nginx', {
            pid: owner.pid,
            version,
            port: NGINX_PORT,
            startedAt: Date.now(),
            adopted: true
          })
          this.log('nginx', `==== 接管已在运行的 Nginx ${version}（PID ${owner.pid}，端口 ${NGINX_PORT}）====`)
          adopted.push(`Nginx（PID ${owner.pid}）`)
        }
      }
    }

    await this.adoptVersions('mysql', adopted)
    await this.adoptVersions('php', adopted)
    await this.adoptVersions('redis', adopted)
    await this.adoptVersions('mongodb', adopted)
    await this.adoptVersions('postgresql', adopted)

    if (adopted.length) {
      setNotice(`已接管上次残留的服务：${adopted.join('、')}，可直接停止或重启`)
    }
  }

  /** 按版本端口映射逐个接管 PHP / MySQL / Redis / MongoDB / PostgreSQL 实例 */
  private async adoptVersions(
    kind: 'php' | 'mysql' | 'redis' | 'mongodb' | 'postgresql',
    adopted: string[]
  ): Promise<void> {
    const settings = getSettings()
    const mapping =
      kind === 'php'
        ? settings.phpPorts
        : kind === 'mysql'
          ? settings.mysqlPorts
          : kind === 'redis'
            ? settings.redisPorts
            : kind === 'mongodb'
              ? settings.mongoPorts
              : settings.postgresPorts
    const active = resolveActive(kind)
    const candidates = new Map<string, number>(Object.entries(mapping))
    if (active && !candidates.has(active)) candidates.set(active, settings.ports[kind])

    const adoptedPorts: Record<string, number> = {}
    for (const [version, port] of candidates) {
      const key =
        kind === 'php'
          ? this.phpKey(version)
          : kind === 'mysql'
            ? this.mysqlKey(version)
            : kind === 'redis'
              ? this.redisKey(version)
              : kind === 'mongodb'
                ? this.mongoKey(version)
                : this.postgresKey(version)
      if (this.running.has(key)) continue
      if (!(await probe(port))) continue
      const owner = await findPortOwner(port)
      if (!owner || owner.name.toLowerCase() !== SERVICE_PROCESS[kind]) continue
      if (versionFromExe(kind, await processPath(owner.pid)) !== version) continue
      this.running.set(key, {
        pid: owner.pid,
        version,
        port,
        startedAt: Date.now(),
        adopted: true
      })
      this.log(
        kind,
        `==== 接管已在运行的 ${label(kind)} ${version}（PID ${owner.pid}，端口 ${port}）====`,
        version
      )
      adopted.push(`${label(kind)} ${version}（PID ${owner.pid}）`)
      adoptedPorts[version] = port
    }
    if (Object.keys(adoptedPorts).length) {
      const next = { ...mapping, ...adoptedPorts }
      if (kind === 'php') setPhpPorts(next)
      else if (kind === 'mysql') setMysqlPorts(next)
      else if (kind === 'redis') setRedisPorts(next)
      else if (kind === 'mongodb') setMongoPorts(next)
      else setPostgresPorts(next)
    }
  }

  async start(kind: ServiceKind): Promise<void> {
    if (kind === 'php') return this.startPhp()
    if (kind === 'mysql') return this.startActiveMysql()
    if (kind === 'redis') return this.startActiveRedis()
    if (kind === 'mongodb') return this.startActiveMongo()
    if (kind === 'postgresql') return this.startActivePostgres()
    if (this.running.has('nginx')) return

    const version = resolveActive('nginx')
    if (!version) throw new Error('Nginx 还没有安装任何版本，请先下载或导入')

    if (await probe(NGINX_PORT)) {
      throw new Error(portConflictMessage('nginx', NGINX_PORT, await findPortOwner(NGINX_PORT)))
    }

    // Nginx 的 fastcgi_pass 依赖 PHP / MySQL 端口映射，生成前先补齐
    await ensurePhpPorts()
    await ensureMysqlPorts()

    writeConfig('nginx', version)
    this.log('nginx', `==== 启动 Nginx ${version}，端口 ${NGINX_PORT} ====`)
    await this.launch('nginx', 'nginx', version, NGINX_PORT, this.buildSpec('nginx', version, NGINX_PORT))
  }

  /** 单独启动某个版本；Nginx 只有一个实例，直接 start 即可 */
  async startVersion(kind: ServiceKind, version: string): Promise<void> {
    if (kind === 'php') return this.startPhpVersion(version)
    if (kind === 'mysql') return this.startMysqlVersion(version)
    if (kind === 'redis') return this.startRedisVersion(version)
    if (kind === 'mongodb') return this.startMongoVersion(version)
    if (kind === 'postgresql') return this.startPostgresVersion(version)
    throw new Error('Nginx 只有一个实例，请直接启动')
  }

  async stopVersion(kind: ServiceKind, version: string): Promise<void> {
    if (kind !== 'php' && kind !== 'mysql' && kind !== 'redis' && kind !== 'mongodb' && kind !== 'postgresql') return
    const key =
      kind === 'php'
        ? this.phpKey(version)
        : kind === 'mysql'
          ? this.mysqlKey(version)
          : kind === 'redis'
            ? this.redisKey(version)
            : kind === 'mongodb'
              ? this.mongoKey(version)
              : this.postgresKey(version)
    await this.stopKey(key, kind)
  }

  private async startActiveMysql(): Promise<void> {
    const version = resolveActive('mysql')
    if (!version) throw new Error('MySQL 还没有安装任何版本，请先下载或导入')
    await this.startMysqlVersion(version)
  }

  private async startActiveRedis(): Promise<void> {
    const version = resolveActive('redis')
    if (!version) throw new Error('Redis 还没有安装任何版本，请先下载或导入')
    await this.startRedisVersion(version)
  }

  private async startActiveMongo(): Promise<void> {
    const version = resolveActive('mongodb')
    if (!version) throw new Error('MongoDB 还没有安装任何版本，请先下载或导入')
    await this.startMongoVersion(version)
  }

  private async startActivePostgres(): Promise<void> {
    const version = resolveActive('postgresql')
    if (!version) throw new Error('PostgreSQL 还没有安装任何版本，请先下载或导入')
    await this.startPostgresVersion(version)
  }

  private async startPostgresVersion(version: string): Promise<void> {
    if (!isInstalled('postgresql', version)) throw new Error(`PostgreSQL ${version} 尚未安装`)
    const key = this.postgresKey(version)
    if (this.running.has(key)) return
    const ports = await ensurePostgresPorts()
    const port = ports[version]
    if (!port) throw new Error(`PostgreSQL ${version}：没有可用端口`)
    if (await probe(port)) {
      throw new Error(portConflictMessage('postgresql', port, await findPortOwner(port)))
    }
    await this.ensurePostgresInitialized(version)
    applyPgConfig(version)
    this.log('postgresql', `==== 启动 PostgreSQL ${version}，端口 ${port} ====`, version)
    await this.launch(key, 'postgresql', version, port, this.buildSpec('postgresql', version, port))
  }

  private async ensurePostgresInitialized(version: string): Promise<void> {
    const datadir = postgresDataDir(version)
    if (existsSync(join(datadir, 'PG_VERSION'))) return
    const initdb = join(versionDir('postgresql', version), 'bin', 'initdb.exe')
    if (!existsSync(initdb)) throw new Error(`PostgreSQL ${version} 缺少 bin/initdb.exe，请重新安装`)
    this.log('postgresql', `==== 首次初始化 PostgreSQL ${version} 数据目录 ====`, version)
    mkdirSync(datadir, { recursive: true })
    await execFileP(
      initdb,
      ['-D', datadir, '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--locale=C'],
      180000
    )
    this.log('postgresql', '==== 数据目录初始化完成，本机连接使用 trust 认证 ====', version)
  }

  private async startMongoVersion(version: string): Promise<void> {
    if (!isInstalled('mongodb', version)) throw new Error(`MongoDB ${version} 尚未安装`)
    const key = this.mongoKey(version)
    if (this.running.has(key)) return
    const ports = await ensureMongoPorts()
    const port = ports[version]
    if (!port) throw new Error(`MongoDB ${version}：没有可用端口`)
    if (await probe(port)) {
      throw new Error(portConflictMessage('mongodb', port, await findPortOwner(port)))
    }
    writeConfig('mongodb', version)
    this.log('mongodb', `==== 启动 MongoDB ${version}，端口 ${port} ====`, version)
    await this.launch(key, 'mongodb', version, port, this.buildSpec('mongodb', version, port))
  }

  private async startPhpVersion(version: string): Promise<void> {
    if (!isInstalled('php', version)) throw new Error(`PHP ${version} 尚未安装`)
    const key = this.phpKey(version)
    if (this.running.has(key)) return
    const ports = await ensurePhpPorts()
    const port = ports[version]
    if (!port) throw new Error(`PHP ${version}：没有可用的 fastcgi 端口`)
    if (await probe(port)) {
      throw new Error(portConflictMessage('php', port, await findPortOwner(port)))
    }
    writeConfig('php', version)
    mkdirSync(join(versionDir('php', version), 'tmp'), { recursive: true })
    this.log('php', `==== 启动 PHP ${version}，端口 ${port} ====`)
    await this.launch(key, 'php', version, port, this.buildSpec('php', version, port))
  }

  private async startMysqlVersion(version: string): Promise<void> {
    if (!isInstalled('mysql', version)) throw new Error(`MySQL ${version} 尚未安装`)
    assertMysqlRuntime(version)
    const key = this.mysqlKey(version)
    if (this.running.has(key)) return
    const ports = await ensureMysqlPorts()
    const port = ports[version]
    if (!port) throw new Error(`MySQL ${version}：没有可用端口`)
    if (await probe(port)) {
      throw new Error(portConflictMessage('mysql', port, await findPortOwner(port)))
    }
    writeConfig('mysql', version)
    this.log('mysql', `==== 启动 MySQL ${version}，端口 ${port} ====`)
    await this.ensureMysqlInitialized(version)
    await this.launch(key, 'mysql', version, port, this.buildSpec('mysql', version, port))
  }

  private async startRedisVersion(version: string): Promise<void> {
    if (!isInstalled('redis', version)) throw new Error(`Redis ${version} 尚未安装`)
    const key = this.redisKey(version)
    if (this.running.has(key)) return
    const ports = await ensureRedisPorts()
    const port = ports[version]
    if (!port) throw new Error(`Redis ${version}：没有可用端口`)
    if (await probe(port)) {
      throw new Error(portConflictMessage('redis', port, await findPortOwner(port)))
    }
    writeConfig('redis', version)
    mkdirSync(redisDataDir(version), { recursive: true })
    this.log('redis', `==== 启动 Redis ${version}，端口 ${port} ====`, version)
    await this.launch(key, 'redis', version, port, this.buildSpec('redis', version, port))
  }

  /** 启动默认 PHP 版本与所有站点用到的 PHP 版本，每个版本一个 php-cgi 实例 */
  private async startPhp(): Promise<void> {
    const needed = new Set<string>()
    const active = resolveActive('php')
    if (active) needed.add(active)
    for (const site of getSettings().sites) if (site.phpVersion) needed.add(site.phpVersion)

    const versions = [...needed].filter((version) => isInstalled('php', version))
    if (!versions.length) throw new Error('PHP 还没有安装任何版本，请先下载或导入')

    const failed: string[] = []
    for (const version of versions.sort(compareVersions)) {
      try {
        await this.startPhpVersion(version)
      } catch (error) {
        failed.push(`PHP ${version}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failed.length) throw new Error(failed.join('；'))
  }

  /** 站点新增 PHP 版本时，在 PHP 服务运行中按需补拉实例 */
  async syncPhp(): Promise<void> {
    if (!this.isRunning('php')) return
    await this.startPhp()
  }

  private async launch(
    key: string,
    kind: ServiceKind,
    version: string,
    port: number,
    spec: Spec
  ): Promise<void> {
    const stream = createWriteStream(this.logFile(kind, version), { flags: 'a' })
    const child = spawn(spec.exe, spec.args, {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    const entry: RunningEntry = {
      child,
      pid: child.pid ?? -1,
      version,
      port,
      startedAt: Date.now(),
      stream
    }
    this.running.set(key, entry)

    child.stdout?.on('data', (chunk: Buffer) => stream.write(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stream.write(chunk))
    child.once('error', (err) => {
      stream.write(`\n[DevDock] 进程错误：${err.message}\n`)
    })
    child.once('exit', (code, signal) => {
      stream.write(`\n[DevDock] 进程退出 code=${code ?? '-'} signal=${signal ?? '-'}\n`)
      stream.end()
      if (this.running.get(key)?.child === child) this.running.delete(key)
    })

    const ready = await this.waitReady(kind, port, spec.readyTimeout, child)
    if (!ready) {
      await this.stopKey(key, kind).catch(() => undefined)
      throw new Error(`${label(kind)} ${version} 启动失败，请查看日志（${this.logFile(kind, version)}）`)
    }
    this.log(kind, `==== ${label(kind)} ${version} 已就绪（端口 ${port}）====`, version)
  }

  /** 依次启动全部已安装且未运行的服务；返回失败原因，单个失败不影响其他 */
  async startAll(): Promise<string[]> {
    const failed: string[] = []
    for (const kind of ALL_KINDS) {
      if (!resolveActive(kind)) continue
      if (kind !== 'php' && this.isRunning(kind)) continue
      try {
        await this.start(kind)
      } catch (error) {
        failed.push(`${label(kind)}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return failed
  }

  async stop(kind: ServiceKind): Promise<void> {
    if (
      kind === 'php' ||
      kind === 'mysql' ||
      kind === 'redis' ||
      kind === 'mongodb' ||
      kind === 'postgresql'
    ) {
      const keys =
        kind === 'php'
          ? this.phpKeys()
          : kind === 'mysql'
            ? this.mysqlKeys()
            : kind === 'redis'
              ? this.redisKeys()
              : kind === 'mongodb'
                ? this.mongoKeys()
                : this.postgresKeys()
      for (const key of keys) {
        await this.stopKey(key, kind)
      }
      return
    }
    await this.stopKey(kind, kind)
  }

  private async stopKey(key: string, kind: ServiceKind): Promise<void> {
    const entry = this.running.get(key)
    if (!entry) return
    this.log(kind, `==== 停止 ${label(kind)} ${entry.version}（端口 ${entry.port}）====`, entry.version)
    if (kind === 'redis') {
      // Redis 强杀会丢最后一次 RDB 写入，先让 redis-cli 优雅退出，超时才 taskkill
      await this.shutdownRedis(entry).catch(() => undefined)
      const grace = Date.now() + getSettings().config.runtime.stopWaitSec * 1000
      while (Date.now() < grace) {
        const exited = entry.child ? entry.child.exitCode !== null : !(await probe(entry.port, 300))
        if (exited) break
        await sleep(150)
      }
    }
    if (entry.pid > 0) {
      await execFileP('taskkill', ['/PID', String(entry.pid), '/T', '/F'], 15000).catch(() => undefined)
    }
    entry.child?.kill()

    // 进程退出后端口可能仍被残留子进程/系统短暂占用，必须等端口真正释放，
    // 否则紧接着的 start / restart 预检会连上正在退出的旧进程而误报「端口被占用」
    const deadline = Date.now() + getSettings().config.runtime.stopWaitSec * 1000
    while (Date.now() < deadline) {
      const exited = !this.running.has(key) || !entry.child || entry.child.exitCode !== null
      if (exited && !(await probe(entry.port, 300))) break
      await sleep(150)
    }
    this.running.delete(key)
  }

  /** 重启：先快照当前运行的版本，停止后逐个按原版本拉起，避免手动启动的实例被丢掉 */
  async restart(kind: ServiceKind): Promise<void> {
    const before = this.runningVersions()[kind] ?? []
    await this.stop(kind)
    if (!before.length) return this.start(kind)
    if (kind === 'nginx') return this.start('nginx')

    const failed: string[] = []
    for (const version of before) {
      try {
        await this.startVersion(kind, version)
      } catch (error) {
        failed.push(`${label(kind)} ${version}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failed.length) throw new Error(failed.join('；'))
  }

  async stopAll(): Promise<void> {
    for (const kind of ALL_KINDS) {
      await this.stop(kind).catch(() => undefined)
    }
  }

  readLog(kind: ServiceKind, lines: number): string {
    if (kind === 'redis') return readPrefixedLogs('redis', lines)
    if (kind === 'mongodb') return readPrefixedLogs('mongodb', lines)
    const main = readTail(this.logFile(kind), lines)
    if (kind !== 'mysql') return main
    return [readPrefixedLogs('mysql-error', lines), main].filter(Boolean).join('\n')
  }

  private logFile(kind: ServiceKind, version?: string): string {
    if (kind === 'redis') return join(logsDir, `redis-${version ?? 'unknown'}.log`)
    if (kind === 'mongodb') return join(logsDir, `mongodb-${version ?? 'unknown'}.log`)
    return join(logsDir, `${kind}.log`)
  }

  private log(kind: ServiceKind, message: string, version?: string): void {
    try {
      const stream = createWriteStream(this.logFile(kind, version), { flags: 'a' })
      stream.end(`[${new Date().toLocaleString('zh-CN')}] ${message}\n`)
    } catch {
      // 日志写入失败不影响主流程
    }
  }

  private async waitReady(
    kind: ServiceKind,
    port: number,
    timeout: number,
    child: ChildProcess
  ): Promise<boolean> {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (child.exitCode !== null) return false
      if (await probe(port)) return true
      await sleep(300)
    }
    return false
  }

  private async ensureMysqlInitialized(version: string): Promise<void> {
    const datadir = mysqlDataDir(version)
    if (existsSync(join(datadir, 'ibdata1'))) return
    // MySQL 5.6 及更早版本不支持 --initialize-insecure（5.7.6 才引入），
    // 官方 Windows 包自带一份初始化好的 data 目录，首次启动直接复制
    if (compareVersions(version, '5.7.0') < 0) {
      const bundled = join(versionDir('mysql', version), 'data')
      if (!existsSync(join(bundled, 'ibdata1'))) {
        throw new Error(`MySQL ${version} 需要安装包自带的 data 目录，请用官方完整 zip 重新安装`)
      }
      this.log('mysql', `==== 首次启动 ${version}，复制安装包自带的数据目录 ====`)
      mkdirSync(datadir, { recursive: true })
      cpSync(bundled, datadir, { recursive: true })
      this.log('mysql', '==== 数据目录准备完成，root 密码为空 ====')
      return
    }
    this.log('mysql', `==== 首次初始化 ${version} 数据目录，可能需要 1 分钟 ====`)
    mkdirSync(datadir, { recursive: true })
    await execFileP(
      getBinary('mysql', version),
      [`--defaults-file=${myIniPath(version)}`, '--initialize-insecure', '--console'],
      180000
    )
    this.log('mysql', '==== 数据目录初始化完成，root 密码为空 ====')
  }

  /** 让 Redis 走 redis-cli shutdown，确保退出前写完 RDB */
  private async shutdownRedis(entry: RunningEntry): Promise<void> {
    const cli = join(versionDir('redis', entry.version), 'redis-cli.exe')
    if (!existsSync(cli)) return
    const password = getRedisConfig(entry.version).requirepass
    await execFileP(
      cli,
      ['-p', String(entry.port), 'shutdown'],
      15000,
      password ? { REDISCLI_AUTH: password } : undefined
    )
  }

  private buildSpec(kind: ServiceKind, version: string, port: number): Spec {
    const dir = versionDir(kind, version)
    const ready = getSettings().config.runtime.readyTimeoutSec
    if (kind === 'php') {
      return {
        exe: getBinary('php', version),
        args: ['-b', `127.0.0.1:${port}`, '-c', phpIniPath(version)],
        cwd: dir,
        env: { PHP_FCGI_CHILDREN: '4', PHP_FCGI_MAX_REQUESTS: '1000' },
        readyTimeout: ready.php * 1000
      }
    }
    if (kind === 'mysql') {
      return {
        exe: getBinary('mysql', version),
        // 不带 --console，让 mysqld 按 my.ini 的 log-error 写文件，错误日志面板才有内容
        args: [`--defaults-file=${myIniPath(version)}`],
        cwd: join(dir, 'bin'),
        readyTimeout: ready.mysql * 1000
      }
    }
    if (kind === 'redis') {
      return {
        exe: getBinary('redis', version),
        // 该构建是 MSYS2 运行时：cwd 设为 gen 目录、配置用相对名，避免 /cygdrive 路径转换
        args: [`redis-${version}.conf`],
        cwd: genDir,
        readyTimeout: ready.redis * 1000
      }
    }
    if (kind === 'mongodb') {
      return {
        exe: getBinary('mongodb', version),
        args: ['--config', mongoConfPath(version)],
        cwd: dir,
        readyTimeout: ready.mongodb * 1000
      }
    }
    if (kind === 'postgresql') {
      return {
        exe: getBinary('postgresql', version),
        args: ['-D', postgresDataDir(version), '-p', String(port), '-h', '127.0.0.1'],
        cwd: dir,
        readyTimeout: ready.postgresql * 1000
      }
    }
    return {
      exe: getBinary('nginx', version),
      args: ['-p', dir, '-c', nginxConfPath()],
      cwd: dir,
      readyTimeout: ready.nginx * 1000
    }
  }
}

function label(kind: ServiceKind): string {
  if (kind === 'php') return 'PHP'
  if (kind === 'mysql') return 'MySQL'
  if (kind === 'redis') return 'Redis'
  if (kind === 'mongodb') return 'MongoDB'
  if (kind === 'postgresql') return 'PostgreSQL'
  return 'Nginx'
}

export const manager = new ProcessManager()