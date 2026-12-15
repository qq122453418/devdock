import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { configDir, genDir, logsDir, wwwDir, mysqlDataDir, redisDataDir, mongoDataDir, slash } from '../paths'
import { getMysqlConfig, getPhpConfig, getRedisConfig, getSettings } from '../store'
import { defaultIndexFiles, siteDocumentRoot } from '../../shared/site'
import { parseManagedPhpIni, patchManagedPhpIni } from '../../shared/php-ini'
import {
  MYSQL_INI_TEMPLATE,
  completeMysqlIniText,
  parseManagedMysqlIni,
  patchMysqlIni,
  type MysqlIniEntry
} from '../../shared/mysql-ini'
import { getBinary, isInstalled, resolveActive, versionDir } from './runtime-manager'
import type {
  MysqlConfig,
  MysqlIniCompleteResult,
  NginxModulesState,
  PhpConfig,
  PhpIniCompleteResult,
  ServiceKind,
  SiteConfig
} from '../../shared/types'

/** Nginx 对外 HTTP 端口：唯一真源是 config.service.nginxPort（默认 80） */
export function nginxPort(): number {
  return getSettings().config.service.nginxPort
}

export function sslCertPath(siteId: string): string {
  return join(configDir, 'ssl', `${siteId}.crt`)
}

export function sslKeyPath(siteId: string): string {
  return join(configDir, 'ssl', `${siteId}.key`)
}

function fastcgiBlock(phpPort: number): string {
  return `        location ~ \\.php$ {
            fastcgi_pass   127.0.0.1:${phpPort};
            fastcgi_index  index.php;
            fastcgi_param  SCRIPT_FILENAME  $document_root$fastcgi_script_name;
            fastcgi_param  QUERY_STRING     $query_string;
            fastcgi_param  REQUEST_METHOD   $request_method;
            fastcgi_param  CONTENT_TYPE     $content_type;
            fastcgi_param  CONTENT_LENGTH   $content_length;
            fastcgi_param  SCRIPT_NAME      $fastcgi_script_name;
            fastcgi_param  REQUEST_URI      $request_uri;
            fastcgi_param  DOCUMENT_ROOT    $document_root;
            fastcgi_param  SERVER_PROTOCOL  $server_protocol;
            fastcgi_param  REMOTE_ADDR      $remote_addr;
            fastcgi_param  REMOTE_PORT      $remote_port;
            fastcgi_param  SERVER_ADDR      $server_addr;
            fastcgi_param  SERVER_PORT      $server_port;
            fastcgi_param  SERVER_NAME      $server_name;
            fastcgi_param  SERVER_SOFTWARE  nginx;
            fastcgi_param  REDIRECT_STATUS  200;
        }`
}

const SECURITY_BLOCK = `        location ~ /\\.(ht|git|env) {
            deny all;
        }`

const STATIC_PHP_BLOCK = `        location ~ \\.php$ {
            return 404;
        }`

/** 把多行自定义配置缩进到目标块内 */
function indentBlock(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces)
  return text
    .split(/\r?\n/)
    .map((line) => (line.trim() ? pad + line.trimEnd() : ''))
    .join('\n')
}

function defaultServer(phpPort: number, httpPort: number): string {
  return `    server {
        listen       ${httpPort} default_server;
        server_name  _;
        root         "${slash(wwwDir)}";
        index        index.php index.html index.htm;

        location / {
            try_files $uri $uri/ /index.php$is_args$args;
        }

${fastcgiBlock(phpPort)}

${SECURITY_BLOCK}
    }`
}

