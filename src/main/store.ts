import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { basename } from 'node:path'
import { settingsFile, initDirs } from './paths'
import { locationBlock } from '../shared/rewrite'
import { normalizeNotes } from '../shared/notes'
import { normalizeSyncConfig } from '../shared/sync'
import { normalizeIndexFiles, normalizeExtraConfig, normalizeProjectDir, normalizePublicDir } from '../shared/site'
import { normalizeGlobalTask, normalizeSiteTask, normalizeTaskScript } from '../shared/site-task'
import type {
  AppConfig,
  AppPreferences,
  CatalogCache,
  CatalogItem,
  GlobalTaskConfig,
  MysqlConfig,
  NodeCatalogItem,
  PgConfig,
  PhpConfig,
  RedisConfig,
  ServiceKind,
  SiteConfig,
  SiteTaskConfig,
  TaskScriptConfig
} from '../shared/types'

export interface WindowBounds {
  width: number
  height: number
}

export interface Settings {
  ports: Record<ServiceKind, number>
  active: Record<ServiceKind, string>
  /** 旧版单实例 root 密码，仅用于迁移 */
  mysqlPassword?: string
  sites: SiteConfig[]
  /** 站点级定时任务 / 队列进程 */
  siteTasks: SiteTaskConfig[]
  /** 全局定时任务 / 队列进程：不依赖站点，自带执行目录 */
  globalTasks: GlobalTaskConfig[]
  /** 脚本库：可被站点任务复用的命令 */
  taskScripts: TaskScriptConfig[]
  /** PHP 版本 → fastcgi 端口；由分配器维护 */
  phpPorts: Record<string, number>
  /** PHP 版本 → 生成参数；未单独配置的版本沿用 config.service.php */
  phpConfigs: Record<string, PhpConfig>
  /** MySQL 版本 → 端口；由分配器维护 */
  mysqlPorts: Record<string, number>
  /** MySQL 版本 → 生成参数；未单独配置的版本沿用 config.service.mysql */
  mysqlConfigs: Record<string, MysqlConfig>
  /** Redis 版本 → 端口；由分配器维护 */
  redisPorts: Record<string, number>
  /** Redis 版本 → 生成参数；未单独配置的版本沿用 config.service.redis */
  redisConfigs: Record<string, RedisConfig>
  /** MongoDB 版本 → 端口；由分配器维护 */
  mongoPorts: Record<string, number>
  /** PostgreSQL 版本 → 端口；由分配器维护 */
  postgresPorts: Record<string, number>
  /** PostgreSQL 版本 → 生成参数；未单独配置的版本沿用默认值 */
  pgConfigs: Record<string, PgConfig>
  /** MySQL 版本 → root 密码（明文存于 settings.json） */
  mysqlPasswords: Record<string, string>
  preferences: AppPreferences
  config: AppConfig
  /** 主窗口上次尺寸 */
  window?: WindowBounds
  /** 在线版本目录缓存：成功抓取后落盘，重启不必重新获取 */
  catalogCache: Partial<Record<ServiceKind, CatalogCache>>
  /** 上次运行过的版本：自启动时按此恢复，缺失表示还没有记录 */
  lastRunning: Partial<Record<ServiceKind, string[]>>
  /** 默认 Node 版本 */
  nodeActive: string
  /** npm 镜像 registry；空串表示没有由 DevDock 写入 */
  nodeRegistry: string
  /** Node 在线目录缓存 */
  nodeCatalogCache?: NodeCatalogCache
  /** 本地邮件服务（Mailpit）端口 */
  mailpit: MailpitPorts
}

export interface MailpitPorts {
  smtpPort: number
  uiPort: number
}

export interface NodeCatalogCache {
  fetchedAt: number
  items: NodeCatalogItem[]
}

const DEFAULT_CONFIG: AppConfig = {
  service: {
    nginxPort: 80,
    sslPort: 443,
    php: {
      extensions: ['curl', 'fileinfo', 'gd', 'mbstring', 'mysqli', 'openssl', 'pdo_mysql', 'zip', 'intl', 'exif'],
      timezone: 'Asia/Shanghai',
      memoryLimit: '512M',
      uploadMaxFilesize: '128M',
      postMaxSize: '128M',
      maxExecutionTime: 300,
      maxInputTime: 300,
      opcache: true
    },
    nginx: { workerProcesses: 2, clientMaxBodySize: '128m', extraConfig: '' },
    mysql: {
      maxConnections: 512,
      longQueryTime: 2,
      maxAllowedPacket: '64M',
      innodbBufferPoolSize: '128M',
      characterSet: 'utf8mb4',
      collation: 'utf8mb4_general_ci',
      sqlMode: 'NO_ENGINE_SUBSTITUTION',
      slowQueryLog: true
    },
    redis: {
      lan: false,
      requirepass: '',
      maxmemory: '0',
      maxclients: 512
    }
  },
  runtime: {
    downloadTimeoutSec: 90,
    downloadMaxAttempts: 300,
    downloadMaxStalled: 3,
    queryTimeoutSec: 60,
    dumpTimeoutMin: 10,
    maxRows: 500,
    tablePreviewRows: 100,
    readyTimeoutSec: { nginx: 20, php: 20, mysql: 60, redis: 10, mongodb: 20, postgresql: 20 },
    stopWaitSec: 10,
    certDays: 825,
    logLines: 300,
    statusPollMs: 2500,
    logRefreshMs: 2000
  }
}

