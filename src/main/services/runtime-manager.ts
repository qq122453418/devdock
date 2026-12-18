import { existsSync, readdirSync, statSync, mkdirSync, rmSync, renameSync, statfsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, extname } from 'node:path'
import AdmZip from 'adm-zip'
import { runtimeDir, tmpDir, initDirs } from '../paths'
import { githubUrls } from './github-mirror'
import { getCatalogCache, getSettings, setActive, setCatalogCache } from '../store'
import type { CatalogItem, ServiceKind } from '../../shared/types'

const DOWNLOAD_URLS: Record<ServiceKind, Record<string, string>> = {
  nginx: {
    '1.26.2': 'https://nginx.org/download/nginx-1.26.2.zip',
    '1.24.0': 'https://nginx.org/download/nginx-1.24.0.zip'
  },
  php: {
    '8.4.28': 'https://windows.php.net/downloads/releases/php-8.4.28-nts-Win32-vs17-x64.zip',
    '8.3.37': 'https://windows.php.net/downloads/releases/php-8.3.37-nts-Win32-vs16-x64.zip'
  },
  mysql: {
    '8.0.40': 'https://dev.mysql.com/get/Downloads/MySQL-8.0/mysql-8.0.40-winx64.zip'
  },
  redis: {},
  mongodb: {},
  postgresql: {}
}

const RELATIVE_BIN: Record<ServiceKind, string> = {
  php: 'php-cgi.exe',
  mysql: join('bin', 'mysqld.exe'),
  nginx: 'nginx.exe',
  redis: 'redis-server.exe',
  mongodb: join('bin', 'mongod.exe'),
  postgresql: join('bin', 'postgres.exe')
}

/**
 * 备用镜像。官方源是唯一提供 MySQL 8.0.40 的地址（国内镜像只保留到 8.0.29），
 * 暂不填数据；有可用镜像时按 version 追加，下载器会在无进展时自动切换。
 */
const MIRRORS: Partial<Record<ServiceKind, Record<string, string[]>>> = {}

/** 在线获取到的目录：写入 settings 缓存，重启后仍可展示 */
export function setRemoteCatalog(kind: ServiceKind, items: CatalogItem[]): void {
  setCatalogCache(kind, items)
}

/** PHP Windows 包的编译器标签随大版本变化：7.x 用 vc15（7.0 及更早 vc14），8.0–8.3 用 vs16，8.4–8.5 用 vs17，8.6 起用 vs18 */
export function phpBuildTag(version: string): string {
  const [major, minor] = version.split('.').map((part) => Number(part) || 0)
  if (major > 8 || (major === 8 && minor >= 6)) return 'vs18'
  if (major === 8 && minor >= 4) return 'vs17'
  if (major === 8) return 'vs16'
  if (major === 7) return minor >= 1 ? 'vc15' : 'vc14'
  return 'vc14'
}

/** 在线目录里的版本不在内置地址表时，按官方命名规律推导候选地址 */
function derivedUrls(kind: ServiceKind, version: string): string[] {
  // MySQL 9.x 起有 4 段版本号（如 9.7.4.1），Nginx / PHP 仍是 3 段
  const pattern = kind === 'mysql' ? /^\d+\.\d+\.\d+(?:\.\d+)?$/ : /^\d+\.\d+\.\d+$/
  if (!pattern.test(version)) throw new Error(`版本号不合法：${version}`)
  if (kind === 'nginx') {
    return [`https://nginx.org/download/nginx-${version}.zip`]
  }
  if (kind === 'mysql') {
    const series = version.split('.').slice(0, 2).join('.')
    return [`https://cdn.mysql.com/Downloads/MySQL-${series}/mysql-${version}-winx64.zip`]
  }
  if (kind === 'redis') {
    // 第三方 Windows 构建（Redis 官方不提供 Windows 版）；只取 msys2 普通版，带 Service 的包名不同
    return [
      `https://github.com/redis-windows/redis-windows/releases/download/${version}/Redis-${version}-Windows-x64-msys2.zip`
    ]
  }
  if (kind === 'mongodb') {
    // MongoDB 官方 Windows zip；版本号形如 8.2.12
    return [`https://fastdl.mongodb.org/windows/mongodb-windows-x86_64-${version}.zip`]
  }
  if (kind === 'postgresql') {
    // EDB 官方 Windows 二进制 zip；文件名里的构建号随发布变化（-1 / -2 / -3），逐个尝试
    const [major, minor] = version.split('.')
    return [3, 2, 1].map(
      (build) =>
        `https://get.enterprisedb.com/postgresql/postgresql-${major}.${minor}-${build}-windows-x64-binaries.zip`
    )
  }
  const build = phpBuildTag(version)
  const candidates = [build, ...['vs18', 'vs17', 'vs16', 'vc15', 'vc14'].filter((tag) => tag !== build)].slice(0, 3)
  return candidates.map(
    (tag) => `https://downloads.php.net/~windows/releases/php-${version}-nts-Win32-${tag}-x64.zip`
  )
}

