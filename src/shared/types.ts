export type ServiceKind = 'php' | 'mysql' | 'nginx' | 'redis' | 'mongodb' | 'postgresql'

export interface CatalogItem {
  version: string
  sizeMB: number
}

/** 在线目录缓存：持久化最近一次成功抓取的结果 */
export interface CatalogCache {
  items: CatalogItem[]
  /** 抓取时间（epoch ms） */
  fetchedAt: number
}

export interface ServiceInstance {
  version: string
  port: number
  pid: number
}

export interface ServiceStatus {
  kind: ServiceKind
  running: boolean
  pid?: number
  port: number
  version: string
  startedAt?: number
  /** PHP / MySQL / Redis / MongoDB 多版本实例；Nginx 为空 */
  instances?: ServiceInstance[]
}

/** 端口占用检测结果；owner 为空表示端口空闲 */
export interface PortOwnerInfo {
  port: number
  owner: { pid: number; name: string } | null
  /** 系统关键进程或 DevDock 自身，不可结束 */
  protected: boolean
  reason?: string
  /** 占用进程的可执行文件路径；无权限或查询失败时为空 */
  exePath?: string
  /** 释放端口的建议步骤，直接展示给用户 */
  hints: string[]
}

/** 本地 HTTPS 证书状态：mkcert 可执行文件、根证书与系统信任情况 */
export interface CertState {
  installed: boolean
  caReady: boolean
  trusted: boolean
  version: string
  caRoot: string
  warning?: string
}

export interface CertReissueResult {
  siteId: string
  name: string
  ok: boolean
  error?: string
}

/** 本地邮件服务（Mailpit）状态 */
export interface MailpitState {
  installed: boolean
  running: boolean
  pid?: number
  smtpPort: number
  uiPort: number
  url: string
  version: string
}

/** 可由 DevDock 一键安装的 PHP 扩展（PECL Windows 构建） */
export interface PhpExtensionEntry {
  name: string
  title: string
  note: string
  /** ext/php_<name>.dll 是否存在 */
  installed: boolean
  /** 是否写在该版本的扩展列表里 */
  enabled: boolean
}

export interface PhpExtensionsState {
  version: string
  phpMinor: string
  build: string
  entries: PhpExtensionEntry[]
}

/** PostgreSQL 管理面板状态 */
export interface PgOverview {
  version: string
  port: number
  databases: string[]
  selected: string
  tables: string[]
}

/** PostgreSQL 版本参数（写入数据目录 postgresql.conf 的 DevDock 管理块） */
export interface PgConfig {
  maxConnections: number
  sharedBuffers: string
  workMem: string
  maintenanceWorkMem: string
  effectiveCacheSize: string
}

export interface PgConfigState {
  version: string
  installed: boolean
  confPath: string
  /** 数据目录已初始化且存在 postgresql.conf */
  fromFile: boolean
  /** 内置默认值，供面板「恢复默认值」使用 */
  defaults: PgConfig
  config: PgConfig
}

export interface AppState {
  homeDir: string
  runtimeDir: string
  wwwDir: string
  logsDir: string
  ports: Record<ServiceKind, number>
  phpPorts: Record<string, number>
  mysqlPorts: Record<string, number>
  redisPorts: Record<string, number>
  mongoPorts: Record<string, number>
  postgresPorts: Record<string, number>
  active: Record<ServiceKind, string>
  services: ServiceStatus[]
  installed: Record<ServiceKind, string[]>
  catalog: Record<ServiceKind, CatalogItem[]>
  /** 在线目录最近一次抓取时间（epoch ms）；没有缓存时该服务为空 */
  catalogFetchedAt: Partial<Record<ServiceKind, number>>
  /** 一次性提示（如 settings 修复），界面 toast 后由主进程清空 */
  notice?: string
}

export interface DownloadProgress {
  kind: ServiceKind
  version: string
  received: number
  total: number
  percent: number
  done: boolean
  error?: string
}

/** Mailpit 安装包的下载进度；独立于运行时下载，走单独通道广播 */
export interface MailpitDownloadProgress {
  received: number
  total: number
  percent: number
  /** 实时速度，字节/秒 */
  speed: number
  done: boolean
  error?: string
}

export type OpenTarget = 'home' | 'runtime' | 'www' | 'logs' | 'config' | 'nginx-custom'

export interface AppInfo {
  version: string
  electron: string
  chrome: string
  node: string
}

/** 更新检查结果；检查失败时按无更新处理 */
export interface UpdateInfo {
  current: string
  latest: string
  url: string
  hasUpdate: boolean
}

export interface MysqlOverview {
  installed: boolean
  running: boolean
  port: number
  version: string
  passwordSet: boolean
  reachable: boolean
}

export interface MysqlAccount {
  user: string
  host: string
}

export interface MysqlColumn {
  field: string
  type: string
  nullable: boolean
  key: string
  default: string | null
  extra: string
}

export interface MysqlTableData {
  columns: MysqlColumn[]
  rows: string[][]
  truncated: boolean
}

export interface MysqlQueryResult {
  columns: string[]
  rows: string[][]
  truncated: boolean
}

export interface MysqlLogs {
  error: string
  slow: string
}

/** MongoDB 管理面板状态 */
export interface MongoOverview {
  installed: boolean
  running: boolean
  port: number
  version: string
  reachable: boolean
}