const DEFAULTS: Settings = {
  ports: { nginx: 80, php: 9000, mysql: 3306, redis: 6379, mongodb: 27017, postgresql: 5432 },
  active: { nginx: '', php: '', mysql: '', redis: '', mongodb: '', postgresql: '' },
  sites: [],
  siteTasks: [],
  globalTasks: [],
  taskScripts: [],
  phpPorts: {},
  phpConfigs: {},
  mysqlPorts: {},
  mysqlConfigs: {},
  redisPorts: {},
  redisConfigs: {},
  mongoPorts: {},
  postgresPorts: {},
  pgConfigs: {},
  mysqlPasswords: {},
  preferences: {
    closeToTray: true,
    autoStart: false,
    autoStartServices: { nginx: false, php: false, mysql: false, redis: false, mongodb: false, postgresql: false },
    theme: 'dark',
    controlPort: 3210
  },
  config: DEFAULT_CONFIG,
  catalogCache: {},
  lastRunning: {},
  nodeActive: '',
  nodeRegistry: '',
  mailpit: { smtpPort: 1025, uiPort: 8025 }
}

let cache: Settings | null = null
let pendingNotice: string | null = null

/** 取出一次性提示（如 settings 修复），读取后清空，界面只提示一次 */
export function takeNotice(): string | null {
  const notice = pendingNotice
  pendingNotice = null
  return notice
}

/** 追加一次性提示（如接管残留服务），下次 getState 时下发给界面 */
export function setNotice(message: string): void {
  pendingNotice = pendingNotice ? `${pendingNotice}；${message}` : message
}

function defaults(): Settings {
  return {
    ports: { ...DEFAULTS.ports },
    active: { ...DEFAULTS.active },
    sites: [],
    siteTasks: [],
    globalTasks: [],
    taskScripts: [],
    phpPorts: {},
    phpConfigs: {},
    mysqlPorts: {},
    mysqlConfigs: {},
    redisPorts: {},
    redisConfigs: {},
    mongoPorts: {},
    postgresPorts: {},
    pgConfigs: {},
    mysqlPasswords: {},
    preferences: {
      ...DEFAULTS.preferences,
      autoStartServices: { ...DEFAULTS.preferences.autoStartServices }
    },
    config: normalizeConfig(DEFAULT_CONFIG),
    catalogCache: {},
    lastRunning: {},
    nodeActive: '',
    nodeRegistry: '',
    mailpit: { ...DEFAULTS.mailpit }
  }
}

function normalizeAutoStartServices(raw: unknown): Record<ServiceKind, boolean> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    nginx: value.nginx === true,
    php: value.php === true,
    mysql: value.mysql === true,
    redis: value.redis === true,
    mongodb: value.mongodb === true,
    postgresql: value.postgresql === true
  }
}

function normalizeControlPort(raw: unknown, fallback: number): number {
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback
}

function normalizePhpPorts(raw: unknown): Record<string, number> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, number> = {}
  for (const [version, port] of Object.entries(value)) {
    const num = Number(port)
    if (/^\d+(?:\.\d+){2,3}$/.test(version) && Number.isInteger(num) && num >= 1 && num <= 65535) {
      map[version] = num
    }
  }
  return map
}

function normalizePasswords(raw: unknown): Record<string, string> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, string> = {}
  for (const [version, password] of Object.entries(value)) {
    if (/^\d+(?:\.\d+){2,3}$/.test(version) && typeof password === 'string') {
      map[version] = password
    }
  }
  return map
}

/** 在线目录缓存：只接受合法版本号与正数时间戳，损坏条目直接丢弃 */
function normalizeCatalogCache(raw: unknown): Partial<Record<ServiceKind, CatalogCache>> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const result: Partial<Record<ServiceKind, CatalogCache>> = {}
  for (const kind of ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'] as ServiceKind[]) {
    const entry = value[kind] as { items?: unknown; fetchedAt?: unknown } | undefined
    if (!entry || !Array.isArray(entry.items)) continue
    const items: CatalogItem[] = entry.items.flatMap((item) => {
      const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const version = typeof record.version === 'string' ? record.version.trim() : ''
      const sizeMB = Number(record.sizeMB)
      if (!/^\d+(?:\.\d+){2,3}$/.test(version)) return []
      return [{ version, sizeMB: Number.isFinite(sizeMB) && sizeMB > 0 ? Math.round(sizeMB) : 0 }]
    })
    const fetchedAt = Number(entry.fetchedAt)
    if (!items.length || !Number.isFinite(fetchedAt) || fetchedAt <= 0) continue
    result[kind] = { items: items.slice(0, 10), fetchedAt }
  }
  return result
}

/** npm 镜像：只接受 http(s) URL，空串表示没有由 DevDock 写入 */
function normalizeRegistry(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  if (!text) return ''
  return /^https?:\/\/[^\s]+$/i.test(text) ? text.slice(0, 300) : ''
}

