import { app } from 'electron'
import type { UpdateInfo } from '../../shared/types'

const RELEASE_API = 'https://gitee.com/api/v5/repos/coder_home/devdock/releases/latest'
const RELEASE_PAGE = 'https://gitee.com/coder_home/devdock/releases/tag'
const TIMEOUT_MS = 5000

function parseVersion(text: string): number[] | null {
  const matched = /^v?(\d+(?:\.\d+){1,3})/.exec(text.trim())
  if (!matched) return null
  return matched[1].split('.').map((part) => Number(part) || 0)
}

function isNewer(latest: number[], current: number[]): boolean {
  for (let index = 0; index < Math.max(latest.length, current.length); index++) {
    const left = latest[index] ?? 0
    const right = current[index] ?? 0
    if (left !== right) return left > right
  }
  return false
}

/** 查询 Gitee 最新 Release；网络或解析失败都按无更新处理，不打扰使用 */
export async function checkUpdate(): Promise<UpdateInfo> {
  const current = app.getVersion()
  const empty: UpdateInfo = { current, latest: current, url: '', hasUpdate: false }
  try {
    const response = await fetch(RELEASE_API, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!response.ok) return empty
    const data = (await response.json()) as { tag_name?: unknown }
    const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
    const latest = parseVersion(tag)
    const parsedCurrent = parseVersion(current)
    if (!tag || !latest || !parsedCurrent) return empty
    return {
      current,
      latest: tag.replace(/^v/, ''),
      url: `${RELEASE_PAGE}/${encodeURIComponent(tag)}`,
      hasUpdate: isNewer(latest, parsedCurrent)
    }
  } catch {
    return empty
  }
}