export interface MongoCollectionInfo {
  name: string
  count: number
}

/** 文档以 JSON 字符串返回，界面直接展示 */
export interface MongoDocuments {
  documents: string[]
  truncated: boolean
}

export interface CreateAccountInput {
  user: string
  host: string
  password: string
  database: string
  readOnly: boolean
}

export type RewriteRule = 'none' | 'thinkphp' | 'laravel' | 'wordpress'

export interface SiteSyncGhostMode {
  clicks: boolean
  forms: boolean
  scroll: boolean
  location: boolean
}

/** 站点开发同步参数（BrowserSync） */
export interface SiteSyncConfig {
  /** 要监听的目录或文件；为空表示站点根目录 */
  watchFiles: string[]
  /** 忽略的 glob，默认忽略 node_modules / .git / .idea / .vscode */
  ignored: string[]
  ghostMode: SiteSyncGhostMode
  /** 0 表示自动分配（3000 起） */
  port: number
  /** 打开同步地址时追加的路径，例如 /index.php */
  startPath: string
  /** 是否允许局域网访问（监听 0.0.0.0） */
  lan: boolean
}

export interface SiteConfig {
  id: string
  name: string
  /** 第一个为主域名 */
  domains: string[]
  /** 项目目录（绝对路径）：命令运行、开发同步监听的基准 */
  projectDir: string
  /** 网站子目录（相对项目目录）：Nginx 对外根目录；空串表示项目目录本身 */
  publicDir: string
  /** HTTP 监听端口；必填，默认 80 */
  port: number
  /** 站点 PHP 版本；空字符串表示纯静态，不接 PHP */
  phpVersion: string
  /** 绑定的 Node 版本；空串表示不绑定（node 任务回落到默认版本） */
  nodeVersion: string
  /** index 文件顺序，空格分隔；缺省按 PHP / 纯静态取默认 */
  indexFiles: string
  /** 写入该站点 server {} 内的 Nginx 配置（location /、额外 location、header 等） */
  extraConfig: string
  /** 项目信息（富文本 HTML）：生产服务器、线上 / 测试域名等 */
  notes: string
  ssl: boolean
  /** 站点 HTTPS 端口；未设置时跟随 config.service.sslPort */
  sslPort?: number
  syncConfig: SiteSyncConfig
}

export interface SiteInput {
  id?: string
  name: string
  domains: string[]
  projectDir: string
  publicDir?: string
  /** 站点 HTTP 端口；省略时取当前 Nginx HTTP 端口 */
  port?: number
  phpVersion: string
  nodeVersion?: string
  indexFiles?: string
  extraConfig?: string
  notes?: string
  ssl: boolean
  /** 站点 HTTPS 端口；省略时跟随 config.service.sslPort */
  sslPort?: number
}

export type SiteTaskKind = 'cron' | 'queue'

/** 任务执行器：php.exe 或 node.exe，两者都只拼接参数、不经过 shell */
export type SiteTaskRunner = 'php' | 'node'

/** 脚本库条目：全局保存的可复用命令，由站点任务通过 scriptId 引用 */
export interface TaskScriptConfig {
  id: string
  /** 全局唯一，1-40 字符 */
  name: string
  /** 执行器；引用脚本的任务跟着脚本走 */
  runner: SiteTaskRunner
  /** 传给 php.exe / node.exe 的参数，不含可执行文件本身 */
  command: string
  /** 备注，最多 200 字符 */
  note: string
  createdAt: number
  updatedAt: number
}

export interface TaskScriptInput {
  id?: string
  name: string
  runner?: SiteTaskRunner
  command: string
  note?: string
}

/** 站点级任务：定时任务或队列常驻进程 */
export interface SiteTaskConfig {
  id: string
  siteId: string
  kind: SiteTaskKind
  /** 执行器；缺省 php（旧 settings.json 兼容）。引用脚本时以脚本为准 */
  runner: SiteTaskRunner
  /** 引用的脚本库 id；空串表示任务自带命令 */
  scriptId: string
  name: string
  /** 传给 php.exe / node.exe 的参数；引用脚本且为空表示跟随脚本最新命令 */
  command: string
  /** 5 字段 cron；queue 恒为空串 */
  cron: string
  /** cron 是否启用；queue 恒为 false */
  enabled: boolean
  /** queue 是否随 DevDock 启动 */
  autoStart: boolean
  /** queue 崩溃后是否自动重启 */
  autoRestart: boolean
  createdAt: number
  updatedAt: number
}

export interface SiteTaskInput {
  id?: string
  siteId: string
  kind: SiteTaskKind
  runner?: SiteTaskRunner
  scriptId?: string
  name: string
  command: string
  cron?: string
  enabled?: boolean
  autoStart?: boolean
  autoRestart?: boolean
}

export interface SiteTaskRuntime {
  taskId: string
  siteId: string
  kind: SiteTaskKind
  running: boolean
  pid?: number
  startedAt?: number
  nextRunAt?: number
  lastRunAt?: number
  lastExitCode?: number
  lastError?: string
  restarts: number
  logFile: string
}

export interface SiteTasksState {
  tasks: SiteTaskConfig[]
  runtimes: SiteTaskRuntime[]
  /** 脚本库，界面一次取全 */
  scripts: TaskScriptConfig[]
}

