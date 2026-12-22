import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync
} from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import net from 'node:net'
import AdmZip from 'adm-zip'
import { homeDir, logsDir, tmpDir } from '../paths'
import { getSettings } from '../store'
import { findPortOwner } from './port-owner'
import { githubUrls } from './github-mirror'
import type { MailpitDownloadProgress, MailpitState } from '../../shared/types'

export const mailpitDir = join(homeDir, 'bin', 'mailpit')
export const mailpitExe = join(mailpitDir, 'mailpit.exe')
const LOG_FILE = (): string => join(logsDir, 'mailpit.log')
const FALLBACK_TAG = 'v1.34.1'

interface Running {
  child: ChildProcess
  pid: number
  startedAt: number
}

let running: Running | null = null

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function probe(port: number, timeout = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/** 从 GitHub 的 latest 跳转里解析 tag；失败时用固定版本，保证离线文档可复现 */
async function resolveLatestTag(): Promise<string> {
  try {
    const response = await fetch('https://github.com/axllent/mailpit/releases/latest', {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000)
    })
    const location = response.headers.get('location') || ''
    const match = location.match(/\/tag\/(v[\d.]+)$/)
    if (match) return match[1]
  } catch {
    // 回退固定版本
  }
  return FALLBACK_TAG
}

function findExe(dir: string): string {
  const direct = join(dir, 'mailpit.exe')
  if (existsSync(direct)) return direct
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const nested = join(dir, entry.name, 'mailpit.exe')
    if (existsSync(nested)) return nested
  }
  return ''
}

export function mailpitInstalled(): boolean {
  return existsSync(mailpitExe)
}

/** 等不到响应头的上限：GitHub 官方源在国内常挂住，到点就换下一个源 */
const FIRST_BYTE_MS = 8000
/** 传输中超过该时长没有新数据即判定该源卡死 */
const STALL_MS = 15000
const MIN_ZIP_BYTES = 1024 * 1024

let installing: AbortController | null = null
let reporter: ((progress: MailpitDownloadProgress) => void) | null = null

/** IPC 层注册进度广播；CLI / MCP 调用时没有监听者，进度直接丢弃 */
export function setMailpitProgressReporter(listener: ((progress: MailpitDownloadProgress) => void) | null): void {
  reporter = listener
}

/** 取消正在进行的安装下载；已取消的请求不会留下半成品 zip */
export function cancelMailpitInstall(): void {
  installing?.abort(new Error('已取消下载'))
}

function emit(progress: MailpitDownloadProgress): void {
  reporter?.(progress)
}

