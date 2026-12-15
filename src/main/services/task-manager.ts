import { spawn, execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import type { WriteStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  getGlobalTasks,
  getSettings,
  getSiteTasks,
  getTaskScripts,
  setGlobalTasks,
  setSiteTasks,
  setTaskScripts
} from '../store'
import { resolveActive, versionDir } from './runtime-manager'
import { nodeVersionDir, resolveActiveNode } from './node-runtime'
import { phpIniPath } from './config-generator'
import { readTail } from './process-manager'
import { globalTasksLogDir, siteTasksLogDir, tasksDataDir } from '../paths'
import { cronError, nextCronAt } from '../../shared/cron'
import {
  isAbsoluteTaskDir,
  normalizeTaskCommand,
  normalizeTaskScript,
  splitCommandLine,
  taskDefaultName
} from '../../shared/site-task'
import type {
  GlobalTaskConfig,
  GlobalTaskInput,
  GlobalTaskRuntime,
  GlobalTasksState,
  SiteConfig,
  SiteTaskConfig,
  SiteTaskInput,
  SiteTaskRunner,
  SiteTaskRuntime,
  SiteTasksState,
  TaskScriptConfig,
  TaskScriptInput
} from '../../shared/types'

const LOG_MAX_BYTES = 10 * 1024 * 1024
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const RESTART_DELAYS = [1000, 2000, 5000, 10000, 30000, 60000]

interface TaskMeta {
  lastRunAt?: number
  lastExitCode?: number
  lastError?: string
  restarts: number
}

interface QueueEntry {
  child: ChildProcess
  pid: number
  startedAt: number
  stopping: boolean
  stream: WriteStream
  stableTimer?: ReturnType<typeof setTimeout>
}

interface CronEntry {
  child: ChildProcess
  pid: number
  startedAt: number
}

interface PidRecord {
  pid: number
  exe: string
  startedAt: number
}

const queues = new Map<string, QueueEntry>()
const cronRuns = new Map<string, CronEntry>()
const restartTimers = new Map<string, ReturnType<typeof setTimeout>>()
const nextRuns = new Map<string, number>()
const metas = new Map<string, TaskMeta>()

let scheduler: ReturnType<typeof setInterval> | null = null
let shuttingDown = false

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function stamp(at = Date.now()): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function ensureMeta(taskId: string): TaskMeta {
  let meta = metas.get(taskId)
  if (!meta) {
    meta = { restarts: 0 }
    metas.set(taskId, meta)
  }
  return meta
}

function taskLogFile(taskId: string, global: boolean): string {
  return join(global ? globalTasksLogDir : siteTasksLogDir, `${taskId}.log`)
}

/** 按任务所在域选日志目录；调用时任务必须还存在（删除前先算好文件路径） */
function taskLogDirOf(taskId: string): string {
  return findGlobalTask(taskId) ? globalTasksLogDir : siteTasksLogDir
}

function pidFilePath(taskId: string): string {
  return join(tasksDataDir, `${taskId}.json`)
}

/** 日志超过 10MB 时轮转为 .1；文件被占用导致失败时忽略，下次再试 */
function rotateLog(file: string): void {
  try {
    if (!existsSync(file) || statSync(file).size < LOG_MAX_BYTES) return
    const backup = `${file}.1`
    if (existsSync(backup)) unlinkSync(backup)
    renameSync(file, backup)
  } catch {
    // 轮转失败不影响继续追加
  }
}

function appendLog(taskId: string, text: string): void {
  try {
    const dir = taskLogDirOf(taskId)
    mkdirSync(dir, { recursive: true })
    const file = taskLogFile(taskId, dir === globalTasksLogDir)
    rotateLog(file)
    appendFileSync(file, `${text}\n`, 'utf8')
  } catch {
    // 日志写失败不阻塞任务
  }
}

function openTaskLog(taskId: string): WriteStream {
  const dir = taskLogDirOf(taskId)
  mkdirSync(dir, { recursive: true })
  const file = taskLogFile(taskId, dir === globalTasksLogDir)
  rotateLog(file)
  const stream = createWriteStream(file, { flags: 'a' })
  // 磁盘满 / 权限变化时不要让日志流把主进程带崩
  stream.on('error', () => undefined)
  return stream
}

function removeFile(file: string): void {
  try {
    unlinkSync(file)
  } catch {
    // 文件不存在时忽略
  }
}

function removeTaskFiles(taskId: string, global: boolean): void {
  const file = taskLogFile(taskId, global)
  removeFile(file)
  removeFile(`${file}.1`)
  removeFile(pidFilePath(taskId))
}

function writePidFile(taskId: string, record: PidRecord): void {
  try {
    mkdirSync(tasksDataDir, { recursive: true })
    writeFileSync(pidFilePath(taskId), JSON.stringify(record), 'utf8')
  } catch {
    // pid 文件只用于崩溃后清理，写失败不影响运行
  }
}

function readPidFile(taskId: string): PidRecord | null {
  try {
    const raw = JSON.parse(readFileSync(pidFilePath(taskId), 'utf8')) as Partial<PidRecord>
    const pid = Number(raw.pid)
    if (!Number.isInteger(pid) || pid <= 0) return null
    return {
      pid,
      exe: typeof raw.exe === 'string' ? raw.exe : '',
      startedAt: Number(raw.startedAt) || 0
    }
  } catch {
    return null
  }
}

function execFileText(exe: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { timeout, windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/** 结束进程树；进程已退出或没有权限时也按完成处理 */
function killTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }, () => {
      resolve()
    })
  })
}