/** 全局任务：不依赖站点的定时任务 / 队列，必须指定执行目录 */
export interface GlobalTaskConfig {
  id: string
  kind: SiteTaskKind
  /** 执行器；缺省 php。引用脚本时以脚本为准 */
  runner: SiteTaskRunner
  /** 引用的脚本库 id；空串表示任务自带命令 */
  scriptId: string
  name: string
  /** 传给 php.exe / node.exe 的参数；引用脚本且为空表示跟随脚本最新命令 */
  command: string
  /** 执行目录：绝对路径，保存时要求存在 */
  cwd: string
  cron: string
  enabled: boolean
  autoStart: boolean
  autoRestart: boolean
  createdAt: number
  updatedAt: number
}

export interface GlobalTaskInput {
  id?: string
  kind: SiteTaskKind
  runner?: SiteTaskRunner
  scriptId?: string
  name: string
  command: string
  cwd: string
  cron?: string
  enabled?: boolean
  autoStart?: boolean
  autoRestart?: boolean
}

export interface GlobalTaskRuntime {
  taskId: string
  kind: SiteTaskKind
  /** 执行目录，界面直接展示 */
  cwd: string
  running: boolean
  pid?: number
  startedAt?: number
  nextRunAt?: number
  lastRunAt?: number
  lastExitCode?: number
  lastError?: string
  restarts: number
  logFile: string
}

export interface GlobalTasksState {
  tasks: GlobalTaskConfig[]
  runtimes: GlobalTaskRuntime[]
  /** 脚本库，与站点任务共用 */
  scripts: TaskScriptConfig[]
}

export interface HostsStatus {
  path: string
  writable: boolean
  managed: string[]
  backup?: string
}

export interface SitesState {
  sites: SiteConfig[]
  nginxPort: number
  sslPort: number
  hosts: HostsStatus
  /** 站点 id → 开发同步状态；未开启同步的站点不在其中 */
  syncs: Record<string, SiteSyncState>
}

export interface SiteSyncState {
  siteId: string
  running: boolean
  port: number
  localUrl: string
  lanUrls: string[]
  /** 配置里的启动路径，打开时追加到 localUrl */
  startPath: string
}

export type ThemeMode = 'dark' | 'light'

export interface AppPreferences {
  /** 关闭窗口时最小化到托盘而不是退出 */
  closeToTray: boolean
  /** 开机自启（与登录计划任务同步） */
  autoStart: boolean
  /** DevDock 启动时自动拉起哪些服务 */
  autoStartServices: Record<ServiceKind, boolean>
  theme: ThemeMode
  /** 本地控制服务端口（CLI / MCP），默认 3210；被占用时运行期回退随机端口 */
  controlPort: number
}

export interface PreferencesState extends AppPreferences {
  /** 计划任务里实际是否已注册开机自启 */
  autoStartRegistered: boolean
  /** 控制服务当前实际监听端口；0 表示未启动 */
  controlPortActive: number
}

export type GlobalCommandKind = 'php' | 'mysql' | 'node' | 'composer'

/** Node 在线目录项；lts 为 LTS 代号（如 Jod），false 表示 Current */
export interface NodeCatalogItem {
  version: string
  lts: string | false
  date?: string
}

export interface NodeVersionState {
  version: string
  lts: string | false
  active: boolean
}

/** Node 管理状态：版本 / 目录 / npm 镜像 / 全局命令 */
export interface NodeState {
  active: string
  versions: NodeVersionState[]
  catalog: NodeCatalogItem[]
  catalogFetchedAt: number
  /** 当前 .npmrc 中的 registry；未设置时为官方默认 */
  registry: string
  registryFile: string
  command: GlobalCommandInfo
  portable: boolean
}

export interface NodeDownloadProgress {
  version: string
  received: number
  total: number
  percent: number
  done: boolean
  error?: string
}

/** 某个服务的全局命令状态（写入当前用户 PATH） */
export interface GlobalCommandInfo {
  kind: GlobalCommandKind
  label: string
  /** PATH 中是否已包含 DevDock 的稳定入口 */
  enabled: boolean
  /** 是否有可用的默认版本 */
  available: boolean
  /** Composer 等独立工具是否已下载安装；PHP / MySQL 不填 */
  installed?: boolean
  /** 当前默认版本 */
  version: string
  /** 加入 PATH 的稳定入口目录 */
  entry: string
  /** 入口 junction 的实际指向 */
  target: string
  /** PATH 中检测到的其他同名命令（目录） */
  conflicts: string[]
  /** 系统 PATH（HKLM）中的同名命令；Windows 先加载系统 PATH，用户 PATH 覆盖不了 */
  systemConflicts?: string[]
}

export interface GlobalCommandsState {
  commands: GlobalCommandInfo[]
  /** portable / U 盘版：入口指向盘内路径，换电脑需重新开启 */
  portable: boolean
  /** 读取用户 PATH 失败时的原因 */
  error?: string
}

/** AI 接入档位：只读 / 标准 / 完全信任 */
export type AiPreset = 'readonly' | 'standard' | 'trusted'

export interface AiTokenInfo {
  id: string
  name: string
  preset: AiPreset
  /** 实际授予的 scope */
  scopes: string[]
  /** token 前缀，便于在列表里辨认；明文只在创建时显示一次 */
  prefix: string
  createdAt: number
  expiresAt?: number
  lastUsedAt?: number
}

