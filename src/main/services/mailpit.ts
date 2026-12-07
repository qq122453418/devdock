import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import net from 'node:net'
import AdmZip from 'adm-zip'
import { homeDir, logsDir, tmpDir } from '../paths'
import { getSettings } from '../store'
import { findPortOwner } from './port-owner'
import type { MailpitState } from '../../shared/types'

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
      redirect: 'manual'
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

export async function installMailpit(): Promise<MailpitState> {
  if (mailpitInstalled()) return mailpitState()
  mkdirSync(mailpitDir, { recursive: true })
  const tag = await resolveLatestTag()
  const url = `https://github.com/axllent/mailpit/releases/download/${tag}/mailpit-windows-amd64.zip`
  const zip = join(tmpDir, `mailpit-${Date.now()}.zip`)
  mkdirSync(tmpDir, { recursive: true })
  try {
    const response = await fetch(url, { redirect: 'follow' })
    if (!response.ok) throw new Error(`下载 Mailpit 失败：HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length < 1024 * 1024) throw new Error(`下载的 Mailpit 包过小（${buffer.length} 字节）`)
    writeFileSync(zip, buffer)
    new AdmZip(zip).extractAllTo(mailpitDir, true)
    const exe = findExe(mailpitDir)
    if (!exe) throw new Error('解压后未找到 mailpit.exe')
    if (exe !== mailpitExe) {
      // 兼容压缩包内多一层目录：把找到的 exe 复制到固定位置
      copyFileSync(exe, mailpitExe)
    }
  } finally {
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
