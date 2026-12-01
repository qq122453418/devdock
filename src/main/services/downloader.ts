import { existsSync, rmSync, statfsSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { tmpDir } from '../paths'
import { getSettings } from '../store'
import { downloadUrls, installZip } from './runtime-manager'
import type { DownloadProgress, ServiceKind } from '../../shared/types'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

interface DownloadLimits {
  /** 单次请求超时；断流后靠续传重试，不需要一次传完 */
  timeoutMs: number
  /** 总尝试次数上限，防止极端情况下无限循环 */
  maxAttempts: number
  /** 连续无进展的尝试次数上限，达到即判定失败 */
  maxStalled: number
}

function limits(): DownloadLimits {
  const { runtime } = getSettings().config
  return {
    timeoutMs: runtime.downloadTimeoutSec * 1000,
    maxAttempts: runtime.downloadMaxAttempts,
    maxStalled: runtime.downloadMaxStalled
  }
}

interface TaskControl {
  cancelled: boolean
  abort?: () => void
}

const controls = new Map<ServiceKind, TaskControl>()

/** 取消进行中的下载：当前请求立即中止，循环也会在下一次检查时退出 */
export function cancelDownload(kind: ServiceKind): void {
  const control = controls.get(kind)
  if (!control) return
  control.cancelled = true
  control.abort?.()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function freeBytes(dir: string): number {
  try {
    const fsStat = statfsSync(dir)
    return fsStat.bavail * fsStat.bsize
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

async function request(
  url: string,
  headers: Record<string, string>,
  control: TaskControl,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs / 1000}s）`)), timeoutMs)
  const abort = (): void => controller.abort(new Error('已取消下载'))
  control.abort = abort
  try {
    return await fetch(url, { redirect: 'follow', headers, signal: controller.signal })
  } finally {
    clearTimeout(timer)
    // 保留 abort：流式写入阶段取消时也要能中止 body，由下一次尝试覆盖
  }
}

/**
 * 下载官方 zip 并安装。
 * 支持断点续传（Range）与失败重试；无进展连续 3 次才判定失败，可随时取消。
 * 临时 zip 在本次调用结束后删除，不残留半成品。
 */
export async function downloadAndInstall(
  kind: ServiceKind,
  version: string,
  onProgress: (progress: DownloadProgress) => void
): Promise<void> {
  const urls = downloadUrls(kind, version)
  const zipPath = join(tmpDir, `${kind}-${version}.zip`)
  const limit = limits()

  const previous = controls.get(kind)
  if (previous) {
    previous.cancelled = true
    previous.abort?.()
  }
  const control: TaskControl = { cancelled: false }
  controls.set(kind, control)

  const emit = (received: number, total: number, done: boolean, error?: string): void => {
    onProgress({
      kind,
      version,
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
      if (attempts >= limit.maxAttempts) {
        throw new Error(`下载失败：已尝试 ${limit.maxAttempts} 次仍未完成（${downloaded}/${total || '?'} 字节）`)
      }
      attempts++

      const url = urls[urlIndex % urls.length]
      const headers: Record<string, string> = { 'User-Agent': USER_AGENT }
      if (downloaded > 0) headers.Range = `bytes=${downloaded}-`

      let gained = 0
      try {
        const response = await request(url, headers, control, limit.timeoutMs)
        if (response.status === 416) {
          throw new Error('HTTP 416，本地临时文件与服务器不一致')
        }
        if (!response.ok || !response.body) {
          throw new Error(`HTTP ${response.status}（${url}）`)
        }

        if (response.status === 206) {
          const range = response.headers.get('content-range') ?? ''
          const match = range.match(/\/(\d+)\s*$/)
          if (match) total = Number(match[1])
        } else {
          // 服务器不支持 Range：从头写；此时已有的旧临时文件作废
          if (downloaded > 0) {
            rmSync(zipPath, { force: true })
            downloaded = 0
          }
          total = Number(response.headers.get('content-length') || 0)
        }

        if (total > 0) {
          const need = Math.ceil((total * 2.5) / 1024 / 1024)
          const free = Math.floor(freeBytes(tmpDir) / 1024 / 1024)
          if (free < need) {
            throw new Error(`磁盘空间不足：下载并解压约需 ${need}MB，当前可用 ${free}MB`)
          }
        }

        emit(downloaded, total, false)
        const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
        // 逐块 await 写入：连接中断时文件大小与 downloaded 严格一致，下一轮 Range 不会重复写入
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
          stalled++
          if (urls.length > 1) urlIndex++
        }
        if (stalled >= limit.maxStalled) {
          throw new Error(`下载失败（连续 ${limit.maxStalled} 次没有进展）：${reason}`)
        }
        await sleep(800 * stalled)
      }
    }

    if (control.cancelled) throw new Error('已取消下载')
    emit(downloaded, total || downloaded, true)
    installZip(kind, zipPath, version)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    emit(0, 0, true, message)
    throw error
  } finally {
    rmSync(zipPath, { force: true })
    if (controls.get(kind) === control) controls.delete(kind)
  }
}