/** 下载候选地址，按顺序尝试；已知版本第一个为官方源，其他版本按命名规律推导 */
export function downloadUrls(kind: ServiceKind, version: string): string[] {
  const known = DOWNLOAD_URLS[kind]?.[version]
  const urls = [...(known ? [known] : derivedUrls(kind, version)), ...(MIRRORS[kind]?.[version] ?? [])]
  // GitHub Releases 直连在国内常失败，官方地址之后追加镜像，由下载器在无进展时切换
  const mirrored = urls.filter((url) => url.includes('//github.com/')).flatMap((url) => githubUrls(url).slice(1))
  return [...urls, ...mirrored]
}

export function versionDir(kind: ServiceKind, version: string): string {
  return join(runtimeDir, kind, version)
}

export function getBinary(kind: ServiceKind, version: string): string {
  return join(versionDir(kind, version), RELATIVE_BIN[kind])
}

export function isInstalled(kind: ServiceKind, version: string): boolean {
  return existsSync(getBinary(kind, version))
}

export function listInstalled(kind: ServiceKind): string[] {
  const dir = join(runtimeDir, kind)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => {
      try {
        return statSync(join(dir, name)).isDirectory() && isInstalled(kind, name)
      } catch {
        return false
      }
    })
    .sort(compareVersions)
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** 返回当前生效版本；若配置失效则自动选已安装的最高版本 */
export function resolveActive(kind: ServiceKind): string {
  const configured = getSettings().active[kind]
  if (configured && isInstalled(kind, configured)) return configured
  const installed = listInstalled(kind)
  const fallback = installed.length ? installed[installed.length - 1] : ''
  if (fallback && fallback !== configured) setActive(kind, fallback)
  return fallback
}

export function activate(kind: ServiceKind, version: string): void {
  if (!isInstalled(kind, version)) throw new Error(`${kind} ${version} 尚未安装`)
  setActive(kind, version)
}

function guessVersion(name: string): string {
  const m = name.match(/(\d+\.\d+(?:\.\d+){0,2})/)
  return m ? m[1] : ''
}

/**
 * 解压 zip。优先用系统自带 tar（Windows 10 1803+ 的 bsdtar，流式解压，230MB 的 MySQL 包也不会撑爆内存），
 * 系统没有 tar 时回退 adm-zip（小包可用）。
 */
function extractZip(zipPath: string, dest: string): void {
  const tar = spawnSync('tar', ['-xf', zipPath, '-C', dest], { windowsHide: true })
  if (tar.status === 0) return
  new AdmZip(zipPath).extractAllTo(dest, true)
}

/** 解压前按压缩包 3 倍估算所需空间；拿不到磁盘信息时不拦截 */
function ensureDiskSpace(kind: ServiceKind, zipSize: number): void {
  let free: number
  try {
    const fsStat = statfsSync(runtimeDir)
    free = fsStat.bavail * fsStat.bsize
  } catch {
    return
  }
  const need = zipSize * 3
  if (free < need) {
    throw new Error(
      `磁盘空间不足：安装 ${kind} 需要约 ${Math.ceil(need / 1024 / 1024)}MB，当前可用 ${Math.floor(free / 1024 / 1024)}MB`
    )
  }
}

