import { execFile } from 'node:child_process'
import { app } from 'electron'

const TASK_NAME = 'DevDock'
// 旧实现写注册表 Run 项；保留常量用于清理已升级用户的历史项
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'DevDock'

interface CmdResult {
  code: number
  stdout: string
  stderr: string
}

/** schtasks / reg 往管道写的是系统 ANSI 代码页（中文系统为 GBK），按 UTF-8 读会乱码 */
function decode(buf: Buffer): string {
  try {
    return new TextDecoder('gbk').decode(buf)
  } catch {
    return buf.toString('utf8')
  }
}

function run(file: string, args: string[]): Promise<CmdResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: 10_000, encoding: 'buffer' },
      (error, stdout, stderr) => {
        const code = error ? Number((error as { code?: unknown }).code) || 1 : 0
        resolve({ code, stdout: decode(stdout), stderr: decode(stderr) })
      }
    )
  })
}

export async function isAutoStartEnabled(): Promise<boolean> {
  const result = await run('schtasks', ['/Query', '/TN', TASK_NAME])
  return result.code === 0
}

/** portable 用启动器原路径；安装版用 exe；开发模式拼接 app 路径 */
export function autoStartCommand(): string {
  const portable = process.env.PORTABLE_EXECUTABLE_FILE
  if (portable) return `"${portable}"`
  if (app.isPackaged) return `"${process.execPath}"`
  return `"${process.execPath}" "${app.getAppPath()}"`
}

async function removeLegacyRun(): Promise<void> {
  // 值不存在时 reg 返回非 0，忽略即可；仍存在会让登录时重复拉起旧实例
  await run('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'])
}

async function legacyRunExists(): Promise<boolean> {
  const result = await run('reg', ['query', RUN_KEY, '/v', RUN_VALUE])
  return result.code === 0
}

/**
 * 与偏好保持同步：缺计划任务补建、关闭时删任务，并清掉旧版 Run 项。
 * 创建计划任务需要管理员权限，失败由调用方提示。
 */
export async function syncAutoStart(enabled: boolean): Promise<void> {
  if (enabled) {
    if (await isAutoStartEnabled()) await removeLegacyRun()
    else await setAutoStart(true)
    return
  }
  if (await isAutoStartEnabled()) await setAutoStart(false)
  else if (await legacyRunExists()) await removeLegacyRun()
}

export async function setAutoStart(enabled: boolean): Promise<void> {
  if (enabled) {
    // 登录触发的最高权限任务：开机静默提权启动，不弹 UAC
    const result = await run('schtasks', [
      '/Create',
      '/TN',
      TASK_NAME,
      '/TR',
      autoStartCommand(),
      '/SC',
      'ONLOGON',
      '/RL',
      'HIGHEST',
      '/F'
    ])
    if (result.code !== 0) {
      const detail = result.stderr.trim() || `schtasks 退出码 ${result.code}`
      const hint = /access is denied|拒绝访问/i.test(detail)
        ? '（创建计划任务需要管理员权限，请以管理员身份运行 DevDock 后重试）'
        : ''
      throw new Error(`写入开机自启计划任务失败：${detail}${hint}`)
    }
    await removeLegacyRun()
    return
  }
  if (await isAutoStartEnabled()) {
    const result = await run('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'])
    if (result.code !== 0) {
      throw new Error(
        `关闭开机自启失败：${result.stderr.trim() || `schtasks 退出码 ${result.code}`}`
      )
    }
  }
  await removeLegacyRun()
}