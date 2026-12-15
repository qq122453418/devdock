import { createWriteStream, existsSync, statSync } from 'node:fs'
import net from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import browserSync from 'browser-sync'
import { logsDir, slash } from '../paths'
import { getSettings } from '../store'
import type { SiteConfig, SiteSyncState } from '../../shared/types'

/** 同步服务从 3000 起顺延分配，避开站点与 PHP / MySQL / SSL / Nginx 端口 */
const SYNC_BASE_PORT = 3000

type BrowserSyncInstance = ReturnType<typeof browserSync.create>

interface Entry {
  instance: BrowserSyncInstance
  port: number
  localUrl: string
  lanUrls: string[]
  startPath: string
}

const running = new Map<string, Entry>()

function isPortFree(port: number, timeout = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let settled = false
    const done = (free: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(free)
    }
    socket.setTimeout(timeout, () => done(false))
    socket.once('connect', () => done(false))
    socket.once('error', () => done(true))
  })
}

function lanUrls(port: number): string[] {
  const urls: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.internal) continue
      if (item.family !== 'IPv4') continue
      const url = `http://${item.address}:${port}`
      if (!urls.includes(url)) urls.push(url)
    }
  }
  return urls
}

function usedPorts(): Set<number> {
  const { ports, phpPorts, mysqlPorts, redisPorts, sites, config } = getSettings()
  const used = new Set<number>([
    config.service.nginxPort,
    ports.php,
    ports.mysql,
    ports.redis,
    config.service.sslPort
  ])
  for (const site of sites) {
    used.add(site.port)
    if (site.sslPort) used.add(site.sslPort)
  }
  for (const port of Object.values(phpPorts)) used.add(port)
  for (const port of Object.values(mysqlPorts)) used.add(port)
  for (const port of Object.values(redisPorts)) used.add(port)
  for (const entry of running.values()) used.add(entry.port)
  return used
}

/**
 * 手动指定同步端口时的冲突检查（0 表示自动分配，不检查）：
 * 优先检查其他站点的同步配置，避免两个站点保存同一个手动端口。
 */
export function syncPortConflict(siteId: string, port: number): string {
  if (!port) return ''
  const settings = getSettings()
  for (const site of settings.sites) {
    if (site.id === siteId) continue
    if (site.syncConfig.port === port) {
      return `同步端口 ${port} 已被站点「${site.name}」的开发同步手动设置，请换一个端口或设为 0（自动分配）`
    }
  }
  for (const [id, entry] of running) {
    if (id === siteId) continue
    if (entry.port === port) {
      const name = settings.sites.find((item) => item.id === id)?.name ?? id
      return `同步端口 ${port} 已被站点「${name}」的同步服务占用，请换一个端口`
    }
  }
  const reserved = new Set<number>([
    settings.config.service.nginxPort,
    settings.ports.php,
    settings.ports.mysql,
    settings.ports.redis,
    settings.config.service.sslPort
  ])
  for (const site of settings.sites) {
    reserved.add(site.port)
    if (site.sslPort) reserved.add(site.sslPort)
  }
  for (const value of Object.values(settings.phpPorts)) reserved.add(value)
  for (const value of Object.values(settings.mysqlPorts)) reserved.add(value)
  for (const value of Object.values(settings.redisPorts)) reserved.add(value)
  if (reserved.has(port)) return `同步端口 ${port} 已被站点或服务占用，请换一个端口`
  return ''
}

async function allocatePort(preferred: number, siteId: string): Promise<number> {
  if (preferred) {
    const conflict = syncPortConflict(siteId, preferred)
    if (conflict) throw new Error(conflict)
    if (!(await isPortFree(preferred))) throw new Error(`同步端口 ${preferred} 已被其他程序占用`)
    return preferred
  }
  const used = usedPorts()
  for (let port = SYNC_BASE_PORT; port <= 65535; port++) {
    if (used.has(port)) continue
    if (await isPortFree(port)) return port
  }
  throw new Error('没有可用的同步端口')
}

/** 监听项：相对路径按项目目录解析；目录自动补 **\/*，glob 原样使用 */
function watchPatterns(site: SiteConfig): string[] {
  const configured = site.syncConfig.watchFiles
  if (!configured.length) return [slash(join(site.projectDir, '**/*'))]
  return configured.map((item) => {
    const absolute = /^[A-Za-z]:[\\/]/.test(item) || item.startsWith('/')
    const resolved = slash(absolute ? item : join(site.projectDir, item)).replace(/\/$/, '')
    if (!/[*?]/.test(resolved) && existsSync(resolved) && statSync(resolved).isDirectory()) {
      return `${resolved}/**/*`
    }
    return resolved
  })
}

function log(message: string): void {
  try {
    const stream = createWriteStream(join(logsDir, 'sync.log'), { flags: 'a' })
    stream.end(`[${new Date().toLocaleString('zh-CN')}] ${message}\n`)
  } catch {
    // 日志写入失败不影响同步
  }
}

export function syncStates(): Record<string, SiteSyncState> {
  const states: Record<string, SiteSyncState> = {}
  for (const [siteId, entry] of running) {
    states[siteId] = {
      siteId,
      running: true,
      port: entry.port,
      localUrl: entry.localUrl,
      lanUrls: [...entry.lanUrls],
      startPath: entry.startPath
    }
  }
  return states
}

export function isSyncing(siteId: string): boolean {
  return running.has(siteId)
}

/** 为站点启动 BrowserSync：代理本机 Nginx 上的站点，按站点配置监听并注入刷新脚本 */
export async function startSync(siteId: string): Promise<void> {
  if (running.has(siteId)) return
  const site = getSettings().sites.find((item) => item.id === siteId)
  if (!site) throw new Error('站点不存在')

  const config = site.syncConfig
  const port = await allocatePort(config.port, siteId)
  const domain = site.domains[0]
  const instance = browserSync.create(`site-${site.id}`)
  const files = watchPatterns(site)

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('同步服务启动超时（15s）')), 15000)
    instance.init(
      {
        // 走 127.0.0.1 + Host 头，避免依赖用户是否已写入 hosts
        proxy: {
          target: `http://127.0.0.1:${site.port}`,
          ws: true,
          // @types/browser-sync 把头值标成 object，实际运行时是按 header:value 字符串写入
          reqHeaders: (() => ({ host: domain })) as unknown as (
            config: object
          ) => Record<string, object>
        },
        host: config.lan ? '0.0.0.0' : '127.0.0.1',
        port,
        open: false,
        ui: false,
        notify: false,
        online: false,
        logLevel: 'silent',
        // 类型定义漏了 location，运行时会生效
        ghostMode: config.ghostMode as unknown as {
          clicks: boolean
          forms: boolean
          scroll: boolean
        },
        files,
        ignore: config.ignored
      },
      (error) => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve()
      }
    )
  }).catch((error) => {
    try {
      instance.exit()
    } catch {
      // 实例未成功初始化时忽略退出错误
    }
    throw new Error(
      `站点「${site.name}」同步启动失败：${error instanceof Error ? error.message : String(error)}`
    )
  })

  const localUrl = `http://localhost:${port}`
  const entries = config.lan ? lanUrls(port) : []
  running.set(siteId, { instance, port, localUrl, lanUrls: entries, startPath: config.startPath })
  log(
    `启动同步：${site.name} → ${localUrl}（代理 http://127.0.0.1:${site.port}，Host ${domain}，监听 ${files.join(
      '、'
    )}，局域网 ${config.lan ? '开' : '关'}）`
  )
}

export function stopSync(siteId: string): void {
  const entry = running.get(siteId)
  if (!entry) return
  const site = getSettings().sites.find((item) => item.id === siteId)
  try {
    entry.instance.exit()
  } catch {
    // 已经退出时忽略
  }
  running.delete(siteId)
  log(`停止同步：${site?.name ?? siteId}（${entry.localUrl}）`)
}

export function stopAllSyncs(): void {
  for (const siteId of [...running.keys()]) stopSync(siteId)
}

/** 站点配置变化后，运行中的同步按新配置重启 */
export async function restartSync(siteId: string): Promise<void> {
  if (!running.has(siteId)) return
  stopSync(siteId)
  await startSync(siteId)
}