/** Node 在线目录缓存：合法 semver、LTS 代号或 false、正数时间戳 */
function normalizeNodeCatalogCache(raw: unknown): NodeCatalogCache | undefined {
  const entry = raw as { items?: unknown; fetchedAt?: unknown } | undefined
  if (!entry || !Array.isArray(entry.items)) return undefined
  const items: NodeCatalogItem[] = entry.items.flatMap((item) => {
    const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const version = typeof record.version === 'string' ? record.version.trim().replace(/^v/, '') : ''
    if (!/^\d+\.\d+\.\d+$/.test(version)) return []
    const lts = typeof record.lts === 'string' && record.lts.trim() ? record.lts.trim() : false
    const date = typeof record.date === 'string' ? record.date.trim().slice(0, 40) : undefined
    return [{ version, lts, date }]
  })
  const fetchedAt = Number(entry.fetchedAt)
  if (!items.length || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined
  return { items: items.slice(0, 10), fetchedAt }
}

/** 上次运行版本记录：保留 3 / 4 段版本号；空数组表示明确停止过 */
function normalizeLastRunning(raw: unknown): Partial<Record<ServiceKind, string[]>> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const result: Partial<Record<ServiceKind, string[]>> = {}
  for (const kind of ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'] as ServiceKind[]) {
    const list = value[kind]
    if (!Array.isArray(list)) continue
    const versions = list.filter(
      (item): item is string => typeof item === 'string' && /^\d+(?:\.\d+){2,3}$/.test(item)
    )
    result[kind] = Array.from(new Set(versions)).slice(0, 20)
  }
  return result
}

function normalizeSites(raw: unknown): SiteConfig[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item, index) => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const port = Number(value.port)
    // 旧版把伪静态单独存 rewriteContent；升级时并入 extraConfig，避免站点失效
    const legacy = typeof value.rewriteContent === 'string' ? value.rewriteContent.trim() : ''
    const extra = normalizeExtraConfig(value.extraConfig)
    // 旧版只有一个 root（文档根，也是命令目录）：迁移为项目目录，网站子目录为空，行为不变
    const legacyRoot = typeof value.root === 'string' ? value.root : ''
    return {
      id: typeof value.id === 'string' && value.id ? value.id : `site-${index}`,
      name: typeof value.name === 'string' ? value.name : '',
      domains: Array.isArray(value.domains)
        ? value.domains.filter((domain): domain is string => typeof domain === 'string')
        : [],
      projectDir: normalizeProjectDir(
        typeof value.projectDir === 'string' && value.projectDir.trim() ? value.projectDir : legacyRoot
      ),
      publicDir: normalizePublicDir(value.publicDir),
      port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 80,
      phpVersion: typeof value.phpVersion === 'string' ? value.phpVersion : '',
      nodeVersion: typeof value.nodeVersion === 'string' ? value.nodeVersion.trim() : '',
      indexFiles: normalizeIndexFiles(value.indexFiles, typeof value.phpVersion === 'string' && value.phpVersion !== ''),
      extraConfig: extra || (legacy ? locationBlock(legacy) : ''),
      notes: normalizeNotes(typeof value.notes === 'string' ? value.notes : '').slice(0, 20000),
      ssl: value.ssl === true,
      sslPort:
        Number.isInteger(Number(value.sslPort)) &&
        Number(value.sslPort) >= 1 &&
        Number(value.sslPort) <= 65535
          ? Number(value.sslPort)
          : undefined,
      syncConfig: normalizeSyncConfig(value.syncConfig)
    }
  })
}

/** 站点任务归一化：丢弃站点不存在、字段非法与重复 id 的条目 */
function normalizeSiteTasks(raw: unknown, siteIds: Set<string>): SiteTaskConfig[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const tasks: SiteTaskConfig[] = []
  for (const item of raw) {
    const task = normalizeSiteTask(item, siteIds, seen)
    if (task) tasks.push(task)
    if (tasks.length >= 200) break
  }
  return tasks
}

/** 全局任务归一化：丢弃字段非法、cwd 非绝对路径与重复 id 的条目 */
function normalizeGlobalTasks(raw: unknown): GlobalTaskConfig[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const tasks: GlobalTaskConfig[] = []
  for (const item of raw) {
    const task = normalizeGlobalTask(item, seen)
    if (task) tasks.push(task)
    if (tasks.length >= 200) break
  }
  return tasks
}

/** 脚本库归一化：丢弃名称 / 命令缺失与重复 id 的条目 */
function normalizeTaskScripts(raw: unknown): TaskScriptConfig[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const scripts: TaskScriptConfig[] = []
  for (const item of raw) {
    const script = normalizeTaskScript(item, seen)
    if (script) scripts.push(script)
    if (scripts.length >= 200) break
  }
  return scripts
}

function pickNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

function pickText(
  value: unknown,
  fallback: string,
  pattern: RegExp,
  transform?: (text: string) => string
): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim()
  if (!pattern.test(text)) return fallback
  return transform ? transform(text) : text
}

function pickExtensions(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_CONFIG.service.php.extensions]
  // 显式传空数组表示一个扩展都不开；只有字段缺失或内容全非法时才回落默认模板
  if (!value.length) return []
  const names = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().replace(/^extension\s*=\s*/i, '').replace(/^php_|\.dll$/gi, ''))
    .filter((item) => /^[A-Za-z0-9_]{1,32}$/.test(item))
  return names.length ? Array.from(new Set(names)) : [...DEFAULT_CONFIG.service.php.extensions]
}

