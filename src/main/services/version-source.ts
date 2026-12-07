import { compareVersions, setRemoteCatalog } from './runtime-manager'
import type { CatalogItem, ServiceKind } from '../../shared/types'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

/** 单个源的请求超时 */
const REQUEST_TIMEOUT_MS = 20_000
/** 每个服务最多展示的在线版本数；其余引导用户去官方下载页 */
const MAX_ITEMS = 3

const SOURCES: Record<ServiceKind, string> = {
  nginx: 'https://nginx.org/en/download.html',
  php: 'https://windows.php.net/downloads/releases/releases.json',
  mysql: 'https://dev.mysql.com/downloads/mysql/',
  redis: 'https://api.github.com/repos/redis-windows/redis-windows/releases?per_page=30',
  mongodb: 'https://downloads.mongodb.org/current.json',
  postgresql: 'https://www.enterprisedb.com/download-postgresql-binaries'
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** 把 Node fetch 的英文网络错误转换成界面可直接展示的中文说明 */
function describeNetworkError(error: unknown, url: string): Error {
  const host = hostOf(url)
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { cause?: { code?: unknown } })?.cause?.code
  const causeCode = typeof code === 'string' ? code : ''
  if (message.includes('请求超时')) return new Error(`请求 ${host} 超时（${REQUEST_TIMEOUT_MS / 1000}s），请检查网络或代理`)
  if (causeCode === 'UND_ERR_CONNECT_TIMEOUT') return new Error(`连接 ${host} 超时，请检查网络或代理`)
  if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') return new Error(`无法解析 ${host} 的域名，请检查网络`)
  if (causeCode === 'ECONNREFUSED' || causeCode === 'ECONNRESET' || causeCode === 'UND_ERR_SOCKET') {
    return new Error(`连接 ${host} 失败（${causeCode}），请检查网络或代理`)
  }
  return new Error(`无法访问 ${host}：${causeCode || message}`)
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`请求超时（${REQUEST_TIMEOUT_MS / 1000}s）`)),
    REQUEST_TIMEOUT_MS
  )
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}（${hostOf(url)}）`)
    return await response.text()
  } catch (error) {
    if (error instanceof Error && /^HTTP \d{3}（/.test(error.message)) throw error
    throw describeNetworkError(error, url)
  } finally {
    clearTimeout(timer)
  }
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values))
}

function parseSizeMB(text: unknown): number {
  if (typeof text !== 'string') return 0
  const value = Number.parseFloat(text)
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** nginx.org 下载页按「主线 → 稳定 → 历史」排列；优先取偶数次版本号的稳定版 */
async function fetchNginx(): Promise<CatalogItem[]> {
  const html = await fetchText(SOURCES.nginx)
  const versions = unique(
    Array.from(html.matchAll(/\/download\/nginx-(\d+\.\d+\.\d+)\.zip/g), (match) => match[1])
  )
  const isStable = (version: string): boolean => Number(version.split('.')[1]) % 2 === 0
  const ordered = [...versions.filter(isStable), ...versions.filter((version) => !isStable(version))]
  const result = ordered.slice(0, MAX_ITEMS).map((version) => ({ version, sizeMB: 0 }))
  if (!result.length) throw new Error('未能从 nginx.org 解析出版本号')
  return result
}

interface PhpRelease {
  version?: string
  [key: string]: unknown
}

/** PHP 官方 releases.json：每个分支取最新版，优先 NTS x64 */
async function fetchPhp(): Promise<CatalogItem[]> {
  const raw = await fetchText(SOURCES.php)
  const data = JSON.parse(raw) as Record<string, PhpRelease>
  const buildKeys = ['nts-vs18-x64', 'nts-vs17-x64', 'nts-vs16-x64', 'nts-vc15-x64', 'nts-vc14-x64']
  const items: CatalogItem[] = []
  for (const branch of Object.values(data)) {
    const version = typeof branch.version === 'string' ? branch.version : ''
    if (!version) continue
    for (const key of buildKeys) {
      const build = branch[key] as { zip?: { size?: unknown } } | undefined
      if (!build?.zip) continue
      items.push({ version, sizeMB: parseSizeMB(build.zip.size) })
      break
    }
  }
  items.sort((a, b) => compareVersions(b.version, a.version))
  const result = items.slice(0, MAX_ITEMS)
  if (!result.length) throw new Error('未能从 windows.php.net 解析出版本号')
  return result
}

/**
 * dev.mysql.com 下载页的版本下拉框只列各分支最新版。
 * 9.x 起出现 4 段版本号（如 `9.7.4.1 LTS`、创新版 `26.10.0.1`），只保留带 LTS 标记的分支。
 */
async function fetchMysql(): Promise<CatalogItem[]> {
  const html = await fetchText(SOURCES.mysql)
  const start = html.indexOf('<select name="version"')
  const end = start >= 0 ? html.indexOf('</select>', start) : -1
  const block = start >= 0 && end > start ? html.slice(start, end) : ''
  const entries = Array.from(
    block.matchAll(/<option[^>]*>\s*(\d+(?:\.\d+){2,3})\s*(LTS)?\s*<\/option>/g),
    (match) => ({ version: match[1], lts: Boolean(match[2]) })
  )
  // 页面改动后如果没有 LTS 标记则退回全部版本，避免列表为空
  const lts = entries.filter((entry) => entry.lts)
  const pool = lts.length ? lts : entries
  pool.sort((a, b) => compareVersions(b.version, a.version))
  const result = pool.slice(0, MAX_ITEMS).map(({ version }) => ({ version, sizeMB: 0 }))
  if (!result.length) throw new Error('未能从 dev.mysql.com 解析出版本号')
  return result
}

/**
 * Redis 官方不提供 Windows 版，这里取第三方构建仓库的 GitHub Releases。
 * 只认 `Redis-<version>-Windows-x64-msys2.zip`（普通版，带 Service 的包装层用不到）。
 */
async function fetchRedis(): Promise<CatalogItem[]> {
  const raw = await fetchText(SOURCES.redis)
  const releases = JSON.parse(raw) as Array<{
    tag_name?: string
    prerelease?: boolean
    draft?: boolean
    assets?: Array<{ name?: string; size?: unknown }>
  }>
  if (!Array.isArray(releases)) throw new Error('GitHub Releases 返回格式不符')
  const items: CatalogItem[] = []
  for (const release of releases) {
    if (release.prerelease || release.draft) continue
    const version = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
    if (!/^\d+\.\d+\.\d+$/.test(version)) continue
    const asset = (release.assets ?? []).find(
      (item) =>
        typeof item.name === 'string' &&
        /-Windows-x64-msys2\.zip$/i.test(item.name) &&
        !/with-Service/i.test(item.name)
    )
    if (!asset) continue
    const bytes = Number(asset.size)
    items.push({
      version,
      sizeMB: Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1024 / 1024) : 0
    })
  }
  items.sort((a, b) => compareVersions(b.version, a.version))
  const result = items.slice(0, MAX_ITEMS)
  if (!result.length) throw new Error('未能从 GitHub Releases 解析出 Redis 版本号')
  return result
}

/**
 * MongoDB 官方 current.json：取生产版本，并确认存在 Windows x64 社区版 zip；
 * 该清单不含包大小，sizeMB 统一为 0。
 */
async function fetchMongodb(): Promise<CatalogItem[]> {
  const raw = await fetchText(SOURCES.mongodb)
  const data = JSON.parse(raw) as { versions?: Array<Record<string, unknown>> }
  const items: CatalogItem[] = []
  for (const release of data.versions ?? []) {
    const version = typeof release.version === 'string' ? release.version.trim() : ''
    if (release.production_release !== true || !/^\d+\.\d+\.\d+$/.test(version)) continue
    const downloads = Array.isArray(release.downloads) ? (release.downloads as Array<Record<string, unknown>>) : []
    const win = downloads.find(
      (item) =>
        item.target === 'windows' &&
        item.arch === 'x86_64' &&
        item.edition === 'base' &&
        typeof (item.archive as { url?: unknown } | undefined)?.url === 'string'
    )
    if (!win) continue
    items.push({ version, sizeMB: 0 })
  }
  items.sort((a, b) => compareVersions(b.version, a.version))
  const result = items.slice(0, MAX_ITEMS)
  if (!result.length) throw new Error('未能从 downloads.mongodb.org 解析出版本号')
  return result
}

/**
 * 抓取官方源的最新几个版本，写入内存中的在线目录（不落盘）。
 * 失败时抛错，调用方保留原有目录（启动时为空）。
 */
/**
 * EDB 下载页按「大版本 → 小版本」列出 Windows x64 二进制包，
 * 链接形如 postgresql-17.12-3-windows-x64-binaries.zip；取最新的几个大版本。
 */
async function fetchPostgresql(): Promise<CatalogItem[]> {
  const html = await fetchText(SOURCES.postgresql)
  const versions = unique(
    Array.from(
      html.matchAll(/postgresql-(\d+\.\d+)-\d+-windows-x64-binaries\.zip(?:\.sha256)?/g),
      (match) => match[1]
    )
  )
    .map((version) => `${version}.0`)
    .sort((a, b) => compareVersions(b, a))
  const result = versions.slice(0, MAX_ITEMS).map((version) => ({ version, sizeMB: 0 }))
  if (!result.length) throw new Error('未能从 enterprisedb.com 解析出版本号')
  return result
}

export async function refreshCatalog(kind: ServiceKind): Promise<void> {
  if (kind === 'postgresql') {
    const items = await fetchPostgresql()
    setRemoteCatalog(kind, items)
    return
  }
  const items =
    kind === 'nginx'
      ? await fetchNginx()
      : kind === 'php'
        ? await fetchPhp()
        : kind === 'redis'
          ? await fetchRedis()
          : kind === 'mongodb'
            ? await fetchMongodb()
            : await fetchMysql()
  setRemoteCatalog(kind, items)
}
