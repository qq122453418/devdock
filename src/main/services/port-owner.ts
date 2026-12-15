import { execFile } from 'node:child_process'
import { sep } from 'node:path'
import { runtimeDir } from '../paths'

export interface PortOwner {
  pid: number
  name: string
}

export interface PortOwnerInfo {
  port: number
  owner: PortOwner | null
  /** 系统关键进程或 DevDock 自身，不可结束 */
  protected: boolean
  /** protected 为 true 时的原因，直接展示给用户 */
  reason?: string
  /** 占用进程的可执行文件路径；无权限或查询失败时为空 */
  exePath?: string
  /** 释放端口的建议步骤，直接展示给用户 */
  hints: string[]
}

/** 结束进程时拒绝触碰的系统进程 */
const PROTECTED_NAMES = new Set([
  'system',
  'registry',
  'memcompression',
  'smss.exe',
  'csrss.exe',
  'wininit.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'svchost.exe'
])

function execFileOutput(exe: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/** 查询监听指定端口的进程 PID 与名称；查不到时返回 null，不阻塞启动流程 */
export async function findPortOwner(port: number): Promise<PortOwner | null> {
  try {
    const netstat = await execFileOutput('netstat', ['-ano'], 8000)
    const line = netstat
      .split(/\r?\n/)
      .find((item) => new RegExp(`:${port}\\s`).test(item) && /LISTENING/i.test(item))
    if (!line) return null
    const parts = line.trim().split(/\s+/)
    const pid = Number(parts[parts.length - 1])
    if (!Number.isInteger(pid) || pid <= 0) return null

    let name = ''
    try {
      const csv = await execFileOutput('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], 8000)
      const match = csv.match(/^"([^"]+)"/)
      if (match) name = match[1]
    } catch {
      // 拿不到进程名时只报 PID
    }
    return { pid, name }
  } catch {
    return null
  }
}

/** 读取进程的可执行文件路径；拿不到时返回空串（如无权限） */
export async function processPath(pid: number): Promise<string> {
  try {
    const command = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ExecutablePath`
    const output = await execFileOutput(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      8000
    )
    return output.trim()
  } catch {
    return ''
  }
}

const SELF_REASON = '这是 DevDock 自身进程'

/** 判断进程是否属于系统关键进程或 DevDock 自身 */
function protectionOf(owner: PortOwner, exePath: string): string {
  const name = owner.name.trim().toLowerCase()
  if (owner.pid <= 4 || PROTECTED_NAMES.has(name)) {
    return '这是 Windows 系统进程，结束它会影响系统，请按下面的建议释放端口'
  }
  if (owner.pid === process.pid) return SELF_REASON
  if (exePath && process.execPath && exePath.toLowerCase() === process.execPath.toLowerCase()) {
    return SELF_REASON
  }
  return ''
}

/**
 * 按占用者类型给出释放建议：系统进程只能靠停服务、DevDock 自身只能退出、
 * runtime 下的进程是上次退出残留可直接结束，其余程序交给用户判断。
 */
function releaseHints(owner: PortOwner, exePath: string, reason: string): string[] {
  if (reason === SELF_REASON) {
    return ['占用端口的是 DevDock 进程本身，请退出 DevDock 后重新打开']
  }
  if (reason) {
    return [
      '占用者是 Windows 系统进程，不要直接结束它',
      '常见原因是 IIS 或「World Wide Web 发布服务」（http.sys）在监听该端口',
      '在「服务」里停止 IIS 相关服务，或用管理员终端执行 net stop http / net stop w3svc 后重试'
    ]
  }
  const runtimePrefix = `${runtimeDir.toLowerCase()}${sep}`
  if (exePath.toLowerCase().startsWith(runtimePrefix)) {
    return [
      '这是 DevDock 管理的运行时进程，通常是上次退出残留',
      '可以点「结束占用进程」后重试启动'
    ]
  }
  return [
    '如果这是之前遗留的进程，点「结束占用进程」后重试启动',
    `如果 ${owner.name || '该程序'} 还要继续使用，请先在它自己的设置里换端口或退出它，再重试启动`
  ]
}

export async function inspectPort(port: number): Promise<PortOwnerInfo> {
  const owner = await findPortOwner(port)
  if (!owner) return { port, owner: null, protected: false, hints: [] }
  const exePath = await processPath(owner.pid)
  const reason = protectionOf(owner, exePath)
  return {
    port,
    owner,
    protected: Boolean(reason),
    reason: reason || undefined,
    exePath: exePath || undefined,
    hints: releaseHints(owner, exePath, reason)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 结束监听指定端口的进程，并在结束后校验端口确实释放。
 * 重新查询一次占用者，避免 PID 复用或端口已被别的程序接手。
 */
export async function killPortOwner(port: number, pid: number): Promise<PortOwnerInfo> {
  const current = await inspectPort(port)
  if (!current.owner) throw new Error(`端口 ${port} 已空闲，无需结束进程`)
  if (current.owner.pid !== pid) {
    throw new Error(`端口 ${port} 的占用进程已变化（当前 PID ${current.owner.pid}），请重新检测`)
  }
  if (current.protected) throw new Error(current.reason || `PID ${pid} 不允许结束`)

  try {
    await execFileOutput('taskkill', ['/PID', String(pid), '/T', '/F'], 8000)
  } catch (error) {
    throw new Error(`结束 ${current.owner.name || '进程'}（PID ${pid}）失败：${(error as Error).message}`)
  }

  for (let index = 0; index < 15; index++) {
    await sleep(200)
    const after = await findPortOwner(port)
    if (!after) return { port, owner: null, protected: false, hints: [] }
  }
  throw new Error(`进程已结束，但端口 ${port} 仍在监听，请重新检测`)
}