/** 归一化单个 PHP 版本的生成参数；也用于 settings.phpConfigs 的每一项 */
export function normalizePhpConfig(raw: unknown): PhpConfig {
  const php = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const def = DEFAULT_CONFIG.service.php
  const size = /^-?\d+[KMG]?$/i
  return {
    extensions: pickExtensions(php.extensions),
    timezone: pickText(php.timezone, def.timezone, /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/),
    memoryLimit: pickText(php.memoryLimit, def.memoryLimit, size, (text) => text.toUpperCase()),
    uploadMaxFilesize: pickText(php.uploadMaxFilesize, def.uploadMaxFilesize, size, (text) => text.toUpperCase()),
    postMaxSize: pickText(php.postMaxSize, def.postMaxSize, size, (text) => text.toUpperCase()),
    maxExecutionTime: pickNumber(php.maxExecutionTime, def.maxExecutionTime, 0, 86400),
    maxInputTime: pickNumber(php.maxInputTime, def.maxInputTime, -1, 86400),
    opcache: typeof php.opcache === 'boolean' ? php.opcache : def.opcache
  }
}

function normalizePhpConfigs(raw: unknown): Record<string, PhpConfig> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, PhpConfig> = {}
  for (const [version, config] of Object.entries(value)) {
    if (/^\d+\.\d+\.\d+$/.test(version)) map[version] = normalizePhpConfig(config)
  }
  return map
}

/** 归一化单个 MySQL 版本的生成参数；也用于 settings.mysqlConfigs 的每一项 */
export function normalizeMysqlConfig(raw: unknown): MysqlConfig {
  const mysql = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const def = DEFAULT_CONFIG.service.mysql
  const size = /^\d+[KMG]$/i
  return {
    maxConnections: pickNumber(mysql.maxConnections, def.maxConnections, 1, 100000),
    longQueryTime: pickNumber(mysql.longQueryTime, def.longQueryTime, 0, 3600),
    maxAllowedPacket: pickText(mysql.maxAllowedPacket, def.maxAllowedPacket, size, (text) => text.toUpperCase()),
    innodbBufferPoolSize: pickText(
      mysql.innodbBufferPoolSize,
      def.innodbBufferPoolSize,
      size,
      (text) => text.toUpperCase()
    ),
    characterSet: pickText(mysql.characterSet, def.characterSet, /^[A-Za-z0-9_]+$/),
    collation: pickText(mysql.collation, def.collation, /^[A-Za-z0-9_]+$/),
    sqlMode: pickText(mysql.sqlMode, def.sqlMode, /^[A-Za-z0-9_,\s]*$/, (text) => text.toUpperCase()),
    slowQueryLog: typeof mysql.slowQueryLog === 'boolean' ? mysql.slowQueryLog : def.slowQueryLog
  }
}

function normalizeMysqlConfigs(raw: unknown): Record<string, MysqlConfig> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, MysqlConfig> = {}
  for (const [version, config] of Object.entries(value)) {
    if (/^\d+\.\d+\.\d+(?:\.\d+)?$/.test(version)) map[version] = normalizeMysqlConfig(config)
  }
  return map
}

/** 归一化单个 Redis 版本的生成参数；也用于 settings.redisConfigs 的每一项 */
export function normalizeRedisConfig(raw: unknown): RedisConfig {
  const redis = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const def = DEFAULT_CONFIG.service.redis
  return {
    lan: typeof redis.lan === 'boolean' ? redis.lan : def.lan,
    // 密码会原样写进配置，限制为可见 ASCII 且不含空白 / 引号，避免配置被破坏
    requirepass: pickText(redis.requirepass, def.requirepass, /^[\x21-\x7E]{0,128}$/),
    maxmemory: pickText(redis.maxmemory, def.maxmemory, /^(?:0|\d+[KMGT]?)$/i, (text) => text.toUpperCase()),
    maxclients: pickNumber(redis.maxclients, def.maxclients, 1, 100000)
  }
}

function normalizeRedisConfigs(raw: unknown): Record<string, RedisConfig> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, RedisConfig> = {}
  for (const [version, config] of Object.entries(value)) {
    if (/^\d+\.\d+\.\d+$/.test(version)) map[version] = normalizeRedisConfig(config)
  }
  return map
}