function siteServer(site: SiteConfig, phpPort: number | null, sslPort: number): string {
  const cert = sslCertPath(site.id)
  const key = sslKeyPath(site.id)
  const hasSsl = site.ssl && existsSync(cert) && existsSync(key)
  const listenLines = [`        listen       ${site.port};`]
  if (hasSsl) {
    // 站点没单填 HTTPS 端口时跟随全局
    listenLines.push(`        listen       ${site.sslPort ?? sslPort} ssl;`)
    listenLines.push(`        ssl_certificate     "${slash(cert)}";`)
    listenLines.push(`        ssl_certificate_key "${slash(key)}";`)
  }
  const extra = site.extraConfig.trim() ? `\n${indentBlock(site.extraConfig, 8)}\n` : ''
  // index 由站点自行配置；缺省按 PHP / 纯静态取默认（纯静态不能把 index.php 放最前）
  const indexFiles = site.indexFiles.trim() || defaultIndexFiles(Boolean(phpPort))
  return `    server {
${listenLines.join('\n')}
        server_name  ${site.domains.join(' ')};
        root         "${slash(siteDocumentRoot(site.projectDir, site.publicDir))}";
        index        ${indexFiles};

${phpPort ? fastcgiBlock(phpPort) : STATIC_PHP_BLOCK}

${SECURITY_BLOCK}${extra}    }`
}

export function writeNginxConf(): string {
  const { ports, sites, config, phpPorts } = getSettings()
  const activePhp = resolveActive('php')
  const defaultPhpPort = phpPorts[activePhp] ?? ports.php
  const sslPort = config.service.sslPort

  mkdirSync(nginxSitesDir(), { recursive: true })
  mkdirSync(nginxCustomDir(), { recursive: true })
  const snapshot = snapshotNginx()

  try {
    const written = new Set<string>()
    for (const site of sites) {
      const name = `${site.id}.conf`
      written.add(name)
      const body = siteServer(
        site,
        site.phpVersion ? (phpPorts[site.phpVersion] ?? ports.php) : null,
        sslPort
      )
      writeFileSync(
        join(nginxSitesDir(), name),
        `# 站点「${site.name}」由 DevDock 生成，手改会被覆盖；需要追加配置请用站点表单的“Nginx 配置”\n${body}\n`,
        'utf8'
      )
    }
    for (const name of readdirSync(nginxSitesDir())) {
      if (name.endsWith('.conf') && !written.has(name)) unlinkSync(join(nginxSitesDir(), name))
    }

    const globalExtra = config.service.nginx.extraConfig.trim()
      ? `${indentBlock(config.service.nginx.extraConfig, 4)}\n\n`
      : ''
    const content = `# 由 DevDock 自动生成，手动修改会在下次启动时被覆盖
# 站点配置：gen/sites/*.conf（生成）；自定义配置：gen/custom/*.conf（不覆盖）
worker_processes  ${config.service.nginx.workerProcesses};
daemon off;
pid "${slash(join(logsDir, 'nginx.pid'))}";
error_log "${slash(join(logsDir, 'nginx-error.log'))}" warn;

events {
    worker_connections  1024;
}

http {
    default_type  application/octet-stream;
    sendfile      on;
    tcp_nopush    on;
    keepalive_timeout  65;
    client_max_body_size ${config.service.nginx.clientMaxBodySize};
    access_log "${slash(join(logsDir, 'nginx-access.log'))}";

    types {
        text/html                             html htm;
        text/css                              css;
        application/javascript                js mjs;
        application/json                      json;
        image/png                             png;
        image/jpeg                            jpg jpeg;
        image/gif                             gif;
        image/svg+xml                         svg;
        image/x-icon                          ico;
        font/woff                             woff;
        font/woff2                            woff2;
        text/plain                            txt;
        application/pdf                       pdf;
        application/zip                       zip;
    }

${globalExtra}    include "${slash(join(nginxSitesDir(), '*.conf'))}";
    include "${slash(join(nginxCustomDir(), '*.conf'))}";

${defaultServer(defaultPhpPort, config.service.nginxPort)}
}
`
    writeFileSync(nginxConfPath(), content, 'utf8')

    const test = testNginxConf()
    if (!test.ok) {
      throw new Error(
        `Nginx 配置校验未通过（已回滚到上一份配置）：\n${test.output || 'nginx -t 无输出'}`
      )
    }
  } catch (error) {
    restoreNginx(snapshot)
    throw error
  }

  return nginxConfPath()
}

interface NginxSnapshot {
  main: string | null
  sites: Record<string, string>
}

function snapshotNginx(): NginxSnapshot {
  const sites: Record<string, string> = {}
  try {
    for (const name of readdirSync(nginxSitesDir())) {
      if (!name.endsWith('.conf')) continue
      sites[name] = readFileSync(join(nginxSitesDir(), name), 'utf8')
    }
  } catch {
    // 目录还不存在，视为空快照
  }
  const mainPath = nginxConfPath()
  return { main: existsSync(mainPath) ? readFileSync(mainPath, 'utf8') : null, sites }
}

