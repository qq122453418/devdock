import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dialog, shell } from 'electron'
import { configDir, wwwDir } from '../paths'
import { getSettings, getSiteTasks, setSiteTasks, setSites } from '../store'
import { manager } from './process-manager'
import { listInstalled } from './runtime-manager'
import { sslCertPath, sslKeyPath, writeNginxConf, nginxPort } from './config-generator'
import { issueWithMkcert } from './mkcert'
import { ensurePhpPorts } from './php-ports'
import { ensureMysqlPorts } from './mysql-ports'
import {
  startSync,
  stopSync,
  syncStates,
  restartSync,
  syncPortConflict
} from './sync-manager'
import { defaultSyncConfig, normalizeSyncConfig } from '../../shared/sync'
import { normalizeIndexFiles, normalizeExtraConfig, normalizeProjectDir, parsePublicDir, siteDocumentRoot } from '../../shared/site'
import { listInstalledNode } from './node-runtime'
import { normalizeNotes } from '../../shared/notes'
import { restartSiteQueues, stopSiteTasks } from './task-manager'
import type { CertReissueResult, HostsStatus, SiteConfig, SiteInput, SitesState } from '../../shared/types'

const HOSTS_FILE = 'C:\\Windows\\System32\\drivers\\etc\\hosts'
const HOSTS_BEGIN = '# >>> DevDock managed >>>'
const HOSTS_END = '# <<< DevDock managed <<<'

const OPENSSL_CANDIDATES = [
  'openssl',
  'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
  'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  'C:\\Program Files (x86)\\Git\\usr\\bin\\openssl.exe'
]

let cachedOpenssl: string | null | undefined

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function normalizeDomains(values: string[]): string[] {
  const seen = new Set<string>()
  const domains: string[] = []
  for (const raw of values) {
    const domain = raw.trim().toLowerCase()
    if (!domain) continue
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.includes('..')) {
      throw new Error(`域名不合法：${raw}`)
    }
    if (!seen.has(domain)) {
      seen.add(domain)
      domains.push(domain)
    }
  }
  if (!domains.length) throw new Error('至少填写一个域名')
  return domains
}

function ensureRoot(dir: string, siteName: string, phpVersion: string): void {
  mkdirSync(dir, { recursive: true })
  if (!phpVersion) {
    const html = join(dir, 'index.html')
    if (!existsSync(html)) {
      writeFileSync(
        html,
        `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>${escapeHtml(siteName)}</title></head>
<body>
<h1>${escapeHtml(siteName)}</h1>
<p>静态站点根目录：${escapeHtml(dir)}</p>
</body>
</html>
`,
        'utf8'
      )
    }
    return
  }
  const index = join(dir, 'index.php')
  if (!existsSync(index)) {
    writeFileSync(
      index,
      `<?php
echo '<h1>${escapeHtml(siteName)}</h1>';
echo '<p>PHP ' . PHP_VERSION . '</p>';
echo '<p>Site root: ' . __DIR__ . '</p>';
`,
      'utf8'
    )
  }
}

function findOpenssl(): string | null {
  if (cachedOpenssl !== undefined) return cachedOpenssl
  for (const candidate of OPENSSL_CANDIDATES) {
    try {
      const result = spawnSync(candidate, ['version'], { windowsHide: true, encoding: 'utf8' })
      if (result.status === 0) {
        cachedOpenssl = candidate
        return candidate
      }
    } catch {
      // 继续尝试下一个候选
    }
  }
  cachedOpenssl = null
  return null
}

function ensureCertificate(site: SiteConfig): void {
  const cert = sslCertPath(site.id)
  const key = sslKeyPath(site.id)
  if (existsSync(cert) && existsSync(key)) return

  mkdirSync(join(configDir, 'ssl'), { recursive: true })
  // 优先用 DevDock 管理的 mkcert 根证书签发；未准备或失败时回退 openssl 自签
  try {
    if (issueWithMkcert(site.domains, cert, key)) return
  } catch {
    // 回退到 openssl，失败原因由下方 openssl 的错误体现
  }

  const openssl = findOpenssl()
  if (!openssl) {
    throw new Error('未找到 openssl，无法生成自签证书；请安装 Git for Windows，或在设置中安装并信任 mkcert 根证书')
  }
  const domain = site.domains[0]
  const days = String(getSettings().config.runtime.certDays)
  const result = spawnSync(
    openssl,
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-keyout',
      key,
      '-out',
      cert,
      '-days',
      days,
      '-subj',
      `/CN=${domain}`,
      '-addext',
      `subjectAltName=DNS:${domain}`
    ],
    { windowsHide: true, encoding: 'utf8' }
  )
  if (result.status !== 0 || !existsSync(cert) || !existsSync(key)) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`生成自签证书失败：${detail || `openssl 退出码 ${result.status}`}`)
  }
}