export interface AiTokenCreateInput {
  name: string
  preset: AiPreset
  /** 有效天数；省略或 0 表示长期有效 */
  expiresInDays?: number
}

export interface AiTokenCreated {
  token: string
  info: AiTokenInfo
}

/** 某个 token 的会话信任：off / 30 分钟 / 直到应用重启 */
export type AiTrustedMode = 'off' | '30m' | 'session'

export interface AiTrustedState {
  mode: AiTrustedMode
  /** 30m 模式的到期时间；session 模式为空 */
  until: number | null
}

export interface AiState {
  /** 本地控制服务地址，不含 token */
  url: string
  /** MCP Streamable HTTP 端点 */
  mcpUrl: string
  tokens: AiTokenInfo[]
  /** token id → 本次会话信任状态；只存在内存，不落盘 */
  trusts: Record<string, AiTrustedState>
}

export interface AiConfirmationRequest {
  id: string
  command: string
  target: string
  risk: string
  /** 已脱敏的参数 */
  args: unknown
  /** 发起请求的 token，用于把「允许 30 分钟」限定在该 token */
  tokenId: string
  tokenLabel: string
  expiresAt: number
}

export type AiConfirmationDecision = 'once' | 'trusted30' | 'deny'

/** 内置 AI 助手（P45）：模型端点配置，读取时不含 apiKey 明文 */
export interface AiAgentConfigState {
  baseUrl: string
  model: string
  hasApiKey: boolean
}

export interface AiAgentConfigPatch {
  baseUrl?: string
  model?: string
  /** 留空表示不修改 */
  apiKey?: string
  clearApiKey?: boolean
}

export interface AgentToolView {
  id: string
  /** 命令名（如 service.start）；未知工具保留模型给的名称 */
  command: string
  /** 已脱敏的参数 */
  args: unknown
  status: 'running' | 'ok' | 'error'
  message: string
  durationMs?: number
}

export interface AgentChatItem {
  id: string
  role: 'user' | 'assistant'
  text: string
  tools: AgentToolView[]
  error?: string
  pending?: boolean
}

export interface AgentState {
  items: AgentChatItem[]
  busy: boolean
}

export interface AgentSendResult {
  runId: string
  items: AgentChatItem[]
}

export type AgentEvent =
  | { type: 'delta'; runId: string; itemId: string; text: string }
  | { type: 'tool-start'; runId: string; itemId: string; tool: AgentToolView }
  | { type: 'tool-end'; runId: string; itemId: string; tool: AgentToolView }
  | { type: 'done'; runId: string; item: AgentChatItem }
  | { type: 'error'; runId: string; item: AgentChatItem }

export interface StartAllResult {
  state: AppState
  /** 启动失败的服务及原因；全部成功时为空数组 */
  failed: string[]
}

/** PHP 生成参数（写入 php-<version>.ini） */
export interface PhpConfig {
  /** 候选扩展名；实际只开启 ext/ 下存在的 dll */
  extensions: string[]
  timezone: string
  memoryLimit: string
  uploadMaxFilesize: string
  postMaxSize: string
  maxExecutionTime: number
  maxInputTime: number
  opcache: boolean
}

/** 某个 PHP 版本的配置状态；版本单独配置优先，否则沿用默认模板 */
export interface PhpConfigState {
  version: string
  /** version = 该版本已有单独配置；default = 沿用 settings.config.service.php */
  effectiveFrom: 'version' | 'default'
  /** 已安装且存在 php.ini 时为 true，此时 config 读自文件中的受管项 */
  fromFile: boolean
  config: PhpConfig
  /** 生成的 php-<version>.ini 路径；默认模板为空串 */
  iniPath: string
  installed: boolean
  /** ext/ 下实际存在的扩展名（已去掉 php_ 前缀与 .dll） */
  availableExtensions: string[]
}

/** 「补全默认配置」的结果 */
export interface PhpIniCompleteResult {
  /** 已补全的 php.ini 路径 */
  path: string
  /** 补全前的备份文件；文件原本不存在、未做备份时为空串 */
  backup: string
  /** 追加的配置项数量；0 表示模板里的项都已存在 */
  added: number
}

/** 删除已安装版本的选项 */
export interface RemoveVersionOptions {
  /** MySQL / Redis：一并删除 data/<kind>/<version> 数据目录（不可恢复） */
  deleteData?: boolean
}

/** Nginx 编译信息（nginx -V） */
export interface NginxModulesState {
  version: string
  installed: boolean
  /** 原始输出；解析不到模块时也可直接展示 */
  output: string
  /** `--with-*_module` 列出的编译模块 */
  modules: string[]
  /** `--add-module` / `--add-dynamic-module` 引入的第三方模块 */
  thirdParty: string[]
  /** 完整 configure arguments */
  args: string[]
}

/** Nginx 生成参数（写入 nginx.conf） */
export interface NginxConfig {
  workerProcesses: number
  clientMaxBodySize: string
  /** 追加到 http {} 内的自定义配置（gzip、全局 header 等） */
  extraConfig: string
}

/** MySQL 生成参数（写入 my.ini） */
export interface MysqlConfig {
  maxConnections: number
  longQueryTime: number
  /** 单条 SQL 与结果包上限，如 64M */
  maxAllowedPacket: string
  /** InnoDB 缓冲池大小，如 128M */
  innodbBufferPoolSize: string
  characterSet: string
  collation: string
  sqlMode: string
  slowQueryLog: boolean
}