function restoreNginx(snapshot: NginxSnapshot): void {
  try {
    for (const name of readdirSync(nginxSitesDir())) {
      if (name.endsWith('.conf') && !(name in snapshot.sites)) {
        unlinkSync(join(nginxSitesDir(), name))
      }
    }
  } catch {
    // 目录不可读时忽略，下面仍会重写快照内容
  }
  for (const [name, text] of Object.entries(snapshot.sites)) {
    writeFileSync(join(nginxSitesDir(), name), text, 'utf8')
  }
  if (snapshot.main === null) {
    try {
      unlinkSync(nginxConfPath())
    } catch {
      // 原本就没有 nginx.conf
    }
  } else {
    writeFileSync(nginxConfPath(), snapshot.main, 'utf8')
  }
}

/** 按引号切分 configure arguments */
function splitConfigureArgs(text: string): string[] {
  const args: string[] = []
  let current = ''
  let quote = ''
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = ''
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        args.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current) args.push(current)
  return args
}

/** 解析 nginx -V 输出：版本、--with-*_module 与第三方模块、完整编译参数 */
export function parseNginxModules(output: string): {
  version: string
  modules: string[]
  thirdParty: string[]
  args: string[]
} {
  const version = /nginx version:\s*nginx\/(\S+)/i.exec(output)?.[1] ?? ''
  const argsText = /configure arguments:\s*([\s\S]*)$/i.exec(output)?.[1]?.trim() ?? ''
  const args = argsText ? splitConfigureArgs(argsText) : []
  const modules = new Set<string>()
  const thirdParty = new Set<string>()
  for (const arg of args) {
    const withModule = /^--with-(.+_module)(?:=.*)?$/i.exec(arg)
    if (withModule) {
      modules.add(withModule[1])
      continue
    }
    const added = /^--add(?:-dynamic)?-module=(.+)$/i.exec(arg)
    if (added) {
      const name = added[1].replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      if (name) thirdParty.add(name)
    }
  }
  return { version, modules: [...modules], thirdParty: [...thirdParty], args }
}