/** 把外部传入（settings.json / IPC）的配置补齐并夹到合法范围，非法值回落默认 */
export function normalizeConfig(raw: unknown): AppConfig {
  const root = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const service = (root.service && typeof root.service === 'object' ? root.service : {}) as Record<string, unknown>
  const php = (service.php && typeof service.php === 'object' ? service.php : {}) as Record<string, unknown>
  const nginx = (service.nginx && typeof service.nginx === 'object' ? service.nginx : {}) as Record<string, unknown>
  const mysql = (service.mysql && typeof service.mysql === 'object' ? service.mysql : {}) as Record<string, unknown>
  const redis = (service.redis && typeof service.redis === 'object' ? service.redis : {}) as Record<string, unknown>
  const runtime = (root.runtime && typeof root.runtime === 'object' ? root.runtime : {}) as Record<string, unknown>
  const ready = (
    runtime.readyTimeoutSec && typeof runtime.readyTimeoutSec === 'object' ? runtime.readyTimeoutSec : {}
  ) as Record<string, unknown>
  const def = DEFAULT_CONFIG
  const nginxSize = /^\d+[KM]?$/i

  return {
    service: {
      nginxPort: pickNumber(service.nginxPort, def.service.nginxPort, 1, 65535),
      sslPort: pickNumber(service.sslPort, def.service.sslPort, 1, 65535),
      php: normalizePhpConfig(php),
      nginx: {
        workerProcesses: pickNumber(nginx.workerProcesses, def.service.nginx.workerProcesses, 1, 64),
        clientMaxBodySize: pickText(
          nginx.clientMaxBodySize,
          def.service.nginx.clientMaxBodySize,
          nginxSize,
          (text) => text.toLowerCase()
        ),
        extraConfig: normalizeExtraConfig(nginx.extraConfig, 20000)
      },
      mysql: normalizeMysqlConfig(mysql),
      redis: normalizeRedisConfig(redis)
    },
    runtime: {
      downloadTimeoutSec: pickNumber(runtime.downloadTimeoutSec, def.runtime.downloadTimeoutSec, 5, 3600),
      downloadMaxAttempts: pickNumber(runtime.downloadMaxAttempts, def.runtime.downloadMaxAttempts, 1, 10000),
      downloadMaxStalled: pickNumber(runtime.downloadMaxStalled, def.runtime.downloadMaxStalled, 1, 100),
      queryTimeoutSec: pickNumber(runtime.queryTimeoutSec, def.runtime.queryTimeoutSec, 5, 3600),
      dumpTimeoutMin: pickNumber(runtime.dumpTimeoutMin, def.runtime.dumpTimeoutMin, 1, 1440),
      maxRows: pickNumber(runtime.maxRows, def.runtime.maxRows, 10, 10000),
      tablePreviewRows: pickNumber(runtime.tablePreviewRows, def.runtime.tablePreviewRows, 1, 1000),
      readyTimeoutSec: {
        nginx: pickNumber(ready.nginx, def.runtime.readyTimeoutSec.nginx, 5, 600),
        php: pickNumber(ready.php, def.runtime.readyTimeoutSec.php, 5, 600),
        mysql: pickNumber(ready.mysql, def.runtime.readyTimeoutSec.mysql, 5, 1800),
        redis: pickNumber(ready.redis, def.runtime.readyTimeoutSec.redis, 5, 600),
        mongodb: pickNumber(ready.mongodb, def.runtime.readyTimeoutSec.mongodb, 5, 600),
        postgresql: pickNumber(ready.postgresql, def.runtime.readyTimeoutSec.postgresql, 5, 600)
      },
      stopWaitSec: pickNumber(runtime.stopWaitSec, def.runtime.stopWaitSec, 1, 120),
      certDays: pickNumber(runtime.certDays, def.runtime.certDays, 1, 3650),
      logLines: pickNumber(runtime.logLines, def.runtime.logLines, 50, 5000),
      statusPollMs: pickNumber(runtime.statusPollMs, def.runtime.statusPollMs, 500, 60000),
      logRefreshMs: pickNumber(runtime.logRefreshMs, def.runtime.logRefreshMs, 500, 60000)
    }
  }
}

function normalizeWindow(raw: unknown): WindowBounds | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  const width = Number(value.width)
  const height = Number(value.height)
  if (!Number.isInteger(width) || !Number.isInteger(height)) return undefined
  return {
    width: Math.min(10000, Math.max(960, width)),
    height: Math.min(10000, Math.max(640, height))
  }
}