/** 某个 MySQL 版本的配置状态；版本单独配置优先，否则沿用默认模板 */
export interface MysqlConfigState {
  version: string
  /** version = 该版本已有单独配置；default = 沿用 settings.config.service.mysql */
  effectiveFrom: 'version' | 'default'
  /** 已安装且存在 my.ini 时为 true，此时 config 读自文件中的受管项 */
  fromFile: boolean
  config: MysqlConfig
  /** 生成的 my-<version>.ini 路径；默认模板为空串 */
  iniPath: string
  installed: boolean
}

/** Redis 生成参数（写入 redis-<version>.conf） */
export interface RedisConfig {
  /** 是否允许局域网访问：开启后 bind 0.0.0.0，否则只监听 127.0.0.1 */
  lan: boolean
  /** 访问密码；空串表示不设密码 */
  requirepass: string
  /** maxmemory，如 512M；0 表示不限制 */
  maxmemory: string
  maxclients: number
}

/** 某个 Redis 版本的配置状态；版本单独配置优先，否则沿用默认模板 */
export interface RedisConfigState {
  version: string
  /** version = 该版本已有单独配置；default = 沿用 settings.config.service.redis */
  effectiveFrom: 'version' | 'default'
  config: RedisConfig
  confPath: string
  installed: boolean
  /** 实际使用的端口（来自版本端口映射） */
  port: number
}

/** MySQL「补全默认配置」的结果 */
export interface MysqlIniCompleteResult {
  path: string
  /** 补全前的备份文件；文件原本不存在、未做备份时为空串 */
  backup: string
  /** 追加的配置项数量 */
  added: number
}

/** 服务生成参数 */
export interface ServiceConfig {
  /** Nginx 对外 HTTP 端口（默认 80；非 80 时访问站点要带 :端口） */
  nginxPort: number
  /** 站点 HTTPS 监听端口 */
  sslPort: number
  php: PhpConfig
  nginx: NginxConfig
  mysql: MysqlConfig
  redis: RedisConfig
}

/** 服务就绪等待上限（秒） */
export interface ReadyTimeoutConfig {
  nginx: number
  php: number
  mysql: number
  redis: number
  mongodb: number
  postgresql: number
}

/** 运行阈值：下载、查询、就绪判定、日志与界面轮询 */
export interface RuntimeConfig {
  downloadTimeoutSec: number
  downloadMaxAttempts: number
  downloadMaxStalled: number
  queryTimeoutSec: number
  dumpTimeoutMin: number
  maxRows: number
  tablePreviewRows: number
  readyTimeoutSec: ReadyTimeoutConfig
  stopWaitSec: number
  certDays: number
  logLines: number
  statusPollMs: number
  logRefreshMs: number
}

export interface AppConfig {
  service: ServiceConfig
  runtime: RuntimeConfig
}

// ---------- 接口调试（P27） ----------

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'
export type ApiBodyMode = 'none' | 'json' | 'text' | 'xml' | 'form-urlencoded' | 'form-data' | 'binary'
export type ApiAuthType = 'none' | 'bearer' | 'basic' | 'apikey'

export interface ApiKeyValue {
  id: string
  key: string
  value: string
  enabled: boolean
  /** 为 true 时命令输出与文档导出中脱敏 */
  secret?: boolean
}

export interface ApiBody {
  mode: ApiBodyMode
  text: string
  params: ApiKeyValue[]
  filePath: string
}

export interface ApiAuth {
  type: ApiAuthType
  token: string
  username: string
  password: string
  /** apikey 的键名 */
  key: string
  value: string
  in: 'header' | 'query'
}

export type ApiAssertionType = 'status' | 'json' | 'header' | 'text' | 'time'
export type ApiAssertionOperator = 'eq' | 'neq' | 'contains' | 'exists' | 'lt' | 'gt'

export interface ApiAssertion {
  id: string
  type: ApiAssertionType
  /** json 路径或响应头名 */
  target: string
  operator: ApiAssertionOperator
  value: string
  enabled: boolean
}

export type ApiExtractType = 'json' | 'header' | 'cookie'

export interface ApiExtractRule {
  id: string
  /** 写入的变量名 */
  name: string
  type: ApiExtractType
  /** JSON 路径 / 头名 / Cookie 名 */
  path: string
  enabled: boolean
}

export interface ApiResponseHeader {
  name: string
  value: string
}

export interface ApiExample {
  id: string
  name: string
  status: number
  headers: ApiResponseHeader[]
  body: string
  at: number
}

export interface ApiRequest {
  id: string
  name: string
  method: ApiMethod
  url: string
  params: ApiKeyValue[]
  headers: ApiKeyValue[]
  body: ApiBody
  auth: ApiAuth
  /** Markdown 说明，用于文档页与导出 */
  description: string
  assertions: ApiAssertion[]
  extract: ApiExtractRule[]
  examples: ApiExample[]
  preScript: string
  postScript: string
  followRedirects: boolean
  verifyTls: boolean
  timeoutMs: number
}

export type ApiNode = { type: 'folder'; folder: ApiFolder } | { type: 'request'; request: ApiRequest }

export interface ApiFolder {
  id: string
  name: string
  description: string
  preScript: string
  postScript: string
  children: ApiNode[]
}

