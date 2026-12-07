import { execFile } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { configDir, homeDir, portable, tmpDir } from '../paths'
import {
  composerBat,
  composerInstalled,
  composerVersion,
  syncComposerWrapper,
  writeComposerWrapper
} from './composer'
import { ensureMysqlIni, myIniPath, phpIniPath, writePhpIni } from './config-generator'
import { listInstalled, resolveActive, versionDir } from './runtime-manager'
import { nodeVersionDir, resolveActiveNode } from './node-runtime'
import type { GlobalCommandInfo, GlobalCommandKind, GlobalCommandsState } from '../../shared/types'

/** 读取当前用户 PATH；输出 base64，避免编码问题 */
const READ_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
$raw = ''
if ($null -ne $key) {
  $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $key.Close()
}
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw)))
`

/** 读取系统 PATH（HKLM），用于判断用户 PATH 是否会被系统条目抢先 */
const READ_MACHINE_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment')
$raw = ''
if ($null -ne $key) {
  $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $key.Close()
}
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($raw)))
`

/**
 * 写回当前用户 PATH：保留原有的 REG_EXPAND_SZ / REG_SZ 类型，
 * 只改 Path 值，然后广播 WM_SETTINGCHANGE 让新开的程序看到变化。
 */
const WRITE_PATH_SCRIPT = `
$ErrorActionPreference = 'Stop'
$file = $env:DEVDOCK_ENV_PATH_FILE
$b64 = [IO.File]::ReadAllText($file).Trim()
$value = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
$root = [Microsoft.Win32.Registry]::CurrentUser
$key = $root.OpenSubKey('Environment', $true)
if ($null -eq $key) {
  $root.CreateSubKey('Environment') | Out-Null
  $key = $root.OpenSubKey('Environment', $true)
}
$kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
try {
  if ($key.GetValueKind('Path') -eq [Microsoft.Win32.RegistryValueKind]::String) {
    $kind = [Microsoft.Win32.RegistryValueKind]::String
  }
} catch {}
$key.SetValue('Path', $value, $kind)
$key.Close()
Add-Type -Namespace DevDockNative -Name Env -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
[UIntPtr]$result = [UIntPtr]::Zero
[DevDockNative.Env]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) | Out-Null
`

function runPowerShell(script: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20000, env: env ? { ...process.env, ...env } : process.env },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr?.toString().trim() || error.message))
        else resolve(stdout.toString())
      }
    )
  })
}

async function readUserPath(): Promise<string> {
  const output = (await runPowerShell(READ_PATH_SCRIPT)).trim()
  return output ? Buffer.from(output, 'base64').toString('utf8') : ''
}

async function readMachinePath(): Promise<string> {
  const output = (await runPowerShell(READ_MACHINE_PATH_SCRIPT)).trim()
  return output ? Buffer.from(output, 'base64').toString('utf8') : ''
}

async function writeUserPath(value: string): Promise<void> {
  mkdirSync(tmpDir, { recursive: true })
  const file = join(tmpDir, `env-path-${Date.now()}.b64`)
  writeFileSync(file, Buffer.from(value, 'utf8').toString('base64'), 'utf8')
  try {
    await runPowerShell(WRITE_PATH_SCRIPT, { DEVDOCK_ENV_PATH_FILE: file })
  } finally {
    try {
      unlinkSync(file)
    } catch {
      // 临时文件清理失败不影响结果
    }
  }
}

function timestamp(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 改动前把原始 PATH 备份到 config，便于人工恢复 */
function backupUserPath(value: string): void {
  try {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, `env-path.bak-${timestamp()}.txt`), value, 'utf8')
  } catch {
    // 备份失败不阻塞写入，但保留原始 PATH 仍然可用
  }
}

function normalizeEntry(entry: string): string {
  let text = entry.trim()
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1)
  return text.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

function pathEntries(value: string): string[] {
  return value ? value.split(';') : []
}

function pathHasEntry(value: string, entry: string): boolean {
  const target = normalizeEntry(entry)
  return pathEntries(value).some((item) => item.trim() && normalizeEntry(item) === target)
}