/** 删除并重新签发所有启用 HTTPS 的站点证书；mkcert 根证书被信任后调用 */
export async function reissueSiteCertificates(): Promise<CertReissueResult[]> {
  const results: CertReissueResult[] = []
  for (const site of getSettings().sites) {
    if (!site.ssl) continue
    try {
      rmSync(sslCertPath(site.id), { force: true })
      rmSync(sslKeyPath(site.id), { force: true })
      ensureCertificate(site)
      results.push({ siteId: site.id, name: site.name, ok: true })
    } catch (error) {
      results.push({
        siteId: site.id,
        name: site.name,
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }
  if (results.some((item) => item.ok)) await applyNginx()
  return results
}

function readHosts(): string {
  try {
    return readFileSync(HOSTS_FILE, 'utf8')
  } catch {
    return ''
  }
}

function hostsManagedDomains(content: string): string[] {
  const domains: string[] = []
  let inside = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === HOSTS_BEGIN) {
      inside = true
      continue
    }
    if (trimmed === HOSTS_END) {
      inside = false
      continue
    }
    if (inside) {
      const parts = trimmed.split(/\s+/)
      if (parts.length >= 2) domains.push(...parts.slice(1))
    }
  }
  return domains
}

function stripManagedSection(content: string): string {
  const kept: string[] = []
  let inside = false
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === HOSTS_BEGIN) {
      inside = true
      continue
    }
    if (trimmed === HOSTS_END) {
      inside = false
      continue
    }
    if (!inside) kept.push(line)
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')
}

function listHostsBackups(): string[] {
  try {
    return readdirSync(configDir)
      .filter((name) => name.startsWith('hosts.bak-'))
      .sort()
      .reverse()
      .map((name) => join(configDir, name))
  } catch {
    return []
  }
}

export function hostsStatus(): HostsStatus {
  const content = readHosts()
  // hosts 实际写入受系统 ACL 限制（本机非管理员即使能打开句柄也会 EBADF/EPERM），
  // 用管理员会话判断作为展示依据；真正写入失败时仍会给出明确提示与手动内容。
  let writable = false
  try {
    const probe = spawnSync('net', ['session'], { windowsHide: true, stdio: 'ignore' })
    writable = probe.status === 0
  } catch {
    writable = false
  }
  const backups = listHostsBackups()
  return {
    path: HOSTS_FILE,
    writable,
    managed: hostsManagedDomains(content),
    backup: backups[0]
  }
}

export function sitesState(): SitesState {
  const { sites, config } = getSettings()
  return {
    sites: sites.map((site) => ({ ...site, domains: [...site.domains] })),
    nginxPort: nginxPort(),
    sslPort: config.service.sslPort,
    hosts: hostsStatus(),
    syncs: syncStates()
  }
}

async function applyNginx(): Promise<void> {
  await ensurePhpPorts()
  await ensureMysqlPorts()
  writeNginxConf()
  if (manager.isRunning('nginx')) await manager.restart('nginx')
}