export function getSettings(): Settings {
  if (cache) return cache
  initDirs()
  if (existsSync(settingsFile)) {
    try {
      const raw = JSON.parse(readFileSync(settingsFile, 'utf8')) as Partial<Settings>
      const prefs = (raw.preferences ?? {}) as Partial<AppPreferences>
      const activeMysql = typeof raw.active?.mysql === 'string' ? raw.active.mysql : ''
      const mysqlPasswords = normalizePasswords(raw.mysqlPasswords)
      if (!mysqlPasswords[activeMysql] && typeof raw.mysqlPassword === 'string' && raw.mysqlPassword) {
        mysqlPasswords[activeMysql] = raw.mysqlPassword
      }
      const sites = normalizeSites(raw.sites)
      cache = {
        ports: { ...DEFAULTS.ports, ...raw.ports },
        active: { ...DEFAULTS.active, ...raw.active },
        sites,
        siteTasks: normalizeSiteTasks(raw.siteTasks, new Set(sites.map((site) => site.id))),
        globalTasks: normalizeGlobalTasks(raw.globalTasks),
        taskScripts: normalizeTaskScripts(raw.taskScripts),
        phpPorts: normalizePhpPorts(raw.phpPorts),
        phpConfigs: normalizePhpConfigs(raw.phpConfigs),
        mysqlPorts: normalizePhpPorts(raw.mysqlPorts),
        mysqlConfigs: normalizeMysqlConfigs(raw.mysqlConfigs),
        redisPorts: normalizePhpPorts(raw.redisPorts),
        redisConfigs: normalizeRedisConfigs(raw.redisConfigs),
        mongoPorts: normalizePhpPorts(raw.mongoPorts),
        postgresPorts: normalizePhpPorts(raw.postgresPorts),
        pgConfigs: normalizePgConfigs(raw.pgConfigs),
        mysqlPasswords,
        catalogCache: normalizeCatalogCache(raw.catalogCache),
        lastRunning: normalizeLastRunning(raw.lastRunning),
        nodeActive: typeof raw.nodeActive === 'string' ? raw.nodeActive.trim() : '',
        nodeRegistry: normalizeRegistry(raw.nodeRegistry),
        nodeCatalogCache: normalizeNodeCatalogCache(raw.nodeCatalogCache),
        mailpit: normalizeMailpit(raw.mailpit),
        preferences: {
          closeToTray:
            typeof prefs.closeToTray === 'boolean' ? prefs.closeToTray : DEFAULTS.preferences.closeToTray,
          autoStart: typeof prefs.autoStart === 'boolean' ? prefs.autoStart : DEFAULTS.preferences.autoStart,
          autoStartServices: normalizeAutoStartServices(prefs.autoStartServices),
          theme: prefs.theme === 'light' ? 'light' : 'dark',
          controlPort: normalizeControlPort(prefs.controlPort, DEFAULTS.preferences.controlPort)
        },
        config: normalizeConfig(raw.config),
        window: normalizeWindow(raw.window)
      }
    } catch {
      cache = defaults()
      const backup = `${settingsFile}.bad-${Date.now()}`
      try {
        renameSync(settingsFile, backup)
        pendingNotice = `settings.json 解析失败，已恢复默认配置，原文件备份为 ${basename(backup)}`
      } catch {
        pendingNotice = 'settings.json 解析失败，已恢复默认配置（原文件未能备份）'
      }
      try {
        persist()
      } catch {
        // 写回失败时本次仍使用默认值
      }
    }
  } else {
    cache = defaults()
  }
  return cache
}

function persist(): void {
  writeFileSync(settingsFile, JSON.stringify(cache, null, 2), 'utf8')
}

function normalizeMailpit(raw: unknown): MailpitPorts {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const smtpPort = pickNumber(value.smtpPort, DEFAULTS.mailpit.smtpPort, 1, 65535)
  let uiPort = pickNumber(value.uiPort, DEFAULTS.mailpit.uiPort, 1, 65535)
  if (uiPort === smtpPort) uiPort = smtpPort === 65535 ? smtpPort - 1 : smtpPort + 1
  return { smtpPort, uiPort }
}

export function setMailpitPorts(patch: Partial<MailpitPorts>): void {
  const current = getSettings()
  current.mailpit = normalizeMailpit({ ...current.mailpit, ...patch })
  persist()
}

export function setPort(kind: ServiceKind, port: number): void {
  getSettings().ports[kind] = port
  persist()
}

export function setActive(kind: ServiceKind, version: string): void {
  getSettings().active[kind] = version
  persist()
}

export function setNodeActive(version: string): void {
  getSettings().nodeActive = version
  persist()
}

export function setNodeRegistry(registry: string): void {
  getSettings().nodeRegistry = normalizeRegistry(registry)
  persist()
}

export function getNodeCatalogCache(): NodeCatalogCache | undefined {
  return getSettings().nodeCatalogCache
}

export function setNodeCatalogCache(items: NodeCatalogItem[], fetchedAt: number): void {
  getSettings().nodeCatalogCache = { items: items.slice(0, 10), fetchedAt }
  persist()
}

export function setMysqlPassword(version: string, password: string): void {
  const settings = getSettings()
  if (password) settings.mysqlPasswords[version] = password
  else delete settings.mysqlPasswords[version]
  persist()
}

export function getMysqlPassword(version: string): string {
  return getSettings().mysqlPasswords[version] ?? ''
}

export function setSites(sites: SiteConfig[]): void {
  getSettings().sites = normalizeSites(sites)
  persist()
}

export function getSiteTasks(): SiteTaskConfig[] {
  return getSettings().siteTasks
}

export function getGlobalTasks(): GlobalTaskConfig[] {
  return getSettings().globalTasks
}

/** 保存全局任务；内容不变时不写盘 */
export function setGlobalTasks(tasks: GlobalTaskConfig[]): void {
  const settings = getSettings()
  const next = normalizeGlobalTasks(tasks)
  if (JSON.stringify(settings.globalTasks) === JSON.stringify(next)) return
  settings.globalTasks = next
  persist()
}

/** 脚本库；界面与命令层只读使用 */
export function getTaskScripts(): TaskScriptConfig[] {
  return getSettings().taskScripts
}

/** 保存脚本库；内容不变时不写盘 */
export function setTaskScripts(scripts: TaskScriptConfig[]): void {
  const settings = getSettings()
  const next = normalizeTaskScripts(scripts)
  if (JSON.stringify(settings.taskScripts) === JSON.stringify(next)) return
  settings.taskScripts = next
  persist()
}

