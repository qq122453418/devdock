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
 * 生成 composer.bat：用默认 PHP 版本执行 phar，并把 COMPOSER_HOME 指到数据目录。
 * 批处理内的提示保持英文，避免 cmd 默认代码页把中文显示成乱码。
 */
export function writeComposerWrapper(phpVersion: string): void {
  mkdirSync(composerDir, { recursive: true })
  const phpExe = join(versionDir('php', phpVersion), 'php.exe')
  const lines = [
    '@echo off',
    'setlocal',
    `set "COMPOSER_HOME=${escapeBatch(composerHome)}"`,
    `set "DEVDOCK_PHP=${escapeBatch(phpExe)}"`,
    'if not exist "%DEVDOCK_PHP%" (',
    '  echo [DevDock] PHP not found: %DEVDOCK_PHP%>&2',
    '  echo [DevDock] Install PHP in DevDock and set it as the default version.>&2',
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
    writeComposerWrapper(php)
  } finally {
    rmSync(temp, { force: true })
  }
}