export interface ApiCollection {
  id: string
  name: string
  description: string
  variables: ApiKeyValue[]
  preScript: string
  postScript: string
  children: ApiNode[]
  createdAt: number
  updatedAt: number
}

export interface ApiEnvironment {
  id: string
  name: string
  variables: ApiKeyValue[]
}

export interface ApiHistoryEntry {
  id: string
  at: number
  request: ApiRequest
  status: number
  statusText: string
  durationMs: number
  size: number
  url: string
  error?: string
}

export interface ApiCookie {
  domain: string
  name: string
  value: string
  path: string
  expiresAt?: number
  httpOnly: boolean
  secure: boolean
  sameSite?: string
  /** 没有 Domain 属性时只对请求主机生效 */
  hostOnly: boolean
}

export interface ApiSendInput {
  /** 已保存请求的 id 或名称 */
  ref?: string
  /** 内联请求；与 ref 二选一 */
  request?: ApiRequest
  collectionId?: string
  environmentId?: string
  variables?: Record<string, string>
  /** 默认 true；批量运行时逐条写入历史 */
  saveHistory?: boolean
}

export interface ApiAssertionResult {
  id: string
  type: ApiAssertionType | 'script'
  target: string
  operator: ApiAssertionOperator
  expected: string
  actual: string
  passed: boolean
  message?: string
}

export interface ApiScriptLog {
  level: 'log' | 'warn' | 'error'
  text: string
}

export interface ApiSendResult {
  ok: boolean
  status: number
  statusText: string
  url: string
  durationMs: number
  size: number
  headers: ApiResponseHeader[]
  body: string
  /** 二进制响应时 body 为 base64 */
  binary: boolean
  truncated: boolean
  contentType: string
  assertions: ApiAssertionResult[]
  extracted: Record<string, string>
  logs: ApiScriptLog[]
  cookies: ApiCookie[]
  missingVariables: string[]
  error?: string
}

export interface ApiRunInput {
  collectionId: string
  environmentId?: string
  variables?: Record<string, string>
  /** 默认 true */
  stopOnFailure?: boolean
}

export interface ApiRunItem {
  requestId: string
  name: string
  ok: boolean
  status: number
  durationMs: number
  passed: number
  failed: number
  error?: string
}

export interface ApiRunResult {
  total: number
  passed: number
  failed: number
  stopped: boolean
  items: ApiRunItem[]
}

export interface ApiState {
  collections: ApiCollection[]
  environments: ApiEnvironment[]
  globals: ApiKeyValue[]
  history: ApiHistoryEntry[]
  cookies: ApiCookie[]
}

export interface MockStartInput {
  port?: number
  /** 环境 id 或名称；用于渲染示例中的 {{var}} */
  environment?: string
}

export interface MockTargetInfo {
  /** 渲染后的 host；空字符串表示相对路径请求 */
  host: string
  /** 全局 host 地址，如 http://127.0.0.1:3211/api.a.com */
  baseUrl: string
  /** 集合内兜底地址，如 http://127.0.0.1:3211/col_abc/api.a.com */
  scopedBaseUrl: string
  requestCount: number
}

export interface MockSkippedRequest {
  id: string
  name: string
  collection: string
  reason: string
}

export interface MockCollectionInfo {
  id: string
  name: string
  /** 集合根地址，用于相对路径请求 */
  baseUrl: string
  requestCount: number
  targets: MockTargetInfo[]
}

export interface MockDuplicateRequest {
  id: string
  name: string
  collection: string
}

export interface MockDuplicate {
  method: string
  host: string
  path: string
  requests: MockDuplicateRequest[]
}

export interface MockHit {
  at: number
  method: string
  path: string
  status: number
  durationMs: number
  request?: string
  collection?: string
  note?: string
}

export interface MockStatus {
  running: boolean
  port: number
  url: string
  environment: { id: string; name: string } | null
  /** 唯一 method + path 数量 */
  routeCount: number
  /** 参与 Mock 的请求总数 */
  requestCount: number
  collections: MockCollectionInfo[]
  duplicates: MockDuplicate[]
  /** URL 为空等无法参与 Mock 的请求 */
  skipped: MockSkippedRequest[]
  startedAt?: number
  /** 最近 50 条命中，完整日志用 mock.logs */
  hits: MockHit[]
}

export interface ApiRequestDraft {
  request: ApiRequest
  warnings: string[]
}