export async function saveSite(input: SiteInput): Promise<SitesState> {
  const settings = getSettings()
  const domains = normalizeDomains(input.domains)
  const projectDir = normalizeProjectDir(input.projectDir ?? '') || normalizeProjectDir(join(wwwDir, domains[0]))
  if (!/^[A-Za-z]:[\\/]/.test(projectDir)) throw new Error('项目目录必须是绝对路径')
  if (projectDir.includes('"')) throw new Error('项目目录不能包含双引号')
  const publicDir = parsePublicDir(input.publicDir ?? '')
  const documentRoot = siteDocumentRoot(projectDir, publicDir)
  if (documentRoot.includes('"')) throw new Error('网站目录不能包含双引号')

  const port = input.port === undefined ? settings.config.service.nginxPort : Number(input.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('站点端口需为 1-65535 之间的整数')
  }
  if (port === settings.config.service.sslPort) {
    throw new Error(`站点端口不能与 HTTPS 端口（${port}）相同`)
  }
  // 站点可单独指定 HTTPS 端口；不填就跟随全局 sslPort
  const sslPort =
    input.sslPort === undefined || input.sslPort === null ? undefined : Number(input.sslPort)
  if (sslPort !== undefined) {
    if (!Number.isInteger(sslPort) || sslPort < 1 || sslPort > 65535) {
      throw new Error('站点 HTTPS 端口需为 1-65535 之间的整数，留空则跟随全局 HTTPS 端口')
    }
    if (sslPort === port) {
      throw new Error(`站点 HTTPS 端口不能与本站点 HTTP 端口（${port}）相同`)
    }
    if (sslPort === settings.config.service.nginxPort) {
      throw new Error(`站点 HTTPS 端口不能与 Nginx HTTP 端口（${sslPort}）相同`)
    }
  }
  if (
    port === settings.ports.php ||
    port === settings.ports.mysql ||
    Object.values(settings.phpPorts).includes(port) ||
    Object.values(settings.mysqlPorts).includes(port)
  ) {
    throw new Error(`站点端口 ${port} 已被 PHP / MySQL 使用，请换一个`)
  }

  const name = input.name.trim() || domains[0]
  const phpVersion = input.phpVersion.trim()
  if (phpVersion && !listInstalled('php').includes(phpVersion)) {
    throw new Error(`PHP ${phpVersion} 尚未安装`)
  }
  const nodeVersion = (input.nodeVersion ?? '').trim()
  if (nodeVersion && !listInstalledNode().includes(nodeVersion)) {
    throw new Error(`Node ${nodeVersion} 尚未安装`)
  }

  const indexFiles = normalizeIndexFiles(input.indexFiles, Boolean(phpVersion))
  const extraConfig = normalizeExtraConfig(input.extraConfig)
  if (extraConfig.length > 8000) throw new Error('站点 Nginx 配置过长（最多 8000 字符）')
  const opens = (extraConfig.match(/{/g) ?? []).length
  const closes = (extraConfig.match(/}/g) ?? []).length
  if (opens !== closes) throw new Error('站点 Nginx 配置的花括号不匹配')

  const notes = normalizeNotes(input.notes ?? '')
  if (notes.length > 20000) throw new Error('项目信息过长（最多 20000 字符）')

  const id = input.id ?? randomUUID()
  const previous = settings.sites.find((item) => item.id === id)
  // 带 id 但站点不存在时直接报错，避免 AI / 脚本误以为更新成功却什么都没写
  if (input.id && !previous) throw new Error(`站点不存在：${input.id}`)
  const site: SiteConfig = {
    id,
    name,
    domains,
    projectDir,
    publicDir,
    port,
    phpVersion,
    nodeVersion,
    indexFiles,
    extraConfig,
    notes,
    ssl: input.ssl,
    sslPort,
    syncConfig: previous?.syncConfig ?? defaultSyncConfig()
  }

  for (const other of settings.sites) {
    if (other.id === id) continue
    const conflict = other.domains.find((domain) => domains.includes(domain))
    if (conflict) throw new Error(`域名 ${conflict} 已被站点「${other.name}」使用`)
  }

  ensureRoot(documentRoot, name, phpVersion)
  if (site.ssl) ensureCertificate(site)

  const sites = input.id
    ? settings.sites.map((item) => (item.id === input.id ? site : item))
    : [...settings.sites, site]
  const previousSites = settings.sites
  setSites(sites)
  try {
    await applyNginx()
  } catch (error) {
    // 新配置未通过 nginx -t 时回滚站点列表，避免界面与磁盘配置不一致
    setSites(previousSites)
    throw error
  }
  if (manager.isRunning('php')) await manager.syncPhp()
  await restartSync(site.id)
  if (
    previous &&
    (previous.projectDir !== site.projectDir ||
      previous.publicDir !== site.publicDir ||
      previous.phpVersion !== site.phpVersion ||
      previous.nodeVersion !== site.nodeVersion)
  ) {
    await restartSiteQueues(site.id)
  }
  return sitesState()
}

export async function removeSite(id: string): Promise<SitesState> {
  stopSync(id)
  const settings = getSettings()
  const previous = settings.sites
  const previousTasks = getSiteTasks()
  await stopSiteTasks(id)
  setSites(settings.sites.filter((site) => site.id !== id))
  try {
    await applyNginx()
  } catch (error) {
    setSites(previous)
    setSiteTasks(previousTasks)
    throw error
  }
  return sitesState()
}

/** 开启 / 关闭站点的开发同步（BrowserSync 代理站点，监听根目录并自动刷新） */
export async function setSiteSync(id: string, enabled: boolean): Promise<SitesState> {
  const site = getSettings().sites.find((item) => item.id === id)
  if (!site) throw new Error('站点不存在')
  if (enabled) await startSync(id)
  else stopSync(id)
  return sitesState()
}