/** 保存站点任务；内容不变时不写盘 */
export function setSiteTasks(tasks: SiteTaskConfig[]): void {
  const settings = getSettings()
  const next = normalizeSiteTasks(tasks, new Set(settings.sites.map((site) => site.id)))
  if (JSON.stringify(settings.siteTasks) === JSON.stringify(next)) return
  settings.siteTasks = next
  persist()
}

/** 某版本实际生效的 PHP 参数：单独配置优先，否则沿用默认模板 */
export function getPhpConfig(version: string): PhpConfig {
  const settings = getSettings()
  const config = settings.phpConfigs[version] ?? settings.config.service.php
  return { ...config, extensions: [...config.extensions] }
}

/** 写入某版本的 PHP 参数；传 null 时删除该版本配置并回落到默认模板 */
export function setPhpConfig(version: string, config: PhpConfig | null): void {
  const settings = getSettings()
  if (config) settings.phpConfigs[version] = normalizePhpConfig(config)
  else delete settings.phpConfigs[version]
  persist()
}

/** 某版本实际生效的 MySQL 参数：单独配置优先，否则沿用默认模板 */
export function getMysqlConfig(version: string): MysqlConfig {
  const settings = getSettings()
  return { ...(settings.mysqlConfigs[version] ?? settings.config.service.mysql) }
}

/** 写入某版本的 MySQL 参数；传 null 时删除该版本配置并回落到默认模板 */
export function setMysqlConfig(version: string, config: MysqlConfig | null): void {
  const settings = getSettings()
  if (config) settings.mysqlConfigs[version] = normalizeMysqlConfig(config)
  else delete settings.mysqlConfigs[version]
  persist()
}

/** 某版本实际生效的 Redis 参数：单独配置优先，否则沿用默认模板 */
export function getRedisConfig(version: string): RedisConfig {
  const settings = getSettings()
  return { ...(settings.redisConfigs[version] ?? settings.config.service.redis) }
}

/** 写入某版本的 Redis 参数；传 null 时删除该版本配置并回落到默认模板 */
export function setRedisConfig(version: string, config: RedisConfig | null): void {
  const settings = getSettings()
  if (config) settings.redisConfigs[version] = normalizeRedisConfig(config)
  else delete settings.redisConfigs[version]
  persist()
}

export function getPhpPorts(): Record<string, number> {
  return getSettings().phpPorts
}

export function getMysqlPorts(): Record<string, number> {
  return getSettings().mysqlPorts
}

/** 保存 MySQL 端口映射；内容不变时不写盘 */
export function setMysqlPorts(next: Record<string, number>): void {
  const settings = getSettings()
  const sanitized = normalizePhpPorts(next)
  const same =
    Object.keys(settings.mysqlPorts).length === Object.keys(sanitized).length &&
    Object.entries(sanitized).every(([version, port]) => settings.mysqlPorts[version] === port)
  if (same) return
  settings.mysqlPorts = sanitized
  persist()
}

/** 清空 MySQL 端口映射，下次启动 / 生成配置时重新分配 */
export function clearMysqlPorts(): void {
  setMysqlPorts({})
}

export function getRedisPorts(): Record<string, number> {
  return getSettings().redisPorts
}

/** 保存 Redis 端口映射；内容不变时不写盘 */
export function setRedisPorts(next: Record<string, number>): void {
  const settings = getSettings()
  const sanitized = normalizePhpPorts(next)
  const same =
    Object.keys(settings.redisPorts).length === Object.keys(sanitized).length &&
    Object.entries(sanitized).every(([version, port]) => settings.redisPorts[version] === port)
  if (same) return
  settings.redisPorts = sanitized
  persist()
}

/** 清空 Redis 端口映射，下次启动 / 生成配置时重新分配 */
export function clearRedisPorts(): void {
  setRedisPorts({})
}

export function getMongoPorts(): Record<string, number> {
  return getSettings().mongoPorts
}

/** 保存 MongoDB 端口映射；内容不变时不写盘 */
export function setMongoPorts(next: Record<string, number>): void {
  const settings = getSettings()
  const sanitized = normalizePhpPorts(next)
  const same =
    Object.keys(settings.mongoPorts).length === Object.keys(sanitized).length &&
    Object.entries(sanitized).every(([version, port]) => settings.mongoPorts[version] === port)
  if (same) return
  settings.mongoPorts = sanitized
  persist()
}

/** 清空 MongoDB 端口映射，下次启动 / 生成配置时重新分配 */
export function clearMongoPorts(): void {
  setMongoPorts({})
}

export function setPostgresPorts(next: Record<string, number>): void {
  const settings = getSettings()
  const sanitized = normalizePhpPorts(next)
  const same =
    Object.keys(settings.postgresPorts).length === Object.keys(sanitized).length &&
    Object.entries(sanitized).every(([version, port]) => settings.postgresPorts[version] === port)
  if (same) return
  settings.postgresPorts = sanitized
  persist()
}

export function clearPostgresPorts(): void {
  setPostgresPorts({})
}

/** PostgreSQL 参数的默认值：不在 AppConfig 内，经 PgConfigState.defaults 下发给界面 */
export const PG_DEFAULTS: PgConfig = {
  maxConnections: 100,
  sharedBuffers: '128MB',
  workMem: '4MB',
  maintenanceWorkMem: '64MB',
  effectiveCacheSize: '4GB'
}