/** 合并 PATH：prepend 会先把目标入口去重再放到最前面；remove 只删目标入口 */
export function mergePathValue(
  current: string,
  entries: string[],
  mode: 'prepend' | 'remove'
): string {
  const targets = new Set(entries.map(normalizeEntry))
  const kept = current.split(';').filter((part) => part === '' || !targets.has(normalizeEntry(part)))
  if (mode === 'remove') return kept.join(';')
  const head = entries.map((item) => item.trim()).filter(Boolean)
  return [...head, ...kept.filter((part) => part.trim())].join(';')
}

export function commandEntry(kind: GlobalCommandKind): string {
  return join(homeDir, 'bin', kind)
}

function commandTarget(kind: GlobalCommandKind, version: string): string {
  if (kind === 'composer') return composerBat
  if (kind === 'node') return nodeVersionDir(version)
  return kind === 'php' ? versionDir('php', version) : join(versionDir('mysql', version), 'bin')
}

function label(kind: GlobalCommandKind): string {
  if (kind === 'php') return 'PHP'
  if (kind === 'mysql') return 'MySQL'
  if (kind === 'node') return 'Node'
  return 'Composer'
}

/** 只删除 DevDock 创建的 junction；真实目录不碰（Composer 目录里是安装文件，始终保留） */
function removeCommandLink(kind: GlobalCommandKind): void {
  if (kind === 'composer') return
  const entry = commandEntry(kind)
  let info
  try {
    info = lstatSync(entry)
  } catch {
    return
  }
  if (!info.isSymbolicLink()) return
  rmdirSync(entry)
}