/** 清理上次异常退出留下的解压工作目录（1 小时前的 kind-<ts> 目录） */
function cleanStaleWorkDirs(): void {
  try {
    const now = Date.now()
    for (const name of readdirSync(tmpDir)) {
      const full = join(tmpDir, name)
      try {
        const info = statSync(full)
        if (info.isDirectory() && now - info.mtimeMs > 3600_000) {
          rmSync(full, { recursive: true, force: true })
        }
      } catch {
        // 单个条目不可访问时跳过
      }
    }
  } catch {
    // tmpDir 不存在时忽略
  }
}

/**
 * 解压并安装 zip 包。压缩包内若只有一层目录则把该目录作为版本目录。
 * 覆盖同一版本时先备份旧目录，失败则回滚，避免装坏后旧版本也没了。
 */
export function installZip(kind: ServiceKind, zipPath: string, version?: string): string {
  initDirs()
  if (extname(zipPath).toLowerCase() !== '.zip') {
    throw new Error('只支持 .zip 安装包（PHP / MySQL / Nginx / Redis / MongoDB 的 Windows 版均为 zip）')
  }
  ensureDiskSpace(kind, statSync(zipPath).size)
  cleanStaleWorkDirs()

  const workDir = join(tmpDir, `${kind}-${Date.now()}`)
  mkdirSync(workDir, { recursive: true })
  try {
    extractZip(zipPath, workDir)

    const entries = readdirSync(workDir)
    const single = entries.length === 1 && statSync(join(workDir, entries[0])).isDirectory()
    const source = single ? join(workDir, entries[0]) : workDir
    const ver = version || guessVersion(basename(zipPath)) || guessVersion(entries[0] ?? '')
    if (!ver) throw new Error('无法从文件名识别版本号，请重命名压缩包，例如 php-8.3.14-nts.zip')
    // PostgreSQL 的 EDB 包文件名是 17.6-1；统一成三段版本号 17.6.0 再落目录
    const normalized = kind === 'postgresql' && /^\d+\.\d+$/.test(ver) ? `${ver}.0` : ver

    const target = versionDir(kind, normalized)
    const backup = `${target}.bak`
    mkdirSync(dirname(target), { recursive: true })
    rmSync(backup, { recursive: true, force: true })
    const hadPrevious = existsSync(target)
    if (hadPrevious) renameSync(target, backup)

    try {
      renameSync(source, target)
      if (!isInstalled(kind, normalized)) {
        throw new Error(`压缩包内没有找到 ${RELATIVE_BIN[kind]}，请确认下载的是官方 Windows 版本`)
      }
      // 已有可用的默认版本时保持不变；只有首次安装或原默认已失效才把新版本设为默认
      const current = getSettings().active[kind]
      if (!current || !isInstalled(kind, current)) setActive(kind, normalized)
      if (hadPrevious) rmSync(backup, { recursive: true, force: true })
      return normalized
    } catch (error) {
      try {
        rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      } catch {
        // 目标目录删不干净时仍尝试恢复备份，避免旧版本一起丢失
      }
      if (hadPrevious && existsSync(backup)) renameSync(backup, target)
      throw error
    }
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch {
      // PostgreSQL 等大包里的 pgAdmin 资源偶尔删不干净；临时目录清理失败不影响安装结果
    }
  }
}

export function catalogOf(kind: ServiceKind): CatalogItem[] {
  const cached = getCatalogCache()[kind]
  return (cached?.items ?? []).map((item) => ({ ...item }))
}

/** 该服务在线目录最近一次抓取时间；没有缓存时返回 undefined */
export function catalogFetchedAt(kind: ServiceKind): number | undefined {
  return getCatalogCache()[kind]?.fetchedAt
}