/** 重新生成并校验 Nginx 配置；运行中则重启（供全局设置保存后调用） */
export async function refreshNginx(): Promise<void> {
  await applyNginx()
}

/** 保存站点的开发同步参数；运行中的同步会按新参数重启 */
export async function saveSiteSyncConfig(id: string, raw: unknown): Promise<SitesState> {
  const settings = getSettings()
  const site = settings.sites.find((item) => item.id === id)
  if (!site) throw new Error('站点不存在')
  const syncConfig = normalizeSyncConfig(raw)
  // 手动端口必须唯一：先拦住与其他站点同步配置 / 已占用端口的冲突，再写设置
  const conflict = syncPortConflict(id, syncConfig.port)
  if (conflict) throw new Error(conflict)
  setSites(settings.sites.map((item) => (item.id === id ? { ...item, syncConfig } : item)))
  await restartSync(id)
  return sitesState()
}

export async function pickSiteRoot(): Promise<string> {
  const picked = await dialog.showOpenDialog({
    title: '选择项目目录',
    defaultPath: wwwDir,
    properties: ['openDirectory', 'createDirectory']
  })
  if (picked.canceled || !picked.filePaths.length) return ''
  return picked.filePaths[0]
}

export async function applyHosts(): Promise<SitesState> {
  const domains = Array.from(new Set(getSettings().sites.flatMap((site) => site.domains)))
  const current = readHosts()
  const managed = hostsManagedDomains(current)
  const unchanged =
    managed.length === domains.length && managed.every((domain) => domains.includes(domain))
  if (unchanged) return sitesState()

  if (existsSync(HOSTS_FILE)) {
    copyFileSync(HOSTS_FILE, join(configDir, `hosts.bak-${Date.now()}`))
  }

  const section = domains.length
    ? `${HOSTS_BEGIN}\n${domains.map((domain) => `127.0.0.1 ${domain}`).join('\n')}\n${HOSTS_END}`
    : ''
  try {
    if (current.includes(HOSTS_BEGIN)) {
      // 已有托管段：需要整文件重写（权限不足时会失败并提示）
      const base = stripManagedSection(current)
      const next = [base, section].filter(Boolean).join('\n\n') + '\n'
      writeFileSync(HOSTS_FILE, next, 'utf8')
    } else if (section) {
      // 首次添加：追加即可，避免整文件截断带来的权限问题
      const prefix = !current ? '' : current.endsWith('\n') ? '\n' : '\n\n'
      appendFileSync(HOSTS_FILE, `${prefix}${section}\n`, 'utf8')
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(
      `写入 hosts 失败（${reason}）。请以管理员身份运行 DevDock 后重试，或手动把以下内容加入 ${HOSTS_FILE}：\r\n${hostsPreview()}`
    )
  }
  return sitesState()
}

export async function restoreHosts(): Promise<SitesState> {
  const backups = listHostsBackups()
  if (!backups.length) throw new Error('没有可用的 hosts 备份')
  try {
    copyFileSync(backups[0], HOSTS_FILE)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`恢复 hosts 失败（${reason}）。请以管理员身份运行 DevDock 后重试`)
  }
  return sitesState()
}

export function hostsPreview(): string {
  const domains = Array.from(new Set(getSettings().sites.flatMap((site) => site.domains)))
  return domains.map((domain) => `127.0.0.1 ${domain}`).join('\r\n')
}

export async function openSite(id: string): Promise<void> {
  const site = getSettings().sites.find((item) => item.id === id)
  if (!site) throw new Error('站点不存在')
  const { config } = getSettings()
  const useSsl = site.ssl && existsSync(sslCertPath(site.id))
  const sslPort = site.sslPort ?? config.service.sslPort
  const httpPort = site.port
  const url = useSsl
    ? `https://${site.domains[0]}${sslPort === 443 ? '' : `:${sslPort}`}/`
    : `http://${site.domains[0]}${httpPort === 80 ? '' : `:${httpPort}`}/`
  await shell.openExternal(url)
}

/** 在资源管理器中打开站点项目目录；目录被手动删除时重新创建 */
export async function openSiteRoot(id: string): Promise<void> {
  const site = getSettings().sites.find((item) => item.id === id)
  if (!site) throw new Error('站点不存在')
  mkdirSync(site.projectDir, { recursive: true })
  const error = await shell.openPath(site.projectDir)
  if (error) throw new Error(`打开站点目录失败：${error}`)
}
