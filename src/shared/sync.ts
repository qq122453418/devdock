import type { SiteSyncConfig } from './types'

export const DEFAULT_IGNORED = ['**/node_modules/**', '**/.git/**', '**/.idea/**', '**/.vscode/**']

export function defaultSyncConfig(): SiteSyncConfig {
  return {
    watchFiles: [],
    ignored: [...DEFAULT_IGNORED],
    ghostMode: { clicks: true, forms: true, scroll: true, location: true },
    port: 0,
    startPath: '',
    lan: true
  }
}

function textList(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback]
  return raw
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 50)
}

/** 归一化同步配置；缺字段回落默认值，端口 0 表示自动分配 */
export function normalizeSyncConfig(raw: unknown): SiteSyncConfig {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const ghostRaw = (value.ghostMode && typeof value.ghostMode === 'object' ? value.ghostMode : {}) as Record<
    string,
    unknown
  >
  const port = Number(value.port)
  return {
    watchFiles: textList(value.watchFiles, []),
    ignored: textList(value.ignored, DEFAULT_IGNORED),
    ghostMode: {
      clicks: ghostRaw.clicks !== false,
      forms: ghostRaw.forms !== false,
      scroll: ghostRaw.scroll !== false,
      location: ghostRaw.location !== false
    },
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0,
    startPath: typeof value.startPath === 'string' ? value.startPath.trim().slice(0, 500) : '',
    lan: value.lan !== false
  }
}
