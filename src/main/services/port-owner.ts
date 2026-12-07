import { execFile } from 'node:child_process'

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

/** 判断进程是否属于系统关键进程或 DevDock 自身 */
async function protectionOf(owner: PortOwner): Promise<string> {
  const name = owner.name.trim().toLowerCase()
  if (owner.pid <= 4 || PROTECTED_NAMES.has(name)) {
    return '这是 Windows 系统进程，结束它会影响系统，请改用其他端口或停止对应的系统 / 第三方服务'
  }
  if (owner.pid === process.pid) return '这是 DevDock 自身进程'
  const path = (await processPath(owner.pid)).toLowerCase()
  if (path && process.execPath && path === process.execPath.toLowerCase()) {
    return '这是 DevDock 自身进程'
  }
  return ''
}

export async function inspectPort(port: number): Promise<PortOwnerInfo> {
  const owner = await findPortOwner(port)
  if (!owner) return { port, owner: null, protected: false }
  const reason = await protectionOf(owner)
  return { port, owner, protected: Boolean(reason), reason: reason || undefined }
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
    if (!after) return { port, owner: null, protected: false }
  }
  throw new Error(`进程已结束，但端口 ${port} 仍在监听，请重新检测`)
}