/** 流式下载单个源：边写盘边汇报进度，返回时 zip 已完整落盘 */
async function downloadOnce(url: string, zip: string, signal: AbortSignal): Promise<void> {
  const attempt = new AbortController()
  const cancel = (): void => attempt.abort(new Error('已取消下载'))
  signal.addEventListener('abort', cancel, { once: true })
  let timer = setTimeout(() => attempt.abort(new Error('连接超时')), FIRST_BYTE_MS)
  try {
    const response = await fetch(url, { redirect: 'follow', signal: attempt.signal })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    const total = Number(response.headers.get('content-length') || 0)
    const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
    const handle = await open(zip, 'w')
    let received = 0
    let lastAt = Date.now()
    let lastBytes = 0
    let lastReportAt = 0
    const report = (done: boolean): void => {
      const now = Date.now()
      if (!done && now - lastReportAt < 200) return
      const elapsed = (now - lastAt) / 1000
      const speed = elapsed > 0.2 ? Math.round((received - lastBytes) / elapsed) : 0
      const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
      lastAt = now
      lastBytes = received
      lastReportAt = now
      emit({ received, total, percent, speed, done })
    }
    report(false)
    try {
      clearTimeout(timer)
      timer = setTimeout(() => attempt.abort(new Error('传输中断')), STALL_MS)
      for await (const chunk of body) {
        const buffer = Buffer.from(chunk as Buffer)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset)
          if (bytesWritten <= 0) throw new Error('写入临时文件失败')
          offset += bytesWritten
        }
        received += buffer.length
        clearTimeout(timer)
        timer = setTimeout(() => attempt.abort(new Error('传输中断')), STALL_MS)
        report(false)
      }
    } finally {
      await handle.close()
    }
    if (received < MIN_ZIP_BYTES) throw new Error(`包过小（${received} 字节）`)
    report(true)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export async function installMailpit(): Promise<MailpitState> {
  if (mailpitInstalled()) return mailpitState()
  mkdirSync(mailpitDir, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  const zip = join(tmpDir, `mailpit-${Date.now()}.zip`)
  const controller = new AbortController()
  installing = controller
  const failures: string[] = []
  try {
    emit({ received: 0, total: 0, percent: 0, speed: 0, done: false })
    const tag = await resolveLatestTag()
    if (controller.signal.aborted) throw new Error('已取消下载')
    const url = `https://github.com/axllent/mailpit/releases/download/${tag}/mailpit-windows-amd64.zip`
    const candidates = githubUrls(url)
    for (const candidate of candidates) {
      if (controller.signal.aborted) break
      try {
        await downloadOnce(candidate, zip, controller.signal)
        break
      } catch (error) {
        rmSync(zip, { force: true })
        if (controller.signal.aborted) break
        failures.push(`${new URL(candidate).host}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (controller.signal.aborted) throw new Error('已取消下载')
    if (failures.length === candidates.length) {
      throw new Error(`下载失败，已尝试 ${failures.length} 个源 —— ${failures.join('；')}`)
    }
    new AdmZip(zip).extractAllTo(mailpitDir, true)
    const exe = findExe(mailpitDir)
    if (!exe) throw new Error('解压后未找到 mailpit.exe')
    if (exe !== mailpitExe) {
      // 兼容压缩包内多一层目录：把找到的 exe 复制到固定位置
      copyFileSync(exe, mailpitExe)
    }
  } catch (error) {
    emit({
      received: 0,
      total: 0,
      percent: 0,
      speed: 0,
      done: true,
      error: error instanceof Error ? error.message : String(error)
    })
    throw error
  } finally {
    installing = null
    rmSync(zip, { force: true })
  }
  return mailpitState()
}

function mailpitVersion(): string {
  if (!mailpitInstalled()) return ''
  const result = spawnSync(mailpitExe, ['version'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 8000
  })
  const text = `${result.stdout || ''}`.trim()
  const match = text.match(/v\d+\.\d+\.\d+/)
  return match ? match[0] : text.split(/\r?\n/)[0] || ''
}

export function mailpitState(): MailpitState {
  const { mailpit } = getSettings()
  const alive = running && probePortAlive()
  return {
    installed: mailpitInstalled(),
    running: Boolean(alive),
    pid: running?.pid,
    smtpPort: mailpit.smtpPort,
    uiPort: mailpit.uiPort,
    url: `http://127.0.0.1:${mailpit.uiPort}`,
    version: mailpitVersion()
  }
}

function probePortAlive(): boolean {
  if (!running) return false
  try {
    process.kill(running.pid, 0)
    return true
  } catch {
    running = null
    return false
  }
}

export async function startMailpit(): Promise<MailpitState> {
  if (!mailpitInstalled()) throw new Error('尚未安装 Mailpit，请先下载')
  if (running && probePortAlive()) return mailpitState()
  const { mailpit } = getSettings()

  for (const [port, name] of [
    [mailpit.smtpPort, 'SMTP'],
    [mailpit.uiPort, 'Web']
  ] as [number, string][]) {
    const owner = await findPortOwner(port)
    if (owner) {
      throw new Error(`端口 ${port} 被 ${owner.name || '其他程序'}，PID ${owner.pid} 占用，无法启动 Mailpit ${name}`)
    }
  }

  mkdirSync(logsDir, { recursive: true })
  const stream = createWriteStream(LOG_FILE(), { flags: 'a' })
  stream.write(`\n==== 启动 Mailpit（SMTP ${mailpit.smtpPort} / Web ${mailpit.uiPort}）====\n`)
  const child = spawn(
    mailpitExe,
    ['--smtp', `127.0.0.1:${mailpit.smtpPort}`, '--listen', `127.0.0.1:${mailpit.uiPort}`],
    { cwd: mailpitDir, windowsHide: true }
  )
  child.stdout?.pipe(stream)
  child.stderr?.pipe(stream)

  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await probe(mailpit.uiPort)) {
      running = { child, pid: child.pid ?? -1, startedAt: Date.now() }
      child.once('exit', () => {
        if (running?.pid === child.pid) running = null
      })
      return mailpitState()
    }
    if (child.exitCode !== null) break
    await sleep(250)
  }
  if (child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  throw new Error('Mailpit 启动超时，请查看 logs/mailpit.log')
}

export async function stopMailpit(): Promise<MailpitState> {
  if (running) {
    const pid = running.pid
    running = null
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    } catch {
      // 进程已退出
    }
    const { mailpit } = getSettings()
    for (let index = 0; index < 20; index++) {
      if (!(await probe(mailpit.uiPort, 200))) break
      await sleep(150)
    }
  }
  return mailpitState()
}

/** 卸载 Mailpit：先停进程再删 bin/mailpit；SMTP / Web 端口等设置保留 */
export async function uninstallMailpit(): Promise<MailpitState> {
  await stopMailpit()
  for (let index = 0; index < 5; index++) {
    try {
      rmSync(mailpitDir, { recursive: true, force: true })
      break
    } catch (error) {
      // 进程刚被 taskkill，文件可能还被占用，稍等重试
      if (index === 4) throw error
      await sleep(300)
    }
  }
  return mailpitState()
}

/** 应用退出时回收 Mailpit 子进程 */
export function stopMailpitSync(): void {
  if (!running) return
  const pid = running.pid
  running = null
  try {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
  } catch {
    // 进程已退出
  }
}