/** 读取当前生效 Nginx 的编译信息（nginx -V） */
export function nginxModules(): NginxModulesState {
  const version = resolveActive('nginx')
  if (!version || !isInstalled('nginx', version)) {
    return { version, installed: false, output: '', modules: [], thirdParty: [], args: [] }
  }
  const dir = versionDir('nginx', version)
  const result = spawnSync(getBinary('nginx', version), ['-V'], {
    cwd: dir,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  const parsed = parseNginxModules(output)
  return { ...parsed, version: parsed.version || version, installed: true, output }
}

/** 用已安装的 Nginx 执行 -t；未安装时跳过校验 */
export function testNginxConf(): { ok: boolean; output: string } {
  const version = resolveActive('nginx')
  if (!version || !isInstalled('nginx', version)) return { ok: true, output: '' }
  const dir = versionDir('nginx', version)
  const result = spawnSync(getBinary('nginx', version), ['-t', '-p', dir, '-c', nginxConfPath()], {
    cwd: dir,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  return { ok: result.status === 0, output }
}

export function phpIniPath(version: string): string {
  return join(genDir, `php-${version}.ini`)
}

export function nginxConfPath(): string {
  return join(genDir, 'nginx.conf')
}

/** 每个站点一个生成文件，由 DevDock 全量覆盖 */
export function nginxSitesDir(): string {
  return join(genDir, 'sites')
}

/** 用户手写配置目录，DevDock 不覆盖，仅 include */
export function nginxCustomDir(): string {
  return join(genDir, 'custom')
}

/** 每个 MySQL 版本一份 my.ini，多实例可同时运行 */
export function myIniPath(version: string): string {
  return join(genDir, `my-${version}.ini`)
}

/** 每个 Redis 版本一份 redis.conf，多实例可同时运行 */
export function redisConfPath(version: string): string {
  return join(genDir, `redis-${version}.conf`)
}

/** 每个 MongoDB 版本一份 mongod.conf，多实例可同时运行 */
export function mongoConfPath(version: string): string {
  return join(genDir, `mongod-${version}.conf`)
}

/**
 * 生成 MongoDB 配置：只监听 127.0.0.1、不启用认证，dbPath 按版本隔离。
 * 日志不写 systemLog 文件：mongod 的 stdout/stderr 由 DevDock 收进 logs/mongodb-<version>.log，
 * 两处写同一个文件会因占用导致 mongod 启动失败。
 */
export function writeMongoConf(version: string): string {
  const { ports, mongoPorts } = getSettings()
  const port = mongoPorts[version] ?? ports.mongodb
  const dir = mongoDataDir(version)
  mkdirSync(dir, { recursive: true })
  const lines = [
    '# 由 DevDock 生成，启动时重写，手改会在下次启动被覆盖',
    'net:',
    '  bindIp: 127.0.0.1',
    `  port: ${port}`,
    'storage:',
    `  dbPath: "${slash(dir)}"`,
    ''
  ]
  const file = mongoConfPath(version)
  writeFileSync(file, lines.join('\n'), 'utf8')
  return file
}

/**
 * 生成 Redis 配置。Redis 每次启动都按受管项重写（与 nginx.conf 一致），
 * 手改会在下次启动被覆盖；需要长期生效的参数请用界面里的 Redis 配置。
 */
export function writeRedisConf(version: string): string {
  const { ports, redisPorts } = getSettings()
  const config = getRedisConfig(version)
  const port = redisPorts[version] ?? ports.redis
  const bind = config.lan ? '0.0.0.0' : '127.0.0.1'
  // 允许局域网且没设密码时，protected-mode 会拒绝外部连接，这里显式关闭
  const protectedMode = config.lan && !config.requirepass ? 'no' : 'yes'
  const password = config.requirepass
    ? [`requirepass "${config.requirepass.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`]
    : []
  const lines = [
    '# 由 DevDock 生成，启动时重写，手改会在下次启动被覆盖',
    '# 运行包来自 redis-windows 第三方构建（Redis 官方不提供 Windows 版）',
    `bind ${bind}`,
    `protected-mode ${protectedMode}`,
    `port ${port}`,
    'databases 16',
    `maxclients ${config.maxclients}`,
    `dir "${slash(redisDataDir(version))}"`,
    'dbfilename dump.rdb',
    'appendonly no',
    'save 900 1',
    `maxmemory ${config.maxmemory}`,
    `loglevel notice`,
    'logfile ""',
    ...password,
    ''
  ]
  const file = redisConfPath(version)
  writeFileSync(file, lines.join('\n'), 'utf8')
  return file
}

/** 官方 Windows 包的扩展文件带 php_ 前缀；两种命名都兼容 */
function extensionFile(extDir: string, name: string): string {
  return [`${name}.dll`, `php_${name}.dll`].find((file) => existsSync(join(extDir, file))) ?? ''
}

/** 该版本实际能加载的扩展行（ext/ 下存在才算）；opcache 与 xdebug 用 zend_extension */
export function phpExtensionLines(version: string, config: PhpConfig): string[] {
  const extDir = join(versionDir('php', version), 'ext')
  const lines: string[] = []
  for (const name of config.extensions) {
    if (name === 'opcache') continue
    const file = extensionFile(extDir, name)
    if (!file) continue
    lines.push(`${name === 'xdebug' ? 'zend_extension' : 'extension'}=${file}`)
  }
  const opcacheFile = extensionFile(extDir, 'opcache')
  if (config.opcache && opcacheFile) lines.push(`zend_extension=${opcacheFile}`)
  return lines
}

/** 解析 ini 行里的指令名（注释行也返回），段头与说明性注释返回 null */
function iniDirectiveKey(line: string): { key: string; commented: boolean } | null {
  const text = line.trim()
  if (!text || text.startsWith('[')) return null
  const commented = text.startsWith(';')
  const body = commented ? text.replace(/^;+\s*/, '') : text
  const eq = body.indexOf('=')
  if (eq <= 0) return null
  const key = body.slice(0, eq).trim()
  if (!/^[A-Za-z0-9_.\-]+$/.test(key)) return null
  return { key: key.toLowerCase(), commented }
}

/** [PHP] 段结束位置（下一个段头或文件末尾） */
function phpSectionEndIndex(lines: string[]): number {
  const start = lines.findIndex((line) => /^\s*\[PHP\]\s*$/i.test(line))
  if (start < 0) return lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*\[.+\]\s*$/.test(lines[i])) return i
  }
  return lines.length
}

/**
 * 把 DevDock 生效值写进官方模板：
 * - 模板里已有的指令（含 `;key =` 注释行）原位替换成生效行；
 * - 模板里没有的追加到 [PHP] 段末尾。
 */
function applyIniValues(text: string, entries: Array<[string, string]>): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingEol = /\r?\n$/.test(text)
  const lines = text.split(/\r?\n/)
  if (hadTrailingEol) lines.pop()

  const missing: string[] = []
  for (const [rawKey, value] of entries) {
    const key = rawKey.toLowerCase()
    let active = -1
    let commented = -1
    for (let i = 0; i < lines.length; i += 1) {
      const parsed = iniDirectiveKey(lines[i])
      if (!parsed || parsed.key !== key) continue
      if (!parsed.commented) {
        active = i
        break
      }
      if (commented < 0) commented = i
    }
    const line = `${rawKey} = ${value}`
    if (active >= 0) lines[active] = line
    else if (commented >= 0) lines[commented] = line
    else missing.push(line)
  }

  if (missing.length) lines.splice(phpSectionEndIndex(lines), 0, ...missing)
  return lines.join(eol) + (hadTrailingEol ? eol : '')
}

/** 该版本自带的官方 ini 模板；Windows 官方包都会附这两个文件之一 */
export function phpIniTemplatePath(version: string): string | null {
  const dir = versionDir('php', version)
  for (const name of ['php.ini-development', 'php.ini-production']) {
    const file = join(dir, name)
    if (existsSync(file)) return file
  }
  return null
}

export function writePhpIni(version: string): string {
  const php = getPhpConfig(version)
  const dir = versionDir('php', version)
  const extDir = join(dir, 'ext')
  const values: Array<[string, string]> = [
    ['extension_dir', `"${slash(extDir)}"`],
    ['cgi.force_redirect', '0'],
    ['cgi.fix_pathinfo', '1'],
    ['fastcgi.impersonate', '1'],
    ['date.timezone', php.timezone],
    ['display_errors', 'On'],
    ['display_startup_errors', 'On'],
    ['error_reporting', 'E_ALL'],
    ['log_errors', 'On'],
    ['error_log', `"${slash(join(logsDir, 'php-error.log'))}"`],
    ['memory_limit', php.memoryLimit],
    ['upload_max_filesize', php.uploadMaxFilesize],
    ['post_max_size', php.postMaxSize],
    ['max_execution_time', String(php.maxExecutionTime)],
    ['max_input_time', String(php.maxInputTime)],
    ['default_charset', '"UTF-8"'],
    ['session.save_path', `"${slash(join(dir, 'tmp'))}"`],
    ['opcache.enable', php.opcache ? '1' : '0'],
    ['opcache.enable_cli', '0']
  ]

  const template = phpIniTemplatePath(version)
  const body = template
    ? applyIniValues(readFileSync(template, 'utf8'), values)
    : `[PHP]\n${values.map(([key, value]) => `${key} = ${value}`).join('\n')}\n`
  const eol = body.includes('\r\n') ? '\r\n' : '\n'

  const header = [
    '; 由 DevDock 生成',
    template
      ? `; 基础模板：该版本的 ${basename(template)}，官方默认项都在本文件里，可直接搜索 key`
      : '; 该版本目录没有 php.ini-development / php.ini-production，使用内置精简模板',
    '; 启动不会覆盖本文件，可在 DevDock 里「打开 php.ini」直接修改',
    '; 在 DevDock 里保存只回写界面管理的参数与扩展，其他手改内容会保留',
    '; 旧版精简 ini 可用面板里的「补全默认配置」把模板中缺少的项以注释追加进来',
    ''
  ].join(eol)

  const extensions = phpExtensionLines(version, php)
  const extBlock = extensions.length
    ? `${eol}; ---- DevDock 启用的扩展（ext/ 下实际存在的 dll） ----${eol}${extensions.join(eol)}${eol}`
    : ''
  const content = header + (/\r?\n$/.test(body) ? body : body + eol) + extBlock
  const file = phpIniPath(version)
  writeFileSync(file, content, 'utf8')
  return file
}

function timestamp(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 把该版本官方模板里的指令以注释形式补进现有 ini，方便搜索默认项：
 * 已出现过的键（含注释行）跳过，现有生效行一行不改，补全前先备份。
 */
export function completePhpIni(version: string): PhpIniCompleteResult {
  const file = phpIniPath(version)
  const template = phpIniTemplatePath(version)
  if (!template) {
    throw new Error('该版本目录下没有 php.ini-development / php.ini-production，无法补全默认配置')
  }
  if (!existsSync(file)) return { path: writePhpIni(version), backup: '', added: 0 }

  const current = readFileSync(file, 'utf8')
  const present = new Set<string>()
  for (const line of current.split(/\r?\n/)) {
    const parsed = iniDirectiveKey(line)
    if (parsed) present.add(parsed.key)
  }

  const missing: string[] = []
  const seen = new Set<string>()
  for (const line of readFileSync(template, 'utf8').split(/\r?\n/)) {
    const parsed = iniDirectiveKey(line)
    if (!parsed || seen.has(parsed.key)) continue
    seen.add(parsed.key)
    if (parsed.key === 'extension' || parsed.key === 'zend_extension') continue
    if (present.has(parsed.key)) continue
    missing.push(`;${line.trim().replace(/^;+\s*/, '')}`)
  }
  if (!missing.length) return { path: file, backup: '', added: 0 }

  const eol = current.includes('\r\n') ? '\r\n' : '\n'
  const backup = `${file}.bak-${timestamp()}`
  writeFileSync(backup, current, 'utf8')
  const block = [
    '',
    '; ===== DevDock 补全的默认配置（均为注释，需要时去掉行首分号）=====',
    `; 来源：该版本的 ${basename(template)}`,
    ...missing,
    ''
  ].join(eol)
  writeFileSync(file, current.replace(/\r?\n$/, '') + eol + block, 'utf8')
  return { path: file, backup, added: missing.length }
}

/** 由 DevDock 管理、写进 my.ini 的生效项（启动 / 保存时同步，其余行保留） */
export function mysqlManagedValues(version: string): MysqlIniEntry[] {
  const { ports, mysqlPorts } = getSettings()
  const config = getMysqlConfig(version)
  const port = mysqlPorts[version] ?? ports.mysql
  const dir = versionDir('mysql', version)
  return [
    { section: 'mysqld', key: 'port', value: String(port) },
    { section: 'mysqld', key: 'basedir', value: `"${slash(dir)}"` },
    { section: 'mysqld', key: 'datadir', value: `"${slash(mysqlDataDir(version))}"` },
    { section: 'mysqld', key: 'character-set-server', value: config.characterSet },
    { section: 'mysqld', key: 'collation-server', value: config.collation },
    { section: 'mysqld', key: 'default-storage-engine', value: 'INNODB' },
    { section: 'mysqld', key: 'sql_mode', value: config.sqlMode },
    { section: 'mysqld', key: 'max_connections', value: String(config.maxConnections) },
    { section: 'mysqld', key: 'max_allowed_packet', value: config.maxAllowedPacket },
    { section: 'mysqld', key: 'innodb_buffer_pool_size', value: config.innodbBufferPoolSize },
    { section: 'mysqld', key: 'slow_query_log', value: config.slowQueryLog ? '1' : '0' },
    {
      section: 'mysqld',
      key: 'slow_query_log_file',
      value: `"${slash(join(logsDir, `mysql-slow-${version}.log`))}"`
    },
    { section: 'mysqld', key: 'long_query_time', value: String(config.longQueryTime) },
    { section: 'mysqld', key: 'log-error', value: `"${slash(join(logsDir, `mysql-error-${version}.log`))}"` },
    { section: 'client', key: 'port', value: String(port) },
    { section: 'client', key: 'default-character-set', value: config.characterSet }
  ]
}

/** 生成完整的 my.ini：以带注释的模板为底，写入受管生效值 */
export function writeMyIni(version: string): string {
  const file = myIniPath(version)
  writeFileSync(file, patchMysqlIni(MYSQL_INI_TEMPLATE, mysqlManagedValues(version)), 'utf8')
  return file
}

/** 启动 / 保存前同步受管项：文件不存在时按模板生成，存在时只回写受管项 */
export function ensureMysqlIni(version: string): string {
  const file = myIniPath(version)
  if (!existsSync(file)) return writeMyIni(version)
  writeFileSync(file, patchMysqlIni(readFileSync(file, 'utf8'), mysqlManagedValues(version)), 'utf8')
  return file
}

/** 读取 my.ini 中界面管理的真实值；文件不存在时返回 null */
export function readManagedMysqlIni(version: string): Partial<MysqlConfig> | null {
  const file = myIniPath(version)
  if (!existsSync(file)) return null
  try {
    return parseManagedMysqlIni(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 把模板里 my.ini 缺少的项以注释补齐到对应段，写盘前先备份 */
export function completeMysqlIni(version: string): MysqlIniCompleteResult {
  const file = myIniPath(version)
  if (!existsSync(file)) return { path: writeMyIni(version), backup: '', added: 0 }
  const current = readFileSync(file, 'utf8')
  const result = completeMysqlIniText(current)
  if (!result.added) return { path: file, backup: '', added: 0 }
  const backup = `${file}.bak-${timestamp()}`
  writeFileSync(backup, current, 'utf8')
  writeFileSync(file, result.text, 'utf8')
  return { path: file, backup, added: result.added }
}

export function writeConfig(kind: ServiceKind, version: string): string | null {
  if (kind === 'php') return ensurePhpIni(version)
  if (kind === 'nginx') return writeNginxConf()
  if (kind === 'redis') return writeRedisConf(version)
  if (kind === 'mongodb') return writeMongoConf(version)
  if (kind === 'postgresql') return null
  return ensureMysqlIni(version)
}

/** 启动时只在 php.ini 不存在时生成，避免覆盖用户在「打开 php.ini」里手改的内容 */
export function ensurePhpIni(version: string): string {
  const file = phpIniPath(version)
  return existsSync(file) ? file : writePhpIni(version)
}

/** 读取 ini 中界面管理的真实值；文件不存在时返回 null，调用方回落到设置 */
export function readManagedPhpIni(version: string): Partial<PhpConfig> | null {
  const file = phpIniPath(version)
  if (!existsSync(file)) return null
  try {
    return parseManagedPhpIni(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 只回写界面管理的键与扩展行；文件不存在时返回 false，由调用方生成完整模板 */
export function patchPhpIni(version: string, config: PhpConfig): boolean {
  const file = phpIniPath(version)
  if (!existsSync(file)) return false
  const text = readFileSync(file, 'utf8')
  writeFileSync(file, patchManagedPhpIni(text, config, phpExtensionLines(version, config)), 'utf8')
  return true
}

/** 用 php-cgi -c <ini> -v 检查 ini；语法错误会出现在输出里（退出码仍可能是 0） */
export function testPhpIni(version: string, iniPath: string): { ok: boolean; output: string } {
  if (!isInstalled('php', version)) return { ok: true, output: '' }
  const dir = versionDir('php', version)
  const result = spawnSync(getBinary('php', version), ['-c', iniPath, '-v'], {
    cwd: dir,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 20000
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  return { ok: !/syntax error/i.test(output), output }
}

/** 用 mysqld --validate-config 检查 my.ini；5.7 不认识该参数时跳过校验 */
export function testMysqlIni(version: string, iniPath: string): { ok: boolean; output: string } {
  if (!isInstalled('mysql', version)) return { ok: true, output: '' }
  const dir = versionDir('mysql', version)
  const result = spawnSync(getBinary('mysql', version), [`--defaults-file=${iniPath}`, '--validate-config'], {
    cwd: dir,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  // 无法启动 mysqld（如文件损坏 / 无权限）时不做配置校验，交给启动阶段报错
  if (result.error || result.status === null) return { ok: true, output }
  if (/unknown (?:option|variable).*validate-config/i.test(output)) return { ok: true, output }
  return { ok: result.status === 0, output }
}