function pickPgMemory(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const text = value.trim().toUpperCase()
  return /^\d+(?:KB|MB|GB|TB|K|M|G|T)?$/.test(text) ? text : fallback
}

export function normalizePgConfig(raw: unknown): PgConfig {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const max = Number(value.maxConnections)
  return {
    maxConnections:
      Number.isInteger(max) && max >= 10 && max <= 1000 ? max : PG_DEFAULTS.maxConnections,
    sharedBuffers: pickPgMemory(value.sharedBuffers, PG_DEFAULTS.sharedBuffers),
    workMem: pickPgMemory(value.workMem, PG_DEFAULTS.workMem),
    maintenanceWorkMem: pickPgMemory(value.maintenanceWorkMem, PG_DEFAULTS.maintenanceWorkMem),
    effectiveCacheSize: pickPgMemory(value.effectiveCacheSize, PG_DEFAULTS.effectiveCacheSize)
  }
}

function normalizePgConfigs(raw: unknown): Record<string, PgConfig> {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const map: Record<string, PgConfig> = {}
  for (const [version, config] of Object.entries(value)) {
    if (!/^\d+(?:\.\d+){2}$/.test(version)) continue
    map[version] = normalizePgConfig(config)
  }
  return map
}

export function getPgConfig(version: string): PgConfig | undefined {
  return getSettings().pgConfigs[version]
}

export function setPgConfig(version: string, config: PgConfig): void {
  getSettings().pgConfigs[version] = normalizePgConfig(config)
  persist()
}

export function clearPgConfig(version: string): void {
  delete getSettings().pgConfigs[version]
  persist()
}

export function getCatalogCache(): Partial<Record<ServiceKind, CatalogCache>> {
  return getSettings().catalogCache
}

export function getLastRunning(): Partial<Record<ServiceKind, string[]>> {
  return getSettings().lastRunning
}

/** 保存当前运行版本快照；内容不变时不写盘 */
export function setLastRunning(next: Partial<Record<ServiceKind, string[]>>): void {
  const settings = getSettings()
  const sanitized = normalizeLastRunning(next)
  if (JSON.stringify(settings.lastRunning) === JSON.stringify(sanitized)) return
  settings.lastRunning = sanitized
  persist()
}

/** 保存某个服务的在线目录；成功抓取后调用，重启后仍可展示 */
export function setCatalogCache(kind: ServiceKind, items: CatalogItem[]): void {
  const settings = getSettings()
  settings.catalogCache[kind] = {
    items: items.map((item) => ({ version: item.version, sizeMB: item.sizeMB })),
    fetchedAt: Date.now()
  }
  persist()
}

/** 保存 PHP 端口映射；内容不变时不写盘 */
export function setPhpPorts(next: Record<string, number>): void {
  const settings = getSettings()
  const sanitized = normalizePhpPorts(next)
  const same =
    Object.keys(settings.phpPorts).length === Object.keys(sanitized).length &&
    Object.entries(sanitized).every(([version, port]) => settings.phpPorts[version] === port)
  if (same) return
  settings.phpPorts = sanitized
  persist()
}

/** 清空 PHP 端口映射，下次启动 / 生成配置时重新分配 */
export function clearPhpPorts(): void {
  setPhpPorts({})
}

/** 手动指定某个已安装版本的端口，写入对应映射；分配器后续会保留该值 */
export function setVersionPort(kind: ServiceKind, version: string, port: number): void {
  const settings = getSettings()
  const map =
    kind === 'php'
      ? settings.phpPorts
      : kind === 'mysql'
        ? settings.mysqlPorts
        : kind === 'redis'
          ? settings.redisPorts
          : kind === 'mongodb'
            ? settings.mongoPorts
            : kind === 'postgresql'
              ? settings.postgresPorts
              : null
  if (!map) throw new Error(`不支持修改 ${kind} 的端口`)
  if (map[version] === port) return
  map[version] = port
  persist()
}

export function setPreferences(patch: Partial<AppPreferences>): AppPreferences {
  const settings = getSettings()
  const merged = {
    ...settings.preferences,
    ...patch,
    autoStartServices: normalizeAutoStartServices({
      ...settings.preferences.autoStartServices,
      ...(patch.autoStartServices ?? {})
    })
  }
  settings.preferences = {
    ...merged,
    controlPort: normalizeControlPort(merged.controlPort, settings.preferences.controlPort)
  }
  persist()
  return settings.preferences
}

/** 读取生效配置（已归一化） */
export function getConfig(): AppConfig {
  return getSettings().config
}

/** 内置默认值（深拷贝）；界面「恢复默认值」与范围提示以它为准 */
export function getConfigDefaults(): AppConfig {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as AppConfig
}

/** 保存配置：归一化后落盘，返回实际生效值 */
export function setConfig(next: AppConfig): AppConfig {
  const settings = getSettings()
  settings.config = normalizeConfig(next)
  persist()
  return settings.config
}

/** 记录主窗口尺寸；无变化时不写盘 */
export function setWindowBounds(width: number, height: number): void {
  const settings = getSettings()
  const next = normalizeWindow({ width, height })
  if (!next) return
  if (settings.window && settings.window.width === next.width && settings.window.height === next.height) return
  settings.window = next
  persist()
}