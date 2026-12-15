import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import AdmZip from 'adm-zip'
import { shell } from 'electron'
import { configDir, nodeRuntimeDir, portable, tmpDir } from '../paths'
import {
  getNodeCatalogCache,
  getSettings,
  setNodeActive,
  setNodeCatalogCache,
  setNodeRegistry as setNodeRegistrySetting
} from '../store'
import { syncGlobalCommands, nodeCommandInfo } from './env-path'
import { isNodeInstalled, listInstalledNode, nodeVersionDir, resolveActiveNode } from './node-runtime'
import { stopTasksUsingNode } from './task-manager'
import type { NodeCatalogItem, NodeDownloadProgress, NodeState } from '../../shared/types'

const NODE_INDEX_URL = 'https://nodejs.org/dist/index.json'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const OFFICIAL_REGISTRY = 'https://registry.npmjs.org/'

/** 校验并归一化 Node 版本号（允许前缀 v） */
export function normalizeNodeVersion(raw: unknown): string {
  const text = String(raw ?? '').trim().replace(/^v/i, '')
  if (!/^\d+\.\d+\.\d+$/.test(text)) throw new Error('Node 版本格式应为 x.y.z，例如 22.12.0')
  return text
}

function downloadUrls(version: string): string[] {
  const file = `node-v${version}-win-x64.zip`
  return [
    `https://nodejs.org/dist/v${version}/${file}`,
    `https://npmmirror.com/mirrors/node/v${version}/${file}`
  ]
}

function guessVersion(name: string): string {
  const match = name.match(/v?(\d+\.\d+\.\d+)/)
  return match ? match[1] : ''
}

/** npm 用户配置路径；npm 镜像以这里为准 */
export function npmrcPath(): string {
  return join(homedir(), '.npmrc')
}

export function readNpmRegistry(): string {
  try {
    for (const line of readFileSync(npmrcPath(), 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*registry\s*=\s*(.+?)\s*$/i)
      if (match) return match[1].trim()
    }
  } catch {
    // 文件不存在时回落官方默认
  }
  return ''
}

function timestamp(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 把 registry 写进用户 .npmrc：只改 registry 行，其他内容保留，改动前备份 */
export function writeNpmRegistry(registry: string): string {
  const value = registry.trim()
  if (!/^https?:\/\/[^\s]+$/i.test(value)) throw new Error('npm 镜像必须是 http(s) 地址')
  const file = npmrcPath()
  let current = ''
  try {
    current = readFileSync(file, 'utf8')
  } catch {
    current = ''
  }
  const lines = current ? current.split(/\r?\n/) : []
  let replaced = false
  const next: string[] = []
  for (const line of lines) {
    if (/^\s*registry\s*=/i.test(line)) {
      if (!replaced) {
        next.push(`registry=${value}`)
        replaced = true
      }
      continue
    }
    next.push(line)
  }
  if (!replaced) next.push(`registry=${value}`)
  const text = `${next.join('\n').replace(/\n+$/, '')}\n`
  if (text === current) return value
  if (current.trim()) {
    try {
      mkdirSync(configDir, { recursive: true })
      writeFileSync(join(configDir, `npmrc.bak-${timestamp()}`), current, 'utf8')
    } catch {
      // 备份失败不阻塞写入
    }
  }
  writeFileSync(file, text, 'utf8')
  setNodeRegistrySetting(value)
  return value
}

function pickCatalogItems(list: NodeCatalogItem[]): NodeCatalogItem[] {
  const picked: NodeCatalogItem[] = []
  const latestLts = list.find((item) => item.lts)
  for (const candidate of [latestLts, list[0], list[1]]) {
    if (!candidate) continue
    if (!picked.some((item) => item.version === candidate.version)) picked.push(candidate)
  }
  return picked.slice(0, 3)
}

/** 抓取 nodejs.org 官方版本目录：最新 LTS + 最新两个版本 */
export async function refreshNodeCatalog(): Promise<NodeCatalogItem[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('请求超时（15s）')), 15000)
  try {
    const response = await fetch(NODE_INDEX_URL, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const raw = (await response.json()) as Array<{ version?: unknown; lts?: unknown; date?: unknown }>
    const list: NodeCatalogItem[] = raw.flatMap((item) => {
      const version = typeof item.version === 'string' ? item.version.replace(/^v/, '').trim() : ''
      if (!/^\d+\.\d+\.\d+$/.test(version)) return []
      return [
        {
          version,
          lts: typeof item.lts === 'string' && item.lts ? item.lts : false,
          date: typeof item.date === 'string' ? item.date : undefined
        }
      ]
    })
    const items = pickCatalogItems(list)
    if (!items.length) throw new Error('官方目录里没有可用的 Windows 版本')
    setNodeCatalogCache(items, Date.now())
    return items
  } finally {
    clearTimeout(timer)
  }
}