/** 查询进程可执行文件与创建时间（Windows FILETIME），用于确认 pid 没有被复用 */
async function processInfo(pid: number): Promise<{ exe: string; createdFileTime: number } | null> {
  try {
    const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { "$($p.ExecutablePath)|$($p.CreationDate.ToFileTimeUtc())" }`
    const output = await execFileText(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      8000
    )
    const text = output.trim()
    if (!text) return null
    const index = text.lastIndexOf('|')
    if (index < 0) return null
    const exe = text.slice(0, index).trim()
    const createdFileTime = Number(text.slice(index + 1).trim())
    if (!exe || !Number.isFinite(createdFileTime)) return null
    return { exe, createdFileTime }
  } catch {
    return null
  }
}

function fileTimeOf(epochMs: number): number {
  return (epochMs + 11644473600000) * 10000
}

/** 任务二选一：站点任务（挂在站点下）与全局任务（自带执行目录） */
type AnyTask = SiteTaskConfig | GlobalTaskConfig

function isGlobalTask(task: AnyTask): task is GlobalTaskConfig {
  return 'cwd' in task
}

function findSiteTask(id: string): SiteTaskConfig | undefined {
  return getSiteTasks().find((task) => task.id === id)
}

function findGlobalTask(id: string): GlobalTaskConfig | undefined {
  return getGlobalTasks().find((task) => task.id === id)
}

/** 运行态按任务 id 定位，两个域共用一套队列 / 调度，id 全局唯一 */
function findTask(id: string): AnyTask | undefined {
  return findSiteTask(id) ?? findGlobalTask(id)
}

function findSite(siteId: string): SiteConfig | undefined {
  return getSettings().sites.find((site) => site.id === siteId)
}

function findScript(id: string): TaskScriptConfig | undefined {
  return getTaskScripts().find((script) => script.id === id)
}

/**
 * 解析任务实际执行内容：
 * - 未引用脚本：用任务自己的 runner 与 command；
 * - 引用脚本：执行器取脚本，命令取任务覆盖值（非空）或脚本最新命令（空）。
 * 脚本已被删除时报错，不静默执行空命令。
 */
function resolveTaskUse(task: AnyTask): { runner: SiteTaskRunner; command: string } {
  if (!task.scriptId) return { runner: task.runner, command: task.command }
  const script = findScript(task.scriptId)
  if (!script) throw new Error('引用的脚本不存在，请编辑任务重新选择脚本')
  return { runner: script.runner, command: task.command || script.command }
}

/** 任务实际使用的执行器；脚本缺失时退回任务自身字段，用于停进程等清理路径 */
function effectiveRunner(task: AnyTask): SiteTaskRunner {
  if (!task.scriptId) return task.runner
  return findScript(task.scriptId)?.runner ?? task.runner
}

interface RunSpec {
  exe: string
  args: string[]
  cwd: string
  version: string
  /** 实际执行的命令文本（脚本引用已解析），用于日志 */
  command: string
}

/** 全局任务的执行目录：必须是绝对路径且存在，执行前再校验一次 */
function ensureGlobalCwd(cwd: string): string {
  if (!isAbsoluteTaskDir(cwd)) throw new Error(`执行目录必须是绝对路径：${cwd}`)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`执行目录不存在：${cwd}`)
  return cwd
}

/**
 * 按任务的执行器拼出可执行文件与参数：
 * - php：站点 PHP 版本（空则默认 PHP）的 php.exe，存在 gen ini 时加 -c；
 * - node：站点绑定的 Node 版本（空则默认 Node）的 node.exe；
 * - 全局任务不读站点字段，直接用默认 PHP / 默认 Node。
 * 两者都只拆分参数，不经过 shell；工作目录为站点项目目录或全局任务的 cwd。
 */
function taskSpec(task: AnyTask): RunSpec {
  const global = isGlobalTask(task)
  let cwd: string
  let nodeVersion: string
  let phpVersion: string
  if (isGlobalTask(task)) {
    cwd = ensureGlobalCwd(task.cwd)
    nodeVersion = resolveActiveNode()
    phpVersion = resolveActive('php')
  } else {
    const site = findSite(task.siteId)
    if (!site) throw new Error('站点不存在或已被删除')
    cwd = site.projectDir
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      throw new Error(`项目目录不存在：${cwd}`)
    }
    nodeVersion = site.nodeVersion || resolveActiveNode()
    phpVersion = site.phpVersion || resolveActive('php')
  }
  const use = resolveTaskUse(task)
  const userArgs = splitCommandLine(use.command)
  if (!userArgs.length) throw new Error('任务命令为空')

  if (use.runner === 'node') {
    if (!nodeVersion) {
      throw new Error(
        global ? '没有可用的 Node，请先安装 Node' : '没有可用的 Node，请先安装 Node 或在站点里绑定版本'
      )
    }
    const exe = join(nodeVersionDir(nodeVersion), 'node.exe')
    if (!existsSync(exe)) throw new Error(`Node ${nodeVersion} 未安装或缺少 node.exe`)
    return { exe, args: userArgs, cwd, version: nodeVersion, command: use.command }
  }

  if (!phpVersion) {
    throw new Error(
      global ? '没有可用的 PHP，请先安装 PHP' : '没有可用的 PHP，请先安装 PHP 或在站点里选择版本'
    )
  }
  const exe = join(versionDir('php', phpVersion), 'php.exe')
  if (!existsSync(exe)) throw new Error(`PHP ${phpVersion} 未安装或缺少 php.exe`)
  const ini = phpIniPath(phpVersion)
  const args = existsSync(ini) ? ['-c', ini, ...userArgs] : userArgs
  return { exe, args, cwd, version: phpVersion, command: use.command }
}

function safeNextRun(task: AnyTask, from: number): number | undefined {
  try {
    return nextCronAt(task.cron, from)
  } catch (error) {
    ensureMeta(task.id).lastError = error instanceof Error ? error.message : String(error)
    return undefined
  }
}

/** 站点任务与全局任务共用的运行态字段，差异字段由调用方补 */
type RuntimeCore = Omit<SiteTaskRuntime, 'siteId'>

function buildRuntimeCore(task: AnyTask): RuntimeCore {
  const meta = ensureMeta(task.id)
  const queue = queues.get(task.id)
  const cron = cronRuns.get(task.id)
  let lastError = meta.lastError
  if (task.kind === 'cron' && task.enabled) {
    const invalid = cronError(task.cron)
    if (invalid) lastError = invalid
  }
  if (task.kind === 'cron' && task.enabled && !nextRuns.has(task.id)) {
    const next = safeNextRun(task, Date.now())
    if (next) nextRuns.set(task.id, next)
  }
  const running =
    task.kind === 'queue'
      ? Boolean(queue && !queue.stopping && queue.pid > 0)
      : Boolean(cron)
  return {
    taskId: task.id,
    kind: task.kind,
    running,
    pid: task.kind === 'queue' ? queue?.pid : cron?.pid,
    startedAt: task.kind === 'queue' ? queue?.startedAt : cron?.startedAt,
    nextRunAt: task.kind === 'cron' && task.enabled ? nextRuns.get(task.id) : undefined,
    lastRunAt: meta.lastRunAt,
    lastExitCode: meta.lastExitCode,
    lastError: lastError || undefined,
    restarts: task.kind === 'queue' ? meta.restarts : 0,
    logFile: taskLogFile(task.id, isGlobalTask(task))
  }
}

function buildRuntime(task: SiteTaskConfig): SiteTaskRuntime {
  return { ...buildRuntimeCore(task), siteId: task.siteId }
}

function buildGlobalRuntime(task: GlobalTaskConfig): GlobalTaskRuntime {
  return { ...buildRuntimeCore(task), cwd: task.cwd }
}

export function taskState(siteId?: string): SiteTasksState {
  const tasks = getSiteTasks()
    .filter((task) => !siteId || task.siteId === siteId)
    .sort((a, b) => a.createdAt - b.createdAt)
  const scripts = [...getTaskScripts()].sort((a, b) => a.createdAt - b.createdAt)
  return { tasks, runtimes: tasks.map(buildRuntime), scripts }
}

export function globalTaskState(): GlobalTasksState {
  const tasks = [...getGlobalTasks()].sort((a, b) => a.createdAt - b.createdAt)
  const scripts = [...getTaskScripts()].sort((a, b) => a.createdAt - b.createdAt)
  return { tasks, runtimes: tasks.map(buildGlobalRuntime), scripts }
}

export function validateTaskInput(input: SiteTaskInput): {
  siteId: string
  kind: SiteTaskConfig['kind']
  runner: SiteTaskRunner
  scriptId: string
  name: string
  command: string
  cron: string
} {
  const kind = input.kind === 'cron' || input.kind === 'queue' ? input.kind : null
  if (!kind) throw new Error('任务类型只能是 cron 或 queue')
  let runner: SiteTaskRunner = input.runner === 'node' ? 'node' : 'php'
  const siteId = typeof input.siteId === 'string' ? input.siteId.trim() : ''
  if (!siteId || !findSite(siteId)) throw new Error('站点不存在或已被删除')
  const scriptId = typeof input.scriptId === 'string' ? input.scriptId.trim() : ''
  let command = ''
  if (scriptId) {
    const script = findScript(scriptId)
    if (!script) throw new Error('引用的脚本不存在，请重新选择脚本')
    runner = script.runner
    const override = typeof input.command === 'string' ? input.command.trim() : ''
    if (override) {
      command = normalizeTaskCommand(override)
      if (!command) throw new Error('覆盖命令不能包含换行或空字符（最多 2000 字符）')
    }
  } else {
    command = normalizeTaskCommand(input.command)
    if (!command) throw new Error('任务命令不能为空，且不能包含换行或空字符（最多 2000 字符）')
  }
  const rawName = typeof input.name === 'string' ? input.name.trim() : ''
  if (rawName.length > 40) throw new Error('任务名称最多 40 个字符')
  const name = rawName || taskDefaultName(kind)
  let cron = ''
  if (kind === 'cron') {
    cron = typeof input.cron === 'string' ? input.cron.trim() : ''
    const invalid = cronError(cron)
    if (invalid) throw new Error(`cron 表达式无效：${invalid}`)
  }
  const duplicate = getSiteTasks().find(
    (task) => task.siteId === siteId && task.name === name && task.id !== input.id
  )
  if (duplicate) throw new Error(`站点下已有同名任务「${name}」`)
  return { siteId, kind, runner, scriptId, name, command, cron }
}

export async function saveTask(input: SiteTaskInput): Promise<SiteTasksState> {
  const { siteId, kind, runner, scriptId, name, command, cron } = validateTaskInput(input)
  const tasks = getSiteTasks()
  const existing = input.id ? tasks.find((task) => task.id === input.id) : undefined
  if (input.id && !existing) throw new Error(`任务不存在：${input.id}`)

  const now = Date.now()
  const task: SiteTaskConfig = {
    id: existing?.id ?? randomUUID(),
    siteId,
    kind,
    runner,
    scriptId,
    name,
    command,
    cron: kind === 'cron' ? cron : '',
    enabled: kind === 'cron' ? input.enabled !== false : false,
    autoStart: kind === 'queue' ? input.autoStart !== false : false,
    autoRestart: kind === 'queue' ? input.autoRestart !== false : false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }

  const next = existing ? tasks.map((item) => (item.id === task.id ? task : item)) : [...tasks, task]
  setSiteTasks(next)

  if (kind === 'cron') {
    if (task.enabled) {
      const at = safeNextRun(task, Date.now())
      if (at) nextRuns.set(task.id, at)
    } else {
      nextRuns.delete(task.id)
    }
  } else {
    nextRuns.delete(task.id)
  }

  const wasQueueRunning = Boolean(queues.get(task.id) && !queues.get(task.id)!.stopping)
  const specChanged = Boolean(
    existing &&
      (existing.command !== command ||
        existing.runner !== runner ||
        existing.scriptId !== scriptId)
  )
  if (existing?.kind === 'cron' && kind === 'queue') {
    await stopCronRun(task.id)
  }
  if (existing?.kind === 'queue' && (kind !== 'queue' || specChanged)) {
    await stopQueueInternal(task.id)
  }
  if (existing?.kind === 'queue' && kind === 'queue' && specChanged && wasQueueRunning) {
    await startQueueInternal(task.id)
  }
  ensureMeta(task.id).lastError = ''
  return taskState()
}

const GLOBAL_TASK_MAX = 200

/** 全局任务校验：执行目录必填、绝对路径且存在；其余规则与站点任务一致 */
export function validateGlobalTaskInput(input: GlobalTaskInput): {
  kind: GlobalTaskConfig['kind']
  runner: SiteTaskRunner
  scriptId: string
  name: string
  command: string
  cwd: string
  cron: string
} {
  const kind = input.kind === 'cron' || input.kind === 'queue' ? input.kind : null
  if (!kind) throw new Error('任务类型只能是 cron 或 queue')
  const cwd = typeof input.cwd === 'string' ? input.cwd.trim() : ''
  if (!cwd) throw new Error('请填写执行目录')
  if (!isAbsoluteTaskDir(cwd)) throw new Error('执行目录必须是绝对路径，例如 D:\\code\\tools')
  if (!existsSync(cwd)) throw new Error(`执行目录不存在：${cwd}`)
  if (!statSync(cwd).isDirectory()) throw new Error(`执行目录不是文件夹：${cwd}`)
  let runner: SiteTaskRunner = input.runner === 'node' ? 'node' : 'php'
  const scriptId = typeof input.scriptId === 'string' ? input.scriptId.trim() : ''
  let command = ''
  if (scriptId) {
    const script = findScript(scriptId)
    if (!script) throw new Error('引用的脚本不存在，请重新选择脚本')
    runner = script.runner
    const override = typeof input.command === 'string' ? input.command.trim() : ''
    if (override) {
      command = normalizeTaskCommand(override)
      if (!command) throw new Error('覆盖命令不能包含换行或空字符（最多 2000 字符）')
    }
  } else {
    command = normalizeTaskCommand(input.command)
    if (!command) throw new Error('任务命令不能为空，且不能包含换行或空字符（最多 2000 字符）')
  }
  const rawName = typeof input.name === 'string' ? input.name.trim() : ''
  if (rawName.length > 40) throw new Error('任务名称最多 40 个字符')
  const name = rawName || taskDefaultName(kind)
  let cron = ''
  if (kind === 'cron') {
    cron = typeof input.cron === 'string' ? input.cron.trim() : ''
    const invalid = cronError(cron)
    if (invalid) throw new Error(`cron 表达式无效：${invalid}`)
  }
  const tasks = getGlobalTasks()
  const duplicate = tasks.find((task) => task.name === name && task.id !== input.id)
  if (duplicate) throw new Error(`已有同名全局任务「${name}」`)
  if (!input.id && tasks.length >= GLOBAL_TASK_MAX) {
    throw new Error(`全局任务最多 ${GLOBAL_TASK_MAX} 条，请先删除不用的任务`)
  }
  return { kind, runner, scriptId, name, command, cwd, cron }
}

export async function saveGlobalTask(input: GlobalTaskInput): Promise<GlobalTasksState> {
  const { kind, runner, scriptId, name, command, cwd, cron } = validateGlobalTaskInput(input)
  const tasks = getGlobalTasks()
  const existing = input.id ? tasks.find((task) => task.id === input.id) : undefined
  if (input.id && !existing) throw new Error(`任务不存在：${input.id}`)

  const now = Date.now()
  const task: GlobalTaskConfig = {
    id: existing?.id ?? randomUUID(),
    kind,
    runner,
    scriptId,
    name,
    command,
    cwd,
    cron: kind === 'cron' ? cron : '',
    enabled: kind === 'cron' ? input.enabled !== false : false,
    autoStart: kind === 'queue' ? input.autoStart !== false : false,
    autoRestart: kind === 'queue' ? input.autoRestart !== false : false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }

  const next = existing ? tasks.map((item) => (item.id === task.id ? task : item)) : [...tasks, task]
  setGlobalTasks(next)

  if (kind === 'cron') {
    if (task.enabled) {
      const at = safeNextRun(task, Date.now())
      if (at) nextRuns.set(task.id, at)
    } else {
      nextRuns.delete(task.id)
    }
  } else {
    nextRuns.delete(task.id)
  }

  const wasQueueRunning = Boolean(queues.get(task.id) && !queues.get(task.id)!.stopping)
  const specChanged = Boolean(
    existing &&
      (existing.command !== command ||
        existing.runner !== runner ||
        existing.scriptId !== scriptId ||
        existing.cwd !== cwd)
  )
  if (existing?.kind === 'cron' && kind === 'queue') {
    await stopCronRun(task.id)
  }
  if (existing?.kind === 'queue' && (kind !== 'queue' || specChanged)) {
    await stopQueueInternal(task.id)
  }
  if (existing?.kind === 'queue' && kind === 'queue' && specChanged && wasQueueRunning) {
    await startQueueInternal(task.id)
  }
  ensureMeta(task.id).lastError = ''
  return globalTaskState()
}

export async function removeGlobalTask(id: string): Promise<GlobalTasksState> {
  if (!findGlobalTask(id)) throw new Error(`任务不存在：${id}`)
  await stopQueueInternal(id)
  await stopCronRun(id)
  nextRuns.delete(id)
  metas.delete(id)
  setGlobalTasks(getGlobalTasks().filter((item) => item.id !== id))
  removeTaskFiles(id, true)
  return globalTaskState()
}

async function stopCronRun(taskId: string): Promise<void> {
  const run = cronRuns.get(taskId)
  if (!run) return
  cronRuns.delete(taskId)
  await killTree(run.pid)
}

async function stopQueueInternal(taskId: string): Promise<void> {
  const timer = restartTimers.get(taskId)
  if (timer) {
    clearTimeout(timer)
    restartTimers.delete(taskId)
  }
  const entry = queues.get(taskId)
  if (!entry) {
    removeFile(pidFilePath(taskId))
    return
  }
  entry.stopping = true
  if (entry.stableTimer) clearTimeout(entry.stableTimer)
  appendLog(taskId, `[${stamp()}] 正在停止队列进程`)
  await killTree(entry.pid)
  // 进程可能已经退出并触发了 exit 回调；这里兜底清理
  if (queues.get(taskId) === entry) {
    queues.delete(taskId)
    entry.stream.end()
    removeFile(pidFilePath(taskId))
  }
  const meta = ensureMeta(taskId)
  meta.lastError = ''
}

export async function stopQueue(id: string): Promise<SiteTasksState> {
  if (!findSiteTask(id)) throw new Error(`任务不存在：${id}`)
  await stopQueueInternal(id)
  return taskState()
}

export async function stopGlobalQueue(id: string): Promise<GlobalTasksState> {
  if (!findGlobalTask(id)) throw new Error(`任务不存在：${id}`)
  await stopQueueInternal(id)
  return globalTaskState()
}

function scheduleRestart(taskId: string): void {
  if (shuttingDown) return
  const task = findTask(taskId)
  if (!task || task.kind !== 'queue' || !task.autoRestart) return
  if (restartTimers.has(taskId)) return
  const meta = ensureMeta(taskId)
  meta.restarts += 1
  const delay = RESTART_DELAYS[Math.min(meta.restarts - 1, RESTART_DELAYS.length - 1)]
  appendLog(taskId, `[${stamp()}] ${Math.round(delay / 1000)} 秒后自动重启（第 ${meta.restarts} 次）`)
  const timer = setTimeout(() => {
    restartTimers.delete(taskId)
    void startQueueInternal(taskId).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(taskId).lastError = message
      appendLog(taskId, `[${stamp()}] 自动重启失败：${message}`)
      scheduleRestart(taskId)
    })
  }, delay)
  restartTimers.set(taskId, timer)
}

function handleQueueExit(
  taskId: string,
  entry: QueueEntry,
  code: number | null,
  error: Error | null
): void {
  if (queues.get(taskId) !== entry) return
  queues.delete(taskId)
  if (entry.stableTimer) clearTimeout(entry.stableTimer)
  entry.stream.end()
  removeFile(pidFilePath(taskId))
  const meta = ensureMeta(taskId)
  meta.lastExitCode = code ?? undefined
  if (error) meta.lastError = error.message
  else if (code !== 0) meta.lastError = `退出码 ${code}`
  else meta.lastError = ''
  appendLog(
    taskId,
    `[${stamp()}] 队列进程退出：${error ? error.message : code === null ? '未知' : `退出码 ${code}`}`
  )
  if (entry.stopping || shuttingDown) return
  scheduleRestart(taskId)
}

async function startQueueInternal(id: string): Promise<void> {
  const task = findTask(id)
  if (!task) throw new Error(`任务不存在：${id}`)
  if (task.kind !== 'queue') throw new Error('只有队列任务可以作为常驻进程启动')
  const existing = queues.get(id)
  if (existing && !existing.stopping) return

  shuttingDown = false
  let spec: RunSpec
  try {
    spec = taskSpec(task)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ensureMeta(id).lastError = message
    appendLog(id, `[${stamp()}] 启动失败：${message}`)
    throw error
  }
  const stream = openTaskLog(id)
  stream.write(`[${stamp()}] 启动队列：${spec.exe} ${spec.command}\n`)
  ensureMeta(id).lastError = ''

  let child: ChildProcess
  try {
    child = spawn(spec.exe, spec.args, {
      cwd: spec.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })
  } catch (error) {
    stream.end()
    const message = error instanceof Error ? error.message : String(error)
    const meta = ensureMeta(id)
    meta.lastError = message
    appendLog(id, `[${stamp()}] 启动失败：${message}`)
    throw error
  }
  const entry: QueueEntry = {
    child,
    pid: child.pid ?? 0,
    startedAt: Date.now(),
    stopping: false,
    stream
  }
  queues.set(id, entry)
  if (entry.pid > 0) {
    writePidFile(id, { pid: entry.pid, exe: spec.exe, startedAt: entry.startedAt })
  }
  const meta = ensureMeta(id)
  meta.lastRunAt = entry.startedAt
  meta.lastError = ''
  // 用 end:false：退出回调还要写“退出码”，不能让 stdout 结束顺手关掉日志流
  child.stdout?.pipe(stream, { end: false })
  child.stderr?.pipe(stream, { end: false })
  entry.stableTimer = setTimeout(() => {
    if (queues.get(id) === entry) meta.restarts = 0
  }, 60_000)
  child.once('error', (error) => handleQueueExit(id, entry, null, error))
  child.once('exit', (code) => handleQueueExit(id, entry, code, null))
}

export async function startQueue(id: string): Promise<SiteTasksState> {
  if (!findSiteTask(id)) throw new Error(`任务不存在：${id}`)
  await startQueueInternal(id)
  return taskState()
}

export async function startGlobalQueue(id: string): Promise<GlobalTasksState> {
  if (!findGlobalTask(id)) throw new Error(`任务不存在：${id}`)
  await startQueueInternal(id)
  return globalTaskState()
}

function runCron(task: AnyTask): Promise<void> {
  return new Promise((resolve, reject) => {
    if (cronRuns.has(task.id)) {
      reject(new Error('任务正在执行'))
      return
    }
    let spec: RunSpec
    try {
      spec = taskSpec(task)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(task.id).lastError = message
      appendLog(task.id, `[${stamp()}] 执行失败：${message}`)
      reject(error)
      return
    }
    const stream = openTaskLog(task.id)
    stream.write(`[${stamp()}] 开始执行：${spec.exe} ${spec.command}\n`)
    let closed = false
    const closeLog = (): void => {
      if (closed) return
      closed = true
      stream.end()
    }
    let child: ChildProcess
    try {
      child = spawn(spec.exe, spec.args, {
        cwd: spec.cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(task.id).lastError = message
      appendLog(task.id, `[${stamp()}] 启动失败：${message}`)
      closeLog()
      reject(error)
      return
    }
    const entry: CronEntry = { child, pid: child.pid ?? 0, startedAt: Date.now() }
    cronRuns.set(task.id, entry)
    const meta = ensureMeta(task.id)
    meta.lastRunAt = entry.startedAt
    meta.lastError = ''
    child.stdout?.pipe(stream, { end: false })
    child.stderr?.pipe(stream, { end: false })
    let settled = false
    child.once('spawn', () => {
      settled = true
      resolve()
    })
    child.once('error', (error) => {
      cronRuns.delete(task.id)
      meta.lastError = error.message
      if (!closed) stream.write(`[${stamp()}] 启动失败：${error.message}\n`)
      closeLog()
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    child.once('exit', (code, signal) => {
      if (cronRuns.get(task.id)?.child === child) cronRuns.delete(task.id)
      meta.lastExitCode = code ?? undefined
      if (code !== null && code !== 0) {
        meta.lastError = signal ? `被信号 ${signal} 结束` : `退出码 ${code}`
      }
      if (!closed) {
        stream.write(
          `[${stamp()}] 执行结束：${code === null ? signal || '未知' : `退出码 ${code}`}\n`
        )
      }
      closeLog()
    })
  })
}

export async function runTaskNow(id: string): Promise<SiteTasksState> {
  const task = findSiteTask(id)
  if (!task) throw new Error(`任务不存在：${id}`)
  if (task.kind === 'queue') {
    await startQueueInternal(id)
    return taskState()
  }
  if (cronRuns.has(id)) throw new Error('任务正在执行，请等待本次结束后再试')
  await runCron(task)
  return taskState()
}

export async function runGlobalTaskNow(id: string): Promise<GlobalTasksState> {
  const task = findGlobalTask(id)
  if (!task) throw new Error(`任务不存在：${id}`)
  if (task.kind === 'queue') {
    await startQueueInternal(id)
    return globalTaskState()
  }
  if (cronRuns.has(id)) throw new Error('任务正在执行，请等待本次结束后再试')
  await runCron(task)
  return globalTaskState()
}

function tick(): void {
  const now = Date.now()
  for (const task of [...getSiteTasks(), ...getGlobalTasks()]) {
    if (task.kind !== 'cron' || !task.enabled) {
      nextRuns.delete(task.id)
      continue
    }
    let next = nextRuns.get(task.id)
    if (!next) {
      next = safeNextRun(task, now)
      if (!next) continue
      nextRuns.set(task.id, next)
    }
    if (now < next) continue
    if (now - next >= 60_000) {
      appendLog(task.id, `[${stamp(now)}] 错过执行时间（应用未运行或卡顿），不补跑`)
    } else if (cronRuns.has(task.id)) {
      appendLog(task.id, `[${stamp(now)}] 上次执行尚未结束，跳过本次`)
    } else {
      void runCron(task).catch(() => undefined)
    }
    const updated = safeNextRun(task, now)
    if (updated) nextRuns.set(task.id, updated)
    else nextRuns.delete(task.id)
  }
}

export function startScheduler(): void {
  if (scheduler) return
  shuttingDown = false
  tick()
  scheduler = setInterval(tick, 20_000)
}

export function stopScheduler(): void {
  if (!scheduler) return
  clearInterval(scheduler)
  scheduler = null
}

export function startAutoTasks(): void {
  shuttingDown = false
  for (const task of [...getSiteTasks(), ...getGlobalTasks()]) {
    if (task.kind !== 'queue' || !task.autoStart) continue
    if (queues.get(task.id)) continue
    void startQueueInternal(task.id).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(task.id).lastError = message
      appendLog(task.id, `[${stamp()}] 自启动失败：${message}`)
    })
  }
}

export async function stopAllTasks(): Promise<void> {
  shuttingDown = true
  stopScheduler()
  for (const timer of restartTimers.values()) clearTimeout(timer)
  restartTimers.clear()

  const queueIds = [...queues.keys()]
  await Promise.all(
    queueIds.map(async (id) => {
      const entry = queues.get(id)
      if (!entry) return
      entry.stopping = true
      if (entry.stableTimer) clearTimeout(entry.stableTimer)
      await killTree(entry.pid)
      if (queues.get(id) === entry) {
        queues.delete(id)
        entry.stream.end()
        removeFile(pidFilePath(id))
      }
    })
  )

  const cronIds = [...cronRuns.keys()]
  await Promise.all(
    cronIds.map(async (id) => {
      const run = cronRuns.get(id)
      if (!run) return
      cronRuns.delete(id)
      await killTree(run.pid)
    })
  )
}

export async function removeTask(id: string): Promise<SiteTasksState> {
  const task = findSiteTask(id)
  if (!task) throw new Error(`任务不存在：${id}`)
  await stopQueueInternal(id)
  await stopCronRun(id)
  nextRuns.delete(id)
  metas.delete(id)
  setSiteTasks(getSiteTasks().filter((item) => item.id !== id))
  removeTaskFiles(id, false)
  return taskState()
}

/** 脚本保存后，引用它的运行中队列按新命令 / 执行器重启；定时任务下次执行自动读最新值 */
async function restartScriptQueues(scriptId: string): Promise<void> {
  for (const task of [...getSiteTasks(), ...getGlobalTasks()]) {
    if (task.scriptId !== scriptId || task.kind !== 'queue') continue
    const entry = queues.get(task.id)
    if (!entry || entry.stopping) continue
    await stopQueueInternal(task.id)
    await startQueueInternal(task.id).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(task.id).lastError = message
      appendLog(task.id, `[${stamp()}] 重启失败：${message}`)
    })
  }
}

export function validateScriptInput(input: TaskScriptInput): {
  id: string
  name: string
  runner: SiteTaskRunner
  command: string
  note: string
} {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw new Error('脚本名称不能为空')
  if (name.length > 40) throw new Error('脚本名称最多 40 个字符')
  const command = normalizeTaskCommand(input.command)
  if (!command) throw new Error('脚本命令不能为空，且不能包含换行或空字符（最多 2000 字符）')
  const id = typeof input.id === 'string' ? input.id.trim() : ''
  if (getTaskScripts().some((script) => script.name === name && script.id !== id)) {
    throw new Error(`已有同名脚本「${name}」`)
  }
  return {
    id,
    name,
    runner: input.runner === 'node' ? 'node' : 'php',
    command,
    note: typeof input.note === 'string' ? input.note.trim().slice(0, 200) : ''
  }
}

export async function saveScript(input: TaskScriptInput): Promise<SiteTasksState> {
  const { id, name, runner, command, note } = validateScriptInput(input)
  const scripts = getTaskScripts()
  const existing = id ? scripts.find((script) => script.id === id) : undefined
  if (id && !existing) throw new Error(`脚本不存在：${id}`)
  const now = Date.now()
  const script: TaskScriptConfig = {
    id: existing?.id ?? randomUUID(),
    name,
    runner,
    command,
    note,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }
  setTaskScripts(existing ? scripts.map((item) => (item.id === script.id ? script : item)) : [...scripts, script])
  await restartScriptQueues(script.id)
  return taskState()
}

export async function removeScript(id: string): Promise<SiteTasksState> {
  const scripts = getTaskScripts()
  const script = scripts.find((item) => item.id === id)
  if (!script) throw new Error(`脚本不存在：${id}`)
  const references = [...getSiteTasks(), ...getGlobalTasks()].filter((task) => task.scriptId === id)
  if (references.length) {
    const names = references.map((task) => task.name).join('、')
    throw new Error(`脚本「${script.name}」正被任务引用（${names}），请先解除引用`)
  }
  setTaskScripts(scripts.filter((item) => item.id !== id))
  return taskState()
}

export async function stopSiteTasks(siteId: string): Promise<void> {
  const tasks = getSiteTasks().filter((task) => task.siteId === siteId)
  for (const task of tasks) {
    if (task.kind === 'queue') await stopQueueInternal(task.id)
    else await stopCronRun(task.id)
    nextRuns.delete(task.id)
    metas.delete(task.id)
    removeTaskFiles(task.id, false)
  }
  if (tasks.length) {
    setSiteTasks(getSiteTasks().filter((task) => task.siteId !== siteId))
  }
}

/** 站点根目录 / PHP 版本 / Node 版本变化后，重启该站点正在运行的队列 */
export async function restartSiteQueues(siteId: string): Promise<void> {
  const tasks = getSiteTasks().filter((task) => task.siteId === siteId && task.kind === 'queue')
  for (const task of tasks) {
    const entry = queues.get(task.id)
    if (!entry || entry.stopping) continue
    await stopQueueInternal(task.id)
    await startQueueInternal(task.id).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      ensureMeta(task.id).lastError = message
      appendLog(task.id, `[${stamp()}] 重启失败：${message}`)
    })
  }
}

/** 删除某个 PHP 版本前，停止使用该版本（含回落到默认版本）的 PHP 队列与正在执行的定时任务 */
export async function stopTasksUsingPhp(version: string): Promise<void> {
  for (const task of [...getSiteTasks(), ...getGlobalTasks()]) {
    if (effectiveRunner(task) !== 'php') continue
    if (!taskUsesPhpVersion(task, version)) continue
    if (task.kind === 'queue') await stopQueueInternal(task.id)
    else await stopCronRun(task.id)
  }
}

/** 删除某个 Node 版本前，停止使用该版本（含回落到默认版本）的 Node 队列与正在执行的定时任务 */
export async function stopTasksUsingNode(version: string): Promise<void> {
  for (const task of [...getSiteTasks(), ...getGlobalTasks()]) {
    if (effectiveRunner(task) !== 'node') continue
    if (!taskUsesNodeVersion(task, version)) continue
    if (task.kind === 'queue') await stopQueueInternal(task.id)
    else await stopCronRun(task.id)
  }
}

/** 全局任务固定用默认版本；站点任务用站点绑定版本，未绑定回落到默认版本 */
function taskUsesPhpVersion(task: AnyTask, version: string): boolean {
  if (isGlobalTask(task)) return resolveActive('php') === version
  const site = findSite(task.siteId)
  if (!site) return false
  return (site.phpVersion || resolveActive('php')) === version
}

function taskUsesNodeVersion(task: AnyTask, version: string): boolean {
  if (isGlobalTask(task)) return resolveActiveNode() === version
  const site = findSite(task.siteId)
  if (!site) return false
  return (site.nodeVersion || resolveActiveNode()) === version
}

/** 应用崩溃后清理遗留队列：pid 与可执行文件、创建时间都对得上才结束，避免误杀复用 pid */
export async function cleanupStaleQueues(): Promise<void> {
  let files: string[] = []
  try {
    files = readdirSync(tasksDataDir).filter((name) => name.endsWith('.json'))
  } catch {
    return
  }
  for (const name of files) {
    const taskId = name.slice(0, -'.json'.length)
    const record = readPidFile(taskId)
    if (!record) {
      removeFile(join(tasksDataDir, name))
      continue
    }
    const info = await processInfo(record.pid)
    if (!info) {
      removeFile(pidFilePath(taskId))
      continue
    }
    const exeMatch = info.exe.toLowerCase() === record.exe.toLowerCase()
    const createdMatch =
      record.startedAt > 0 &&
      Math.abs(info.createdFileTime - fileTimeOf(record.startedAt)) < 2_000 * 10_000
    if (exeMatch && createdMatch) {
      await killTree(record.pid)
      await sleep(200)
    }
    removeFile(pidFilePath(taskId))
  }
}

export function readTaskLog(id: string, lines: number): string {
  if (!TASK_ID_PATTERN.test(id)) return ''
  const count = Math.min(2000, Math.max(1, Math.round(Number(lines) || 300)))
  return readTail(taskLogFile(id, Boolean(findGlobalTask(id))), count)
}
