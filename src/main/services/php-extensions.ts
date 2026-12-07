import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import AdmZip from 'adm-zip'
import { phpConfigState, savePhpConfig } from './php-config'
import { isInstalled, phpBuildTag, versionDir } from './runtime-manager'
import { phpIniPath, testPhpIni, writePhpIni } from './config-generator'
import type { PhpExtensionEntry, PhpExtensionsState } from '../../shared/types'

/** 首版只收录 PECL Windows 镜像里有稳定构建、PHP 项目常用的扩展 */
const CATALOG: { name: string; title: string; note: string }[] = [
  { name: 'redis', title: 'Redis', note: 'phpredis，连接 DevDock 里的 Redis 服务' },
  { name: 'igbinary', title: 'Igbinary', note: 'redis 的可选序列化扩展，装完更省内存' },
  { name: 'imagick', title: 'ImageMagick', note: '图片处理；dll 依赖会一并放进 PHP 目录' },
  { name: 'xdebug', title: 'Xdebug', note: '调试与断点，使用 zend_extension 加载' }
]

const PECL_BASE = 'https://downloads.php.net/~windows/pecl/releases'
/** 每个扩展最多回溯多少个发布版本去找对应 PHP 小版本的构建 */
const MAX_RELEASE_TRIES = 8

function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split('.').map((item) => Number(item) || 0)
  const pb = b.split('.').map((item) => Number(item) || 0)
  for (let index = 0; index < Math.max(pa.length, pb.length); index++) {
    const diff = (pb[index] ?? 0) - (pa[index] ?? 0)
    if (diff) return diff
  }
  return 0
}

function parseLinks(html: string): string[] {
  const links: string[] = []
  const pattern = /href="([^"]+)"/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html))) links.push(match[1])
  return links
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'DevDock' } })
  if (!response.ok) return ''
  return response.text()
}

/** 解析 PECL 镜像目录下的稳定发布版本，按从新到旧排序 */
async function listReleases(ext: string): Promise<string[]> {
  const html = await fetchText(`${PECL_BASE}/${ext}/`)
  return parseLinks(html)
    .map((link) => link.replace(/\/$/, ''))
    .filter((link) => /^\d+\.\d+\.\d+$/.test(link))
    .filter((link, index, all) => all.indexOf(link) === index)
    .sort(compareVersionsDesc)
}

async function findArtifact(
  ext: string,
  releases: string[],
  phpMinor: string,
  build: string
): Promise<{ release: string; url: string } | null> {
  const suffix = `-${phpMinor}-nts-${build}-x64.zip`
  for (const release of releases.slice(0, MAX_RELEASE_TRIES)) {
    const html = await fetchText(`${PECL_BASE}/${ext}/${release}/`)
    const file = parseLinks(html).find(
      (link) => link.startsWith(`php_${ext}-${release}-`) && link.endsWith(suffix)
    )
    if (file) return { release, url: `${PECL_BASE}/${ext}/${release}/${file}` }
  }
  return null
}

function installedDll(version: string, ext: string): boolean {
  return existsSync(join(versionDir('php', version), 'ext', `php_${ext}.dll`))
}