export interface DevDockApi {
  getState(): Promise<AppState>
  getInfo(): Promise<AppInfo>
  checkUpdate(): Promise<UpdateInfo>
  start(kind: ServiceKind): Promise<AppState>
  startVersion(kind: ServiceKind, version: string): Promise<AppState>
  stopVersion(kind: ServiceKind, version: string): Promise<AppState>
  startAll(): Promise<StartAllResult>
  stop(kind: ServiceKind): Promise<AppState>
  restart(kind: ServiceKind): Promise<AppState>
  /** 只重启正在运行的版本；未运行时返回 restarted=false */
  restartVersion(kind: ServiceKind, version: string): Promise<{ restarted: boolean }>
  activate(kind: ServiceKind, version: string): Promise<AppState>
  /** 只切换默认版本，不启动 / 停止 / 重启任何服务 */
  setDefault(kind: ServiceKind, version: string): Promise<AppState>
  removeVersion(kind: ServiceKind, version: string, options?: RemoveVersionOptions): Promise<AppState>
  setPort(kind: ServiceKind, port: number): Promise<AppState>
  /** 修改某个已安装版本的端口；运行中的实例会重启 */
  setVersionPort(kind: ServiceKind, version: string, port: number): Promise<AppState>
  inspectPort(port: number): Promise<PortOwnerInfo>
  killPortOwner(port: number, pid: number): Promise<PortOwnerInfo>
  certState(): Promise<CertState>
  certInstall(): Promise<CertState>
  certTrust(): Promise<CertState>
  certReissue(): Promise<CertReissueResult[]>
  mailpitState(): Promise<MailpitState>
  mailpitInstall(): Promise<MailpitState>
  mailpitStart(): Promise<MailpitState>
  mailpitStop(): Promise<MailpitState>
  mailpitSetPorts(smtpPort: number, uiPort: number): Promise<MailpitState>
  mailpitCancelInstall(): Promise<void>
  mailpitUninstall(): Promise<MailpitState>
  onMailpitDownload(cb: (p: MailpitDownloadProgress) => void): () => void
  phpExtensions(version: string): Promise<PhpExtensionsState>
  phpInstallExtension(version: string, ext: string): Promise<PhpExtensionsState>
  phpRemoveExtension(version: string, ext: string): Promise<PhpExtensionsState>
  pgOverview(version: string): Promise<PgOverview>
  pgTables(version: string, db: string): Promise<string[]>
  pgQuery(version: string, db: string, sql: string): Promise<string>
  pgCreateDatabase(version: string, name: string): Promise<PgOverview>
  pgDropDatabase(version: string, name: string): Promise<PgOverview>
  pgConfig(version: string): Promise<PgConfigState>
  pgSaveConfig(version: string, config: PgConfig): Promise<PgConfigState>
  pgOpenConf(version: string): Promise<void>
  importZip(kind: ServiceKind): Promise<AppState>
  download(kind: ServiceKind, version: string): Promise<AppState>
  refreshCatalog(kind: ServiceKind): Promise<AppState>
  cancel(kind: ServiceKind): Promise<void>
  readLog(kind: ServiceKind, lines: number): Promise<string>
  openPath(target: OpenTarget): Promise<void>
  openUrl(url: string): Promise<void>
  copyText(text: string): Promise<void>
  phpConfig(version: string): Promise<PhpConfigState>
  phpSaveConfig(version: string, config: PhpConfig): Promise<PhpConfigState>
  phpOpenIni(version: string): Promise<void>
  phpCompleteIni(version: string): Promise<PhpIniCompleteResult>
  nginxModules(): Promise<NginxModulesState>
  mysqlConfig(version: string): Promise<MysqlConfigState>
  mysqlSaveConfig(version: string, config: MysqlConfig): Promise<MysqlConfigState>
  mysqlOpenIni(version: string): Promise<void>
  mysqlCompleteIni(version: string): Promise<MysqlIniCompleteResult>
  redisConfig(version: string): Promise<RedisConfigState>
  redisSaveConfig(version: string, config: RedisConfig): Promise<RedisConfigState>
  redisOpenConf(version: string): Promise<void>
  redisOpenData(version: string): Promise<void>
  onDownload(cb: (p: DownloadProgress) => void): () => void
  nodeState(): Promise<NodeState>
  nodeRefreshCatalog(): Promise<NodeState>
  nodeDownload(version: string): Promise<NodeState>
  nodeCancel(): Promise<void>
  nodeImportZip(): Promise<NodeState>
  nodeRemove(version: string): Promise<NodeState>
  nodeSetDefault(version: string): Promise<NodeState>
  nodeSetRegistry(registry: string): Promise<NodeState>
  nodeSetGlobal(enabled: boolean): Promise<NodeState>
  nodeOpenDir(version?: string): Promise<void>
  onNodeDownload(cb: (p: NodeDownloadProgress) => void): () => void
  mysqlOverview(): Promise<MysqlOverview>
  mysqlSelect(version: string): Promise<MysqlOverview>
  mysqlSetRootPassword(currentPassword: string, newPassword: string): Promise<void>
  mysqlAccounts(): Promise<MysqlAccount[]>
  mysqlCreateAccount(input: CreateAccountInput): Promise<void>
  mysqlDropAccount(user: string, host: string): Promise<void>
  mysqlDatabases(): Promise<string[]>
  mysqlCreateDatabase(name: string): Promise<void>
  mysqlTables(database: string): Promise<string[]>
  mysqlTable(database: string, table: string): Promise<MysqlTableData>
  mysqlQuery(sql: string, database: string): Promise<MysqlQueryResult>
  mysqlExport(databases: string[], targetPath?: string): Promise<string>
  mysqlImport(database: string, sourcePath?: string): Promise<string>
  mysqlLogs(): Promise<MysqlLogs>
  mongoOverview(): Promise<MongoOverview>
  mongoSelect(version: string): Promise<MongoOverview>
  mongoDatabases(): Promise<string[]>
  mongoCollections(database: string): Promise<MongoCollectionInfo[]>
  mongoDocuments(database: string, collection: string, limit?: number): Promise<MongoDocuments>
  mongoQuery(database: string, collection: string, filter: string, limit?: number): Promise<MongoDocuments>
  sitesList(): Promise<SitesState>
  sitesSave(input: SiteInput): Promise<SitesState>
  sitesRemove(id: string): Promise<SitesState>
  sitesPickRoot(): Promise<string>
  sitesApplyHosts(): Promise<SitesState>
  sitesRestoreHosts(): Promise<SitesState>
  sitesHostsPreview(): Promise<string>
  sitesOpen(id: string): Promise<void>
  sitesOpenRoot(id: string): Promise<void>
  sitesSync(id: string, enabled: boolean): Promise<SitesState>
  sitesSaveSyncConfig(id: string, config: SiteSyncConfig): Promise<SitesState>
  tasksList(siteId?: string): Promise<SiteTasksState>
  taskSave(input: SiteTaskInput): Promise<SiteTasksState>
  taskRemove(id: string): Promise<SiteTasksState>
  taskRun(id: string): Promise<SiteTasksState>
  taskStart(id: string): Promise<SiteTasksState>
  taskStop(id: string): Promise<SiteTasksState>
  taskLog(id: string, lines: number): Promise<string>
  scriptSave(input: TaskScriptInput): Promise<SiteTasksState>
  scriptRemove(id: string): Promise<SiteTasksState>
  globalTasksList(): Promise<GlobalTasksState>
  globalTaskSave(input: GlobalTaskInput): Promise<GlobalTasksState>
  globalTaskRemove(id: string): Promise<GlobalTasksState>
  globalTaskRun(id: string): Promise<GlobalTasksState>
  globalTaskStart(id: string): Promise<GlobalTasksState>
  globalTaskStop(id: string): Promise<GlobalTasksState>
  globalTaskLog(id: string, lines: number): Promise<string>
  globalTaskOpenDir(id: string): Promise<void>
  apiState(): Promise<ApiState>
  apiSaveCollection(collection: ApiCollection): Promise<ApiState>
  apiReorderCollections(ids: string[]): Promise<ApiState>
  apiDuplicateCollection(collectionId: string): Promise<ApiState>
  apiDuplicateNode(collectionId: string, nodeId: string): Promise<ApiState>
  apiMoveNode(
    sourceCollectionId: string,
    nodeId: string,
    targetCollectionId: string,
    targetParentId: string,
    targetIndex?: number
  ): Promise<ApiState>
  apiSaveFolder(collectionId: string, folder: ApiFolder, parentId?: string): Promise<ApiState>
  apiSaveRequest(collectionId: string, request: ApiRequest, folderId?: string): Promise<ApiState>
  apiRemoveNode(id: string): Promise<ApiState>
  apiSaveEnvironment(environment: ApiEnvironment | null, globals?: ApiKeyValue[]): Promise<ApiState>
  apiRemoveEnvironment(id: string): Promise<ApiState>
  apiSend(input: ApiSendInput): Promise<ApiSendResult>
  apiRun(input: ApiRunInput): Promise<ApiRunResult>
  apiImportCurl(text: string): Promise<ApiRequestDraft>
  apiImportOpenapi(text?: string, path?: string): Promise<ApiState>
  apiPickOpenapi(): Promise<string>
  apiDocs(collectionId: string): Promise<{ markdown: string }>
  apiExportDocs(collectionId: string): Promise<string>
  apiHistoryClear(): Promise<ApiState>
  apiRemoveCookie(domain: string, name: string): Promise<ApiState>
  apiClearCookies(): Promise<ApiState>
  mockStatus(environment?: string): Promise<MockStatus>
  mockStart(input?: MockStartInput): Promise<MockStatus>
  mockStop(): Promise<MockStatus>
  mockLogs(lines?: number): Promise<MockHit[]>
  mockClearLogs(): Promise<MockStatus>
  preferences(): Promise<PreferencesState>
  updatePreferences(patch: Partial<AppPreferences>): Promise<PreferencesState>
  globalCommands(): Promise<GlobalCommandsState>
  setGlobalCommand(kind: GlobalCommandKind, enabled: boolean): Promise<GlobalCommandsState>
  installComposer(): Promise<GlobalCommandsState>
  uninstallComposer(): Promise<GlobalCommandsState>
  aiState(): Promise<AiState>
  aiCreateToken(input: AiTokenCreateInput): Promise<AiTokenCreated>
  aiRevokeToken(id: string): Promise<AiState>
  aiRevokeAllTokens(): Promise<AiState>
  aiSetTrusted(id: string, mode: AiTrustedMode): Promise<AiState>
  onAiConfirmation(cb: (request: AiConfirmationRequest) => void): () => void
  aiRespondConfirmation(id: string, decision: AiConfirmationDecision): Promise<void>
  aiAgentState(): Promise<AgentState>
  aiAgentSend(text: string): Promise<AgentSendResult>
  aiAgentCancel(): Promise<boolean>
  aiAgentClear(): Promise<AgentState>
  aiAgentGetConfig(): Promise<AiAgentConfigState>
  aiAgentSetConfig(patch: AiAgentConfigPatch): Promise<AiAgentConfigState>
  onAiAgentEvent(cb: (event: AgentEvent) => void): () => void
  config(): Promise<AppConfig>
  /** 内置默认值，供各参数面板「恢复默认值」使用 */
  configDefaults(): Promise<AppConfig>
  saveConfig(config: AppConfig): Promise<AppConfig>
}