import net from 'node:net'
import { getSettings, setPhpPorts } from '../store'
import { listInstalled, resolveActive } from './runtime-manager'

function isPortFree(port: number, timeout = 500): Promise<boolean> {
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

/**
 * 维护 PHP 版本 → fastcgi 端口映射。
 * 所有已安装版本都分配端口（便于在版本列表中单独启动）；已有映射尽量保留，端口冲突时重新分配。
 */
export async function ensurePhpPorts(): Promise<Record<string, number>> {
  const settings = getSettings()
  const installed = listInstalled('php')
  if (!installed.length) {
    setPhpPorts({})
    return {}
  }

  const active = resolveActive('php')

  const used = new Set<number>([
    settings.config.service.nginxPort,
    settings.ports.mysql,
    settings.config.service.sslPort
  ])
  for (const site of settings.sites) used.add(site.port)
  for (const port of Object.values(settings.mysqlPorts)) used.add(port)
  for (const port of Object.values(settings.mongoPorts)) used.add(port)

  const map: Record<string, number> = {}
  for (const version of installed) {
    const existing = settings.phpPorts[version]
    if (Number.isInteger(existing) && existing >= 1 && existing <= 65535 && !used.has(existing)) {
      map[version] = existing
      used.add(existing)
    }
  }

  const base = settings.ports.php
  if (active && !map[active] && !used.has(base) && (await isPortFree(base))) {
    map[active] = base
    used.add(base)
  }

  for (const version of installed) {
    if (map[version]) continue
    let port = base + 1
    while (port <= 65535) {
      if (!used.has(port) && (await isPortFree(port))) {
        map[version] = port
        used.add(port)
        break
      }
      port++
    }
    if (!map[version]) throw new Error(`无法为 PHP ${version} 分配 fastcgi 端口`)
  }

  setPhpPorts(map)
  return map
}