/** xdebug 属于 zend_extension，由 DevDock 直接维护 ini 行，不进「扩展勾选」列表 */
const XDEBUG_LINE = /^\s*zend_extension\s*=\s*"?[^"\r\n]*xdebug[^"\r\n]*"?\s*$/i

function xdebugEnabled(version: string): boolean {
  const file = phpIniPath(version)
  if (!existsSync(file)) return false
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .some((line) => XDEBUG_LINE.test(line))
}

function enableXdebug(version: string): void {
  const file = phpIniPath(version)
  if (!existsSync(file)) writePhpIni(version)
  const text = readFileSync(file, 'utf8')
  if (text.split(/\r?\n/).some((line) => XDEBUG_LINE.test(line))) return
  const next = `${text.replace(/\s*$/, '')}\r\n; DevDock：Xdebug\r\nzend_extension=php_xdebug.dll\r\n`
  writeFileSync(file, next, 'utf8')
  const test = testPhpIni(version, file)
  if (!test.ok) {
    writeFileSync(file, text, 'utf8')
    throw new Error(`启用 Xdebug 后 php.ini 校验失败（已回滚）：\n${test.output}`)
  }
}

function disableXdebug(version: string): void {
  const file = phpIniPath(version)
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  const next = text
    .split(/\r?\n/)
    .filter((line) => !XDEBUG_LINE.test(line) && !/^; DevDock：Xdebug/.test(line))
    .join('\r\n')
  if (next === text) return
  writeFileSync(file, next, 'utf8')
  const test = testPhpIni(version, file)
  if (!test.ok) {
    writeFileSync(file, text, 'utf8')
    throw new Error(`移除 Xdebug 后 php.ini 校验失败（已回滚）：\n${test.output}`)
  }
}

export function phpExtensionsState(version: string): PhpExtensionsState {
  if (!isInstalled('php', version)) throw new Error(`PHP ${version} 尚未安装`)
  const config = phpConfigState(version)
  const entries: PhpExtensionEntry[] = CATALOG.map((item) => ({
    name: item.name,
    title: item.title,
    note: item.note,
    installed: installedDll(version, item.name),
    enabled:
      item.name === 'xdebug'
        ? config.config.extensions.includes(item.name) || xdebugEnabled(version)
        : config.config.extensions.includes(item.name)
  }))
  return {
    version,
    phpMinor: version.split('.').slice(0, 2).join('.'),
    build: phpBuildTag(version),
    entries
  }
}

/**
 * 从 PECL Windows 镜像安装扩展：按 PHP 小版本与编译器标签找对应的 nts x64 构建，
 * 解压 dll 到 ext/（非 php_ 前缀的依赖 dll 放 PHP 根目录），再写进该版本的扩展列表。
 */
export async function installPhpExtension(
  version: string,
  ext: string
): Promise<PhpExtensionsState> {
  if (!isInstalled('php', version)) throw new Error(`PHP ${version} 尚未安装`)
  const item = CATALOG.find((entry) => entry.name === ext)
  if (!item) throw new Error(`不支持的扩展：${ext}`)

  const phpMinor = version.split('.').slice(0, 2).join('.')
  const build = phpBuildTag(version)
  const releases = await listReleases(ext)
  if (!releases.length) throw new Error(`没有找到 ${ext} 的 Windows 构建列表`)

  const artifact = await findArtifact(ext, releases, phpMinor, build)
  if (!artifact) {
    throw new Error(
      `PECL 上没有 ${ext} 适配 PHP ${phpMinor}（${build} nts x64）的构建；` +
        `可换一个 PHP 版本，或到 PECL / windows.php.net 手动下载`
    )
  }

  const response = await fetch(artifact.url, { redirect: 'follow', headers: { 'User-Agent': 'DevDock' } })
  if (!response.ok) throw new Error(`下载 ${ext} 失败：HTTP ${response.status}`)
  const zip = new AdmZip(Buffer.from(await response.arrayBuffer()))
  const root = versionDir('php', version)
  const extDir = join(root, 'ext')
  mkdirSync(extDir, { recursive: true })
  let copied = 0
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue
    const name = basename(entry.entryName)
    if (!/\.dll$/i.test(name)) continue
    const target = /^php_/i.test(name) ? join(extDir, `php_${ext}.dll`) : join(root, name)
    writeFileSync(target, entry.getData())
    copied++
  }
  if (!copied || !installedDll(version, ext)) throw new Error(`解压 ${ext} 后未找到 php_${ext}.dll`)

  if (ext === 'xdebug') {
    enableXdebug(version)
  } else {
    const config = phpConfigState(version).config
    if (!config.extensions.includes(ext)) {
      savePhpConfig(version, {
        ...config,
        extensions: [...config.extensions, ext]
      })
    }
  }
  return phpExtensionsState(version)
}

/** 从扩展列表移除并删除 dll；非 php_ 前缀的依赖 dll 保留，避免影响其他扩展 */
export function removePhpExtension(version: string, ext: string): PhpExtensionsState {
  if (!isInstalled('php', version)) throw new Error(`PHP ${version} 尚未安装`)
  if (!CATALOG.some((entry) => entry.name === ext)) throw new Error(`不支持的扩展：${ext}`)
  const config = phpConfigState(version).config
  if (config.extensions.includes(ext)) {
    savePhpConfig(version, {
      ...config,
      extensions: config.extensions.filter((name) => name !== ext)
    })
  }
  if (ext === 'xdebug') disableXdebug(version)
  const dll = join(versionDir('php', version), 'ext', `php_${ext}.dll`)
  if (existsSync(dll)) rmSync(dll, { force: true })
  return phpExtensionsState(version)
}