function ensureCommandLink(kind: GlobalCommandKind, version: string): void {
  if (kind === 'composer') {
    writeComposerWrapper(version)
    return
  }
  const entry = commandEntry(kind)
  const target = commandTarget(kind, version)
  if (!existsSync(target)) throw new Error(`全局命令目标不存在：${target}`)
  mkdirSync(join(homeDir, 'bin'), { recursive: true })

  try {
    const info = lstatSync(entry)
    if (!info.isSymbolicLink()) {
      throw new Error(`入口目录 ${entry} 已存在且不是 DevDock 创建的链接，请先手动移除`)
    }
    if (normalizeEntry(readlinkSync(entry)) === normalizeEntry(target)) return
    rmdirSync(entry)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(target, entry, 'junction')
}

/**
 * 把 gen 配置同步到命令行可发现的路径：优先硬链接（内容实时一致），
 * 目标已存在且不是链接时退回复制，避免留下两份不同步的内容。
 */
function linkOrCopyFile(source: string, target: string): void {
  if (existsSync(target)) {
    try {
      if (statSync(target).nlink > 1) return
    } catch {
      // 读不到链接数时按普通文件处理
    }
    copyFileSync(source, target)
    return
  }
  try {
    linkSync(source, target)
  } catch {
    copyFileSync(source, target)
  }
}

/**
 * PHP 命令行默认在 php.exe 所在目录找 php.ini。
 * 优先把版本目录的 php.ini 硬链接到 gen 配置，配置改动会实时同步；
 * 硬链接不可用时退回复制。
 */
function syncPhpCliIni(version: string): void {
  const source = phpIniPath(version)
  if (!existsSync(source)) writePhpIni(version)
  linkOrCopyFile(source, join(versionDir('php', version), 'php.ini'))
}

/**
 * 每个已安装版本都同步一份 php.ini 到自己的版本目录：
 * CLI 不带 -c，只认 exe 同目录，与是否开启全局命令无关。
 */
function syncAllPhpCliInis(): void {
  for (const version of listInstalled('php')) {
    try {
      syncPhpCliIni(version)
    } catch {
      // 单个版本同步失败不影响其他版本与启动流程
    }
  }
}

/**
 * MySQL 客户端按 basedir 找 my.ini：直接跑版本目录的 exe 时 basedir 是版本目录，
 * 经 bin/mysql junction 调用时 basedir 是 bin。两处都放，CLI 都能读到 [client] 端口。
 */
function syncMysqlCliIni(version: string): void {
  const source = myIniPath(version)
  if (!existsSync(source)) ensureMysqlIni(version)
  linkOrCopyFile(source, join(versionDir('mysql', version), 'my.ini'))
}

/** bin/my.ini 跟随默认 MySQL 版本，切换默认版本后重建链接 */
function syncMysqlDefaultCliIni(version: string): void {
  const target = join(homeDir, 'bin', 'my.ini')
  if (!version) {
    try {
      if (existsSync(target) && statSync(target).nlink > 1) unlinkSync(target)
    } catch {
      // 没有默认版本时清理失败不影响启动
    }
    return
  }
  const source = myIniPath(version)
  if (!existsSync(source)) ensureMysqlIni(version)
  mkdirSync(join(homeDir, 'bin'), { recursive: true })
  if (existsSync(target)) {
    try {
      if (statSync(target).ino !== 0 && statSync(target).ino === statSync(source).ino) return
    } catch {
      // 读不到 inode 时按需要重建处理
    }
    // 先断开旧链接再建，避免写入时连带改到上一个版本的目标文件
    unlinkSync(target)
  }
  try {
    linkSync(source, target)
  } catch {
    copyFileSync(source, target)
  }
}

function syncAllMysqlCliInis(): void {
  for (const version of listInstalled('mysql')) {
    try {
      syncMysqlCliIni(version)
    } catch {
      // 单个版本同步失败不影响其他版本与启动流程
    }
  }
  try {
    syncMysqlDefaultCliIni(resolveActive('mysql'))
  } catch {
    // bin/my.ini 重建失败不阻塞启动
  }
}

function expandEntry(entry: string): string {
  const text = entry.trim().replace(/^"|"$/g, '')
  return text.replace(/%([^%]+)%/g, (match, name: string) => process.env[name] ?? match)
}

const COMMAND_EXECUTABLES: Record<GlobalCommandKind, string[]> = {
  php: ['php.exe'],
  mysql: ['mysql.exe'],
  node: ['node.exe', 'npm.cmd'],
  // Composer 官方 Windows 包里有 bat / cmd / exe 三种形式
  composer: ['composer.bat', 'composer.cmd', 'composer.exe']
}

function findConflicts(pathValue: string, kind: GlobalCommandKind): string[] {
  const executables = COMMAND_EXECUTABLES[kind]
  const ours = normalizeEntry(commandEntry(kind))
  const found = new Set<string>()
  for (const entry of pathEntries(pathValue)) {
    if (!entry.trim() || normalizeEntry(entry) === ours) continue
    const dir = expandEntry(entry)
    try {
      if (executables.some((exe) => existsSync(join(dir, exe)))) found.add(dir)
    } catch {
      // 无法访问的 PATH 条目跳过
    }
  }
  return [...found]
}

function commandInfo(pathValue: string, kind: GlobalCommandKind, machinePathValue = ''): GlobalCommandInfo {
  const base = {
    kind,
    label: label(kind),
    enabled: pathHasEntry(pathValue, commandEntry(kind)),
    entry: commandEntry(kind),
    conflicts: findConflicts(pathValue, kind),
    systemConflicts: machinePathValue ? findConflicts(machinePathValue, kind) : []
  }
  if (kind === 'composer') {
    const installed = composerInstalled()
    return {
      ...base,
      installed,
      available: installed && Boolean(resolveActive('php')),
      version: installed ? composerVersion() || '已安装' : '',
      target: composerBat
    }
  }
  if (kind === 'node') {
    const nodeVersion = resolveActiveNode()
    return {
      ...base,
      available: Boolean(nodeVersion),
      version: nodeVersion,
      target: nodeVersion ? nodeVersionDir(nodeVersion) : ''
    }
  }
  const version = resolveActive(kind)
  return {
    ...base,
    available: Boolean(version),
    version,
    target: version ? commandTarget(kind, version) : ''
  }
}

/** Node 不在服务卡片里，单独读一次 PATH 返回其入口状态 */
export async function nodeCommandInfo(): Promise<GlobalCommandInfo> {
  let pathValue = ''
  let machinePath = ''
  try {
    pathValue = await readUserPath()
  } catch {
    pathValue = ''
  }
  try {
    machinePath = await readMachinePath()
  } catch {
    machinePath = ''
  }
  return commandInfo(pathValue, 'node', machinePath)
}

export async function globalCommandsState(): Promise<GlobalCommandsState> {
  let pathValue = ''
  let machinePath = ''
  let error = ''
  try {
    pathValue = await readUserPath()
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  try {
    machinePath = await readMachinePath()
  } catch {
    machinePath = ''
  }
  return {
    commands: [
      commandInfo(pathValue, 'php', machinePath),
      commandInfo(pathValue, 'mysql', machinePath),
      commandInfo(pathValue, 'composer', machinePath)
    ],
    portable,
    error: error || undefined
  }
}

/** 开启 / 关闭全局命令：只增删当前用户 PATH 中 DevDock 的入口 */
export async function setGlobalCommand(
  kind: GlobalCommandKind,
  enabled: boolean
): Promise<GlobalCommandsState> {
  if (kind !== 'php' && kind !== 'mysql' && kind !== 'node' && kind !== 'composer') {
    throw new Error('未知命令类型')
  }
  const current = await readUserPath()
  backupUserPath(current)
  const entry = commandEntry(kind)

  if (enabled) {
    if (kind === 'composer') {
      if (!composerInstalled()) throw new Error('还没有安装 Composer，安装后再开启全局命令')
      const php = resolveActive('php')
      if (!php) throw new Error('Composer 需要 PHP，请先安装并设置默认 PHP 版本')
      ensureCommandLink('composer', php)
    } else {
      const version = kind === 'node' ? resolveActiveNode() : resolveActive(kind)
      if (!version) throw new Error(`还没有安装 ${label(kind)}，安装后再开启全局命令`)
      ensureCommandLink(kind, version)
      if (kind === 'php') syncAllPhpCliInis()
      if (kind === 'mysql') syncAllMysqlCliInis()
    }
    const next = mergePathValue(current, [entry], 'prepend')
    if (next !== current) await writeUserPath(next)
  } else {
    const next = mergePathValue(current, [entry], 'remove')
    if (next !== current) await writeUserPath(next)
    if (kind !== 'composer') {
      try {
        removeCommandLink(kind)
      } catch {
        // 非 DevDock 创建的入口目录保留，交给用户处理
      }
    }
  }
  return globalCommandsState()
}

/**
 * 启动 / 切换默认版本 / 安装 / 删除版本后维护入口：
 * PATH 里已启用的服务重新指向当前默认版本；PHP / MySQL 所有已安装版本同步命令行配置。
 */
export async function syncGlobalCommands(): Promise<void> {
  // 先补齐各版本配置，PATH 读取失败也要执行
  syncAllPhpCliInis()
  syncAllMysqlCliInis()
  let pathValue = ''
  try {
    pathValue = await readUserPath()
  } catch {
    return
  }
  for (const kind of ['php', 'mysql', 'node'] as const) {
    if (!pathHasEntry(pathValue, commandEntry(kind))) {
      try {
        removeCommandLink(kind)
      } catch {
        // 忽略非 DevDock 目录
      }
      continue
    }
    const version = kind === 'node' ? resolveActiveNode() : resolveActive(kind)
    if (!version) {
      try {
        removeCommandLink(kind)
      } catch {
        // 没有可用版本时只清理入口，PATH 保留给用户自行处理
      }
      continue
    }
    try {
      ensureCommandLink(kind, version)
    } catch {
      // 启动时修复失败不阻塞应用；设置面板会显示实际状态
    }
  }
  // Composer 没有版本目录，PATH 已启用时按当前默认 PHP 重写包装脚本
  if (pathHasEntry(pathValue, commandEntry('composer'))) {
    try {
      syncComposerWrapper()
    } catch {
      // 同上，失败留给设置面板提示
    }
  }
}
