import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { nodeRuntimeDir } from '../paths'
import { getSettings, setNodeActive } from '../store'
import { compareVersions } from './runtime-manager'

/** Node 版本目录：runtime/node/<version> */
export function nodeVersionDir(version: string): string {
  return join(nodeRuntimeDir, version)
}

export function isNodeInstalled(version: string): boolean {
  return Boolean(version) && existsSync(join(nodeVersionDir(version), 'node.exe'))
}

export function listInstalledNode(): string[] {
  if (!existsSync(nodeRuntimeDir)) return []
  return readdirSync(nodeRuntimeDir)
    .filter((name) => {
      try {
        return statSync(join(nodeRuntimeDir, name)).isDirectory() && isNodeInstalled(name)
      } catch {
        return false
      }
    })
    .sort(compareVersions)
}

/** 当前默认 Node 版本；配置失效时回落到已安装的最高版本 */
export function resolveActiveNode(): string {
  const configured = getSettings().nodeActive
  if (configured && isNodeInstalled(configured)) return configured
  const installed = listInstalledNode()
  const fallback = installed.length ? installed[installed.length - 1] : ''
  if (fallback !== configured) setNodeActive(fallback)
  return fallback
}
