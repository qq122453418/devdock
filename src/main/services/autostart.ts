import { execFile } from 'node:child_process'
import { app } from 'electron'

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const VALUE_NAME = 'DevDock'

interface RegResult {
  code: number
  stdout: string
  stderr: string
}

function reg(args: string[]): Promise<RegResult> {
  return new Promise((resolve) => {
    execFile(
      'reg',
      args,
      { windowsHide: true, timeout: 10_000, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error ? Number((error as { code?: unknown }).code) || 1 : 0
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })
}

export async function isAutoStartEnabled(): Promise<boolean> {
  const result = await reg(['query', RUN_KEY, '/v', VALUE_NAME])
  return result.code === 0
}

/** portable 用启动器原路径；安装版用 exe；开发模式拼接 app 路径 */
export function autoStartCommand(): string {
  const portable = process.env.PORTABLE_EXECUTABLE_FILE
  if (portable) return `"${portable}"`
  if (app.isPackaged) return `"${process.execPath}"`
  // 开发模式：reg 的 /d 值里多段引号会被截断，这里用不带引号的形式（开发路径通常无空格）
  return `${process.execPath} ${app.getAppPath()}`
}

export async function setAutoStart(enabled: boolean): Promise<void> {
  if (enabled) {
    const result = await reg([
      'add',
      RUN_KEY,
      '/v',
      VALUE_NAME,
      '/t',
      'REG_SZ',
      '/d',
      autoStartCommand(),
      '/f'
    ])
    if (result.code !== 0) {
      throw new Error(`写入开机自启失败：${result.stderr.trim() || `reg 退出码 ${result.code}`}`)
    }
    return
  }
  const result = await reg(['delete', RUN_KEY, '/v', VALUE_NAME, '/f'])
  // 值本来就不存在也视为关闭成功
  if (result.code !== 0 && !/unable to find|找不到|没有找到/i.test(result.stderr)) {
    throw new Error(`关闭开机自启失败：${result.stderr.trim() || `reg 退出码 ${result.code}`}`)
  }
}
