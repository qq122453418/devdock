import { execFileSync } from 'node:child_process'
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { dataDir, homeDir, tmpDir } from '../paths'
import { resolveActive, versionDir } from './runtime-manager'

/** Composer 固定安装在 bin/composer 下，与 PHP / MySQL 的全局入口放在一起 */
export const composerDir = join(homeDir, 'bin', 'composer')
export const composerPhar = join(composerDir, 'composer.phar')
export const composerBat = join(composerDir, 'composer.bat')
/** Composer 全局缓存目录（COMPOSER_HOME），随 DevDock 数据目录走 */
export const composerHome = join(dataDir, 'composer')

const DOWNLOAD_URL = 'https://getcomposer.org/download/latest-stable/composer.phar'
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

export function composerInstalled(): boolean {
  return existsSync(composerPhar)
}

/** 按包装脚本相同的顺序解析 PHP：COMPOSER_PHP → PATH 中的 php.exe → DevDock 默认版本 */
function resolveComposerPhp(): string {
  const explicit = process.env.COMPOSER_PHP?.trim()
  if (explicit) return existsSync(explicit) ? explicit : ''
  for (const entry of (process.env.PATH ?? '').split(';')) {
    const dir = entry.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    const candidate = join(dir, 'php.exe')
    if (existsSync(candidate)) return candidate
  }
  const active = resolveActive('php')
  return active ? join(versionDir('php', active), 'php.exe') : ''
}

let versionCache = { key: '', version: '' }

/**
 * 读取真实版本：用上面解析到的 PHP 执行 composer.phar --version。
 * 结果按 phar 修改时间与 PHP 路径缓存，避免每次打开设置都启动 PHP。
 */
export function composerVersion(): string {
  if (!composerInstalled()) return ''
  let mtime = 0
  try {
    mtime = statSync(composerPhar).mtimeMs
  } catch {
    return ''
  }
  const php = resolveComposerPhp()
  if (!php) return ''
  const key = `${mtime}|${php}`
  if (versionCache.key === key) return versionCache.version

  let version = ''
  try {
    const output = execFileSync(php, [composerPhar, '--version'], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      // Composer 会把 PHP 版本与 diagnose 提示写到 stderr；这里一并接住，避免开发终端出现无关输出
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const matched = output.match(/Composer version\s+([^\s]+)/i)
    if (matched) version = matched[1]
  } catch {
    // 解释器不可用时不阻塞设置面板，界面回退显示「已安装」
  }
  versionCache = { key, version }
  return version
}

/** 卸载 Composer：删除 phar 与包装脚本，保留 data/composer 里的全局缓存 */
export function uninstallComposer(): void {
  rmSync(composerDir, { recursive: true, force: true })
  versionCache = { key: '', version: '' }
}

/** 校验下载结果确实是 PHP 脚本，避免把错误页当成 phar 安装 */
function looksLikePhar(file: string): boolean {
  try {
    if (statSync(file).size < 100 * 1024) return false
    const fd = openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(64)
      const read = readSync(fd, buffer, 0, buffer.length, 0)
      return buffer.subarray(0, read).toString('utf8').includes('<?php')
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

/** 批处理里的 % 需要写成 %%，否则会被当成变量展开 */
function escapeBatch(value: string): string {
  return value.replace(/%/g, '%%')
}

/**
 * 生成 composer.bat：按「COMPOSER_PHP → 终端 PATH 中的 php → DevDock 默认 PHP」的顺序选择解释器。
 * 不把 Composer 绑死在默认版本上，项目在终端里切换 PHP 后 composer 会跟着用。
 * 批处理内的提示保持英文，避免 cmd 默认代码页把中文显示成乱码。
 */
export function writeComposerWrapper(phpVersion: string): void {
  mkdirSync(composerDir, { recursive: true })
  const phpExe = join(versionDir('php', phpVersion), 'php.exe')
  const lines = [
    '@echo off',
    'setlocal',
    `set "COMPOSER_HOME=${escapeBatch(composerHome)}"`,
    'if defined COMPOSER_PHP (',
    '  if exist "%COMPOSER_PHP%" (',
    '    "%COMPOSER_PHP%" "%~dp0composer.phar" %*',
    '    exit /b',
    '  )',
    '  echo [DevDock] COMPOSER_PHP is set but not found: %COMPOSER_PHP%>&2',
    '  exit /b 1',
    ')',
    'where php >nul 2>nul',
    'if not errorlevel 1 (',
    '  php "%~dp0composer.phar" %*',
    '  exit /b',
    ')',
    `set "DEVDOCK_PHP=${escapeBatch(phpExe)}"`,
    'if not exist "%DEVDOCK_PHP%" (',
    '  echo [DevDock] PHP not found in PATH or DevDock runtime: %DEVDOCK_PHP%>&2',
    '  echo [DevDock] Install PHP in DevDock or add php to PATH.>&2',
    '  exit /b 1',
    ')',
    '"%DEVDOCK_PHP%" "%~dp0composer.phar" %*',
    ''
  ]
  writeFileSync(composerBat, lines.join('\r\n'), 'utf8')
}

/** 已安装 Composer 且有默认 PHP 时，按当前默认 PHP 重写包装脚本 */
export function syncComposerWrapper(): void {
  if (!composerInstalled()) return
  const php = resolveActive('php')
  if (!php) return
  writeComposerWrapper(php)
}

/** 从 getcomposer.org 下载最新稳定版 phar；需要先装好 PHP */
export async function installComposer(): Promise<void> {
  const php = resolveActive('php')
  if (!php) throw new Error('还没有安装 PHP，Composer 需要 PHP 才能运行')
  mkdirSync(composerDir, { recursive: true })
  mkdirSync(composerHome, { recursive: true })
  mkdirSync(tmpDir, { recursive: true })

  const temp = join(tmpDir, `composer-${Date.now()}.phar`)
  try {
    const response = await fetch(DOWNLOAD_URL, {
      redirect: 'follow',
      headers: { 'User-Agent': USER_AGENT }
    })
    if (!response.ok || !response.body) {
      throw new Error(`下载 Composer 失败：HTTP ${response.status}`)
    }
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      createWriteStream(temp)
    )
    if (!looksLikePhar(temp)) throw new Error('下载 Composer 失败：文件内容不是有效的 composer.phar')
    renameSync(temp, composerPhar)
    versionCache = { key: '', version: '' }
    writeComposerWrapper(php)
  } finally {
    rmSync(temp, { force: true })
  }
}
