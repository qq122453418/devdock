import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { configDir, dataDir, homeDir, tmpDir } from '../paths'
import type { CertState } from '../../shared/types'

/** mkcert 可执行文件固定在 bin/mkcert 下，与 PHP / MySQL / Composer 的全局入口放在一起 */
export const mkcertDir = join(homeDir, 'bin', 'mkcert')
export const mkcertExe = join(mkcertDir, 'mkcert.exe')
/** 根证书目录（mkcert 的 CAROOT），放在 data 下随 DevDock 数据目录走 */
export const mkcertCaRoot = join(dataDir, 'mkcert')

const DOWNLOAD_URL =
  'https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-windows-amd64.exe'
/** 至少要有 1MB，避免把错误页当成 exe 落盘 */
const MIN_EXE_BYTES = 1024 * 1024

function execOutput(exe: string, args: string[], timeout = 15000): string {
  const result = spawnSync(exe, args, { windowsHide: true, encoding: 'latin1', timeout })
  if (result.error) throw new Error(`${exe} 执行失败：${result.error.message}`)
  return `${result.stdout || ''}${result.stderr || ''}`
}

/** 读取 Windows 根证书存储，查找 mkcert 生成的 CA；不受理系统进程，只读 */
function rootStoreHasMkcert(): boolean {
  try {
    return /mkcert/i.test(execOutput('certutil', ['-store', 'Root'], 20000))
  } catch {
    return false
  }
}

export function mkcertVersion(): string {
  if (!existsSync(mkcertExe)) return ''
  try {
    return execOutput(mkcertExe, ['-version'], 8000).trim().split(/\r?\n/)[0] ?? ''
  } catch {
    return ''
  }
}

export function certState(): CertState {
  const installed = existsSync(mkcertExe)
  const caReady = existsSync(join(mkcertCaRoot, 'rootCA.pem'))
  return {
    installed,
    caReady,
    trusted: installed && caReady && rootStoreHasMkcert(),
    version: mkcertVersion(),
    caRoot: mkcertCaRoot
  }
}

/** 下载 mkcert.exe；已存在时直接返回当前状态 */
export async function installMkcert(): Promise<CertState> {
  if (existsSync(mkcertExe)) return certState()
  mkdirSync(mkcertDir, { recursive: true })
  const tmp = join(mkcertDir, 'mkcert.exe.tmp')
  try {
    const response = await fetch(DOWNLOAD_URL, { redirect: 'follow' })
    if (!response.ok) throw new Error(`下载 mkcert 失败：HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length < MIN_EXE_BYTES) throw new Error(`下载的 mkcert 文件过小（${buffer.length} 字节）`)
    if (buffer[0] !== 0x4d || buffer[1] !== 0x5a) throw new Error('下载内容不是 Windows 可执行文件')
    writeFileSync(tmp, buffer)
    const size = statSync(tmp).size
    if (size < MIN_EXE_BYTES) throw new Error(`mkcert.exe 大小异常（${size} 字节）`)
    rmSync(mkcertExe, { force: true })
    renameSync(tmp, mkcertExe)
    if (!existsSync(mkcertExe)) throw new Error('mkcert.exe 落位失败')
  } finally {
    rmSync(tmp, { force: true })
  }
  return certState()
}

/**
 * 信任根证书：mkcert -install 会写 Windows 根证书存储，必须提权。
 * 用 cmd 包装 CAROOT 后以 RunAs 启动，用户在 UAC 处确认；取消时返回失败原因。
 */
export function trustMkcertCa(): CertState {
  if (!existsSync(mkcertExe)) throw new Error('尚未安装 mkcert，请先下载')
  mkdirSync(mkcertCaRoot, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })
  const script = join(tmpDir, 'install-mkcert-ca.cmd')
  writeFileSync(
    script,
    `@echo off\r\nset "CAROOT=${mkcertCaRoot}"\r\n"${mkcertExe}" -install\r\nexit /b %errorlevel%\r\n`,
    'utf8'
  )

  const command = [
    "$p = Start-Process -FilePath $env:ComSpec",
    `-ArgumentList '/c','"${script}"'`,
    '-Verb RunAs -Wait -PassThru;',
    'exit $p.ExitCode'
  ].join(' ')
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', command], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 120000
  })
  const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
  if (result.error) throw new Error(`信任根证书失败：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`信任根证书失败：${detail || `退出码 ${result.status}（可能需要管理员权限）`}`)
  }
  const next = certState()
  if (!next.trusted) throw new Error('根证书未出现在 Windows 受信任存储中，请重试或手动执行 mkcert -install')
  return next
}

/** 站点的域名列表：主域名 + 本机别名，保证 localhost / 127.0.0.1 也受信任 */
export function certDomains(domains: string[]): string[] {
  const all = [...domains, 'localhost', '127.0.0.1', '::1'].map((item) => item.trim()).filter(Boolean)
  return [...new Set(all)]
}

/** 用 DevDock 管理的 CA 签发站点证书；mkcert 未安装时返回 false，由调用方回退 openssl */
export function issueWithMkcert(domains: string[], certPath: string, keyPath: string): boolean {
  if (!existsSync(mkcertExe)) return false
  mkdirSync(configDir, { recursive: true })
  const result = spawnSync(
    mkcertExe,
    ['-cert-file', certPath, '-key-file', keyPath, ...certDomains(domains)],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, CAROOT: mkcertCaRoot }
    }
  )
  if (result.status !== 0 || !existsSync(certPath) || !existsSync(keyPath)) {
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim()
    throw new Error(`mkcert 签发证书失败：${detail || `退出码 ${result.status}`}`)
  }
  return true
}