function extractZip(zipPath: string, dest: string): void {
  const tar = spawnSync('tar', ['-xf', zipPath, '-C', dest], { windowsHide: true })
  if (tar.status === 0) return
  new AdmZip(zipPath).extractAllTo(dest, true)
}

/** 解压官方 zip 并安装；返回版本目录 */
export async function installNodeZip(zipPath: string, version?: string): Promise<string> {
  if (extname(zipPath).toLowerCase() !== '.zip') throw new Error('只支持 .zip 安装包')
  const ver = version ? normalizeNodeVersion(version) : guessVersion(basename(zipPath))
  if (!ver) throw new Error('无法从文件名识别 Node 版本，请重命名压缩包，例如 node-v22.12.0-win-x64.zip')
  const work = join(tmpDir, `node-install-${Date.now()}`)
  mkdirSync(work, { recursive: true })
  try {
    extractZip(zipPath, work)
    const entries = readdirSync(work)
    const single = entries.length === 1 && statSync(join(work, entries[0])).isDirectory()
    const source = single ? join(work, entries[0]) : work
    if (!existsSync(join(source, 'node.exe'))) throw new Error('安装包里缺少 node.exe，不是官方 Node Windows 包')
    const target = nodeVersionDir(ver)
    const backup = `${target}.bak`
    mkdirSync(dirname(target), { recursive: true })
    rmSync(backup, { recursive: true, force: true })
    if (existsSync(target)) renameSync(target, backup)
    try {
      renameSync(source, target)
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, target)
      throw error
    }
    rmSync(backup, { recursive: true, force: true })
    if (!resolveActiveNode()) setNodeActive(ver)
    await syncGlobalCommands()
    return target
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

interface NodeDownloadControl {
  cancelled: boolean
  abort?: () => void
}

let downloadControl: NodeDownloadControl | null = null

export function cancelNodeDownload(): void {
  if (!downloadControl) return
  downloadControl.cancelled = true
  downloadControl.abort?.()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 下载官方 Node zip 并安装；支持断点续传、失败重试、进度与取消 */
export async function downloadAndInstallNode(
  version: string,
  onProgress: (progress: NodeDownloadProgress) => void
): Promise<void> {
  const ver = normalizeNodeVersion(version)
  const zipPath = join(tmpDir, `node-${ver}.zip`)
  const runtime = getSettings().config.runtime
  const urls = downloadUrls(ver)
  const previous = downloadControl
  if (previous) {
    previous.cancelled = true
    previous.abort?.()
  }
  const control: NodeDownloadControl = { cancelled: false }
  downloadControl = control
  const emit = (received: number, total: number, done: boolean, error?: string): void => {
    onProgress({
      version: ver,
      received,
      total,
      percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0,
      done,
      error
    })
  }

  emit(0, 0, false)
  let downloaded = existsSync(zipPath) ? statSync(zipPath).size : 0
  let total = 0
  let attempts = 0
  let stalled = 0
  let urlIndex = 0
  let lastEmit = 0
  let finished = false

  try {
    while (!finished) {
      if (control.cancelled) throw new Error('已取消下载')
      if (attempts >= runtime.downloadMaxAttempts) {
        throw new Error(`下载失败：已尝试 ${runtime.downloadMaxAttempts} 次仍未完成`)
      }
      attempts += 1
      const url = urls[urlIndex % urls.length]
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT }
      if (downloaded > 0) headers.Range = `bytes=${downloaded}-`
      let gained = 0
      try {
        const controller = new AbortController()
        const timer = setTimeout(
          () => controller.abort(new Error(`请求超时（${runtime.downloadTimeoutSec}s）`)),
          runtime.downloadTimeoutSec * 1000
        )
        control.abort = () => controller.abort(new Error('已取消下载'))
        let response: Response
        try {
          response = await fetch(url, { redirect: 'follow', headers, signal: controller.signal })
        } finally {
          clearTimeout(timer)
        }
        if (response.status === 416) throw new Error('HTTP 416，本地临时文件与服务器不一致')
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}（${url}）`)
        if (response.status === 206) {
          const match = (response.headers.get('content-range') ?? '').match(/\/(\d+)\s*$/)
          if (match) total = Number(match[1])
        } else {
          if (downloaded > 0) {
            rmSync(zipPath, { force: true })
            downloaded = 0
          }
          total = Number(response.headers.get('content-length') || 0)
        }
        emit(downloaded, total, false)
        const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
        const handle = await open(zipPath, downloaded > 0 ? 'a' : 'w')
        try {
          for await (const chunk of body) {
            const buffer = Buffer.from(chunk as Buffer)
            let offset = 0
            while (offset < buffer.length) {
              const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
              if (bytesWritten <= 0) throw new Error('写入临时文件失败')
              offset += bytesWritten
            }
            downloaded += buffer.length
            gained += buffer.length
            if (Date.now() - lastEmit > 200) {
              lastEmit = Date.now()
              emit(downloaded, total, false)
            }
          }
        } finally {
          await handle.close()
        }
        emit(downloaded, total || downloaded, false)
        if (total === 0 || downloaded >= total) finished = true
      } catch (error) {
        if (control.cancelled) throw new Error('已取消下载')
        const reason = error instanceof Error ? error.message : String(error)
        downloaded = existsSync(zipPath) ? statSync(zipPath).size : 0
        if (gained > 0) {
          stalled = 0
        } else {
          stalled += 1
          if (urls.length > 1) urlIndex += 1
        }
        if (stalled >= runtime.downloadMaxStalled) {
          throw new Error(`下载失败（连续 ${runtime.downloadMaxStalled} 次没有进展）：${reason}`)
        }
        await sleep(800 * stalled)
      }
    }
    if (control.cancelled) throw new Error('已取消下载')
    emit(downloaded, total || downloaded, true)
    await installNodeZip(zipPath, ver)
  } catch (error) {
    emit(0, 0, true, error instanceof Error ? error.message : String(error))
    throw error
  } finally {
    rmSync(zipPath, { force: true })
    if (downloadControl === control) downloadControl = null
  }
}

export async function removeNodeVersion(version: string): Promise<void> {
  const ver = normalizeNodeVersion(version)
  const dir = nodeVersionDir(ver)
  if (!existsSync(dir)) throw new Error(`Node ${ver} 未安装`)
  // 队列 / 正在执行的定时任务会占用 node.exe，先停掉再删目录
  await stopTasksUsingNode(ver)
  rmSync(dir, { recursive: true, force: true })
  rmSync(`${dir}.bak`, { recursive: true, force: true })
  resolveActiveNode()
  await syncGlobalCommands()
}

export async function setDefaultNode(version: string): Promise<void> {
  const ver = normalizeNodeVersion(version)
  if (!isNodeInstalled(ver)) throw new Error(`Node ${ver} 未安装`)
  setNodeActive(ver)
  await syncGlobalCommands()
}

export async function setNodeRegistry(registry: string): Promise<void> {
  writeNpmRegistry(registry)
}

export async function openNodeDir(version?: string): Promise<void> {
  const target = version ? nodeVersionDir(version) : nodeRuntimeDir
  mkdirSync(target, { recursive: true })
  const error = await shell.openPath(target)
  if (error) throw new Error(`打开 Node 目录失败：${error}`)
}

export async function nodeState(): Promise<NodeState> {
  const active = resolveActiveNode()
  const cache = getNodeCatalogCache()
  const catalog = cache?.items ?? []
  const versions = listInstalledNode()
    .slice()
    .reverse()
    .map((version) => ({
      version,
      lts: catalog.find((item) => item.version === version)?.lts ?? false,
      active: version === active
    }))
  return {
    active,
    versions,
    catalog,
    catalogFetchedAt: cache?.fetchedAt ?? 0,
    registry: readNpmRegistry() || OFFICIAL_REGISTRY,
    registryFile: npmrcPath(),
    command: await nodeCommandInfo(),
    portable
  }
}
