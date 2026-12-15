import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { controlFile, homeDir } from '../main/paths'
import { describeCron } from '../shared/cron-text'
import type { ControlFile, ControlResult } from '../shared/control'

const START_TIMEOUT_MS = 40_000
const DEFAULT_TIMEOUT_MS = 10 * 60_000

interface ParsedArgs {
  words: string[]
  flags: Map<string, string[]>
  boolean: Set<string>
}

const BOOLEAN_FLAGS = new Set([
  'json',
  'dry-run',
  'no-start',
  'wait',
  'no-wait',
  'delete-data',
  'read-only',
  'ssl',
  'no-ssl',
  'enable',
  'disable',
  'auto-start',
  'no-auto-start',
  'auto-restart',
  'no-auto-restart',
  'no-stop-on-failure',
  'help'
])

function parseArgs(argv: string[]): ParsedArgs {
  const words: string[] = []
  const flags = new Map<string, string[]>()
  const boolean = new Set<string>()
  let literal = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (literal) {
      words.push(arg)
      continue
    }
    if (arg === '--') {
      literal = true
      continue
    }
    if (!arg.startsWith('--')) {
      words.push(arg)
      continue
    }
    const body = arg.slice(2)
    const equals = body.indexOf('=')
    const key = (equals >= 0 ? body.slice(0, equals) : body).toLowerCase()
    if (BOOLEAN_FLAGS.has(key)) {
      boolean.add(key)
      continue
    }
    const value = equals >= 0 ? body.slice(equals + 1) : argv[++index]
    if (value === undefined) throw new Error(`选项 --${key} 缺少值`)
    const list = flags.get(key) ?? []
    list.push(value)
    flags.set(key, list)
  }
  return { words, flags, boolean }
}

function flag(args: ParsedArgs, key: string): string | undefined {
  return args.flags.get(key)?.at(-1)
}

function flagList(args: ParsedArgs, key: string): string[] {
  const values = args.flags.get(key) ?? []
  return values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean)
}

function numberFlag(args: ParsedArgs, key: string): number | undefined {
  const raw = flag(args, key)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error(`选项 --${key} 需要数字`)
  return value
}

function readControl(): ControlFile | null {
  try {
    return JSON.parse(readFileSync(controlFile, 'utf8')) as ControlFile
  } catch {
    return null
  }
}

async function healthy(info: ControlFile): Promise<boolean> {
  try {
    const response = await fetch(`${info.url}/health`, { signal: AbortSignal.timeout(800) })
    return response.ok
  } catch {
    return false
  }
}

/** 开发期用本地 Electron 拉起，发布后优先用 DevDock.exe */
function appLauncher(): { exe: string; args: string[] } | null {
  const configured = process.env.DEVDOCK_EXE?.trim()
  // SEA 下 __dirname 指向 exe 所在目录；开发期是 out/cli。找不到 package.json 时回退当前目录
  const roots = [join(__dirname, '..', '..'), process.cwd()]
  const root = roots.find((dir) => existsSync(join(dir, 'package.json'))) ?? roots[0]
  if (configured) {
    if (basename(configured).toLowerCase() === 'electron.exe') {
      return { exe: configured, args: [root, '--background'] }
    }
    return { exe: configured, args: ['--background'] }
  }
  const exeDir = dirname(process.execPath)
  const self = resolve(process.execPath).toLowerCase()
  for (const sibling of [join(exeDir, 'DevDock.exe'), join(exeDir, '..', 'DevDock.exe')]) {
    // Windows 不区分大小写：devdock.exe 自身也可能命中 DevDock.exe，先排除
    if (resolve(sibling).toLowerCase() === self) continue
    if (existsSync(sibling)) return { exe: sibling, args: ['--background'] }
  }
  // 发布目录常见布局：release/cli/devdock.exe + release/DevDock-<version>.exe
  try {
    const parent = join(exeDir, '..')
    const portable = readdirSync(parent).find((name) => /^DevDock-.*\.exe$/i.test(name))
    if (portable) {
      const candidate = join(parent, portable)
      if (resolve(candidate).toLowerCase() !== self) return { exe: candidate, args: ['--background'] }
    }
  } catch {
    // 父目录不可读时继续找开发期 Electron
  }
  const electron = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  if (existsSync(electron)) return { exe: electron, args: [root, '--background'] }
  return null
}

async function startApp(): Promise<ControlFile> {
  const launcher = appLauncher()
  if (!launcher) {
    throw new Error('找不到 DevDock.exe；请先启动 DevDock，或设置 DEVDOCK_EXE 指向应用')
  }
  const child = spawn(launcher.exe, launcher.args, {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, DEVDOCK_HOME: homeDir }
  })
  child.unref()

  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const info = readControl()
    if (info && (await healthy(info))) return info
  }
  throw new Error(`DevDock 启动超时（${START_TIMEOUT_MS / 1000} 秒），请手动打开应用后重试`)
}

async function connect(noStart: boolean): Promise<ControlFile> {
  const existing = readControl()
  if (existing && (await healthy(existing))) return existing
  if (noStart) {
    throw new Error('DevDock 未运行（已指定 --no-start，不自动拉起）')
  }
  return startApp()
}

async function rpc(
  info: ControlFile,
  method: string,
  params: Record<string, unknown>,
  options: { dryRun?: boolean; confirm?: string; wait?: boolean; timeoutSec?: number }
): Promise<ControlResult> {
  const timeout = options.timeoutSec ? options.timeoutSec * 1000 : DEFAULT_TIMEOUT_MS
  const response = await fetch(`${info.url}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${info.token}`,
      'x-devdock-source': 'cli'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: `cli-${Date.now()}`,
      method,
      params,
      options
    }),
    signal: AbortSignal.timeout(timeout)
  })
  const body = (await response.json().catch(() => null)) as { result?: ControlResult } | null
  if (body?.result) return body.result
  return {
    ok: false,
    error: { code: 'INTERNAL', message: `控制服务返回 HTTP ${response.status}` }
  }
}

interface Request {
  command: string
  params: Record<string, unknown>
}

interface JobSnapshot {
  id: string
  command: string
  status: 'running' | 'succeeded' | 'failed' | 'canceled'
  progress: { percent?: number; received?: number; total?: number; message?: string }
  result?: unknown
  error?: string
  startedAt: number
  finishedAt?: number
}

function isJobData(value: unknown): value is { jobId: string } {
  return Boolean(value) && typeof value === 'object' && typeof (value as { jobId?: unknown }).jobId === 'string'
}

function jobProgressLine(job: JobSnapshot): string {
  const percent = typeof job.progress.percent === 'number' ? ` ${job.progress.percent}%` : ''
  const message = job.progress.message ? ` ${job.progress.message}` : ''
  return `${job.command} ${job.status}${percent}${message}`
}

function reportJobProgress(job: JobSnapshot, state: { last: string }): void {
  const line = jobProgressLine(job)
  if (line === state.last) return
  state.last = line
  process.stderr.write(`[job] ${line}\n`)
}

function jobResult(job: JobSnapshot): ControlResult {
  const finishedAt = job.finishedAt ?? Date.now()
  const meta = {
    command: job.command,
    durationMs: finishedAt - job.startedAt,
    source: 'cli',
    at: new Date().toISOString()
  }
  if (job.status === 'succeeded') return { ok: true, data: job.result, meta }
  return {
    ok: false,
    error: {
      code: job.status === 'canceled' ? 'UNAVAILABLE' : 'INTERNAL',
      message: job.error || (job.status === 'canceled' ? '任务已取消' : '任务失败')
    },
    meta
  }
}

/** 优先用 SSE 接收进度；失败时回退到轮询 */
async function waitForJobStream(
  info: ControlFile,
  jobId: string,
  timeoutSec?: number
): Promise<ControlResult | null> {
  const timeoutMs = (timeoutSec ?? 30 * 60) * 1000
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const state = { last: '' }
  try {
    const response = await fetch(`${info.url}/events?jobId=${encodeURIComponent(jobId)}`, {
      headers: { authorization: `Bearer ${info.token}` },
      signal: controller.signal
    })
    if (!response.ok || !response.body) return null
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) return null
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        index = buffer.indexOf('\n\n')
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .join('\n')
        if (!data) continue
        let job: JobSnapshot
        try {
          job = JSON.parse(data) as JobSnapshot
        } catch {
          continue
        }
        if (job.id !== jobId) continue
        reportJobProgress(job, state)
        if (job.status !== 'running') {
          controller.abort()
          return jobResult(job)
        }
      }
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** 轮询 job.get，把进度写 stderr，最终返回任务结果信封 */
async function waitForJob(info: ControlFile, jobId: string, timeoutSec?: number): Promise<ControlResult> {
  const timeoutMs = (timeoutSec ?? 30 * 60) * 1000
  const deadline = Date.now() + timeoutMs
  const state = { last: '' }
  while (Date.now() < deadline) {
    const response = await rpc(info, 'job.get', { id: jobId }, {})
    if (!response.ok) return response
    const job = response.data as JobSnapshot
    reportJobProgress(job, state)
    if (job.status !== 'running') return jobResult(job)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return {
    ok: false,
    error: { code: 'TIMEOUT', message: `任务超时（${Math.round(timeoutMs / 1000)} 秒），可用 job get 继续查看` },
    meta: { command: 'job.wait', durationMs: timeoutMs, source: 'cli', at: new Date().toISOString() }
  }
}

async function waitForJobAny(info: ControlFile, jobId: string, timeoutSec?: number): Promise<ControlResult> {
  const streamed = await waitForJobStream(info, jobId, timeoutSec)
  return streamed ?? waitForJob(info, jobId, timeoutSec)
}

/** 把本机 stdio MCP 客户端转接到控制服务的 /mcp（每行一条 JSON-RPC） */
async function runMcpProxy(info: ControlFile, token: string): Promise<number> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let payload: unknown
    try {
      payload = JSON.parse(text)
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`
      )
      continue
    }
    try {
      const response = await fetch(`${info.url}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'x-devdock-source': 'mcp'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS)
      })
      if (response.status === 202) continue
      const body = (await response.text()).trim()
      if (body) process.stdout.write(`${body}\n`)
      else process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: `HTTP ${response.status}` } })}\n`
      )
    } catch (error) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) }
        })}\n`
      )
    }
  }
  return 0
}

/** 解析阶段需要先调一次只读命令时，保留控制服务返回的错误码 */
class CliError extends Error {
  code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function required(value: string | undefined, message: string): string {
  if (!value) throw new Error(message)
  return value
}

function parseJsonArg(value: string | undefined, what: string): Record<string, unknown> {
  const text = required(value, `缺少 ${what}`)
  try {
    const content = text.startsWith('@') ? readFileSync(text.slice(1), 'utf8') : text
    const parsed = JSON.parse(content) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    return parsed as Record<string, unknown>
  } catch {
    throw new Error(`${what} 不是合法 JSON 对象（可用 @文件路径 读取）`)
  }
}

function siteInput(args: ParsedArgs, base?: Record<string, unknown>): Record<string, unknown> {
  const domains = flagList(args, 'domain')
  const next: Record<string, unknown> = base ? { ...base } : {}
  if (flag(args, 'id')) next.id = flag(args, 'id')
  if (flag(args, 'name')) next.name = flag(args, 'name')
  if (domains.length) next.domains = domains
  if (flag(args, 'project-dir') !== undefined) next.projectDir = flag(args, 'project-dir')
  if (flag(args, 'public-dir') !== undefined) next.publicDir = flag(args, 'public-dir')
  const port = numberFlag(args, 'port')
  if (port !== undefined) next.port = port
  if (flag(args, 'php') !== undefined) next.phpVersion = flag(args, 'php')
  if (flag(args, 'node') !== undefined) next.nodeVersion = flag(args, 'node')
  if (flag(args, 'index') !== undefined) next.indexFiles = flag(args, 'index')
  if (flag(args, 'nginx') !== undefined) next.extraConfig = flag(args, 'nginx')
  if (flag(args, 'notes') !== undefined) next.notes = flag(args, 'notes')
  if (args.boolean.has('ssl')) next.ssl = true
  if (args.boolean.has('no-ssl')) next.ssl = false
  if (next.name === undefined && Array.isArray(next.domains) && next.domains.length) {
    next.name = next.domains[0]
  }
  next.domains = next.domains ?? []
  next.projectDir = next.projectDir ?? ''
  next.publicDir = next.publicDir ?? ''
  next.port = next.port ?? 80
  next.phpVersion = next.phpVersion ?? ''
  next.nodeVersion = next.nodeVersion ?? ''
  next.ssl = next.ssl === true
  return next
}

function refParams(args: ParsedArgs): Record<string, unknown> {
  const value = args.words[2] ?? flag(args, 'id') ?? flag(args, 'name') ?? flag(args, 'domain')
  return { ref: required(value, '缺少站点标识（id / 名称 / 域名）') }
}

function taskRefParams(args: ParsedArgs): Record<string, unknown> {
  const value = args.words[2] ?? flag(args, 'id') ?? flag(args, 'name')
  const params: Record<string, unknown> = {
    ref: required(value, '缺少任务 id 或名称')
  }
  if (flag(args, 'site')) params.site = flag(args, 'site')
  return params
}

async function resolveSiteId(info: ControlFile, ref: string): Promise<string> {
  const result = await rpc(info, 'site.get', { ref }, {})
  if (!result.ok) throw new CliError(result.error.code, result.error.message)
  const id = (result.data as { id?: unknown }).id
  if (typeof id !== 'string' || !id) throw new Error(`站点不存在：${ref}`)
  return id
}

async function taskInput(args: ParsedArgs, info: ControlFile, base?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const next: Record<string, unknown> = base ? { ...base } : {}
  if (flag(args, 'id')) next.id = flag(args, 'id')
  if (flag(args, 'site')) next.siteId = await resolveSiteId(info, required(flag(args, 'site'), '缺少 --site'))
  if (flag(args, 'kind')) next.kind = flag(args, 'kind')
  if (flag(args, 'runner')) next.runner = flag(args, 'runner')
  if (flag(args, 'script') !== undefined) {
    const value = flag(args, 'script') ?? ''
    next.scriptId = value ? await resolveScriptId(info, value) : ''
  }
  if (flag(args, 'name')) next.name = flag(args, 'name')
  if (flag(args, 'command') !== undefined) next.command = flag(args, 'command')
  if (flag(args, 'cron') !== undefined) next.cron = flag(args, 'cron')
  if (args.boolean.has('enable')) next.enabled = true
  if (args.boolean.has('disable')) next.enabled = false
  if (args.boolean.has('auto-start')) next.autoStart = true
  if (args.boolean.has('no-auto-start')) next.autoStart = false
  if (args.boolean.has('auto-restart')) next.autoRestart = true
  if (args.boolean.has('no-auto-restart')) next.autoRestart = false
  return next
}

async function resolveScriptId(info: ControlFile, ref: string): Promise<string> {
  const result = await rpc(info, 'script.list', {}, {})
  if (!result.ok) throw new CliError(result.error.code, result.error.message)
  const scripts = (result.data as { scripts?: Array<{ id: string; name: string }> }).scripts ?? []
  const match = scripts.find((script) => script.id === ref) ?? scripts.find((script) => script.name === ref)
  if (!match) throw new Error(`脚本不存在：${ref}`)
  return match.id
}

function scriptInput(args: ParsedArgs, base?: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = base ? { ...base } : {}
  if (flag(args, 'id')) next.id = flag(args, 'id')
  if (flag(args, 'name')) next.name = flag(args, 'name')
  if (flag(args, 'runner')) next.runner = flag(args, 'runner')
  if (flag(args, 'command') !== undefined) next.command = flag(args, 'command')
  if (flag(args, 'note') !== undefined) next.note = flag(args, 'note')
  return next
}

async function loadScript(args: ParsedArgs, info: ControlFile): Promise<Record<string, unknown>> {
  const result = await rpc(info, 'script.list', {}, {})
  if (!result.ok) throw new CliError(result.error.code, result.error.message)
  const scripts = (result.data as { scripts?: Array<Record<string, unknown>> }).scripts ?? []
  const value = required(args.words[2] ?? flag(args, 'id') ?? flag(args, 'name'), '缺少脚本 id 或名称')
  const matches = scripts.filter((script) => script.id === value || script.name === value)
  if (!matches.length) throw new Error(`脚本不存在：${value}`)
  if (matches.length > 1) throw new Error('存在多个同名脚本，请提供 id')
  return matches[0]
}

function scriptRefParams(args: ParsedArgs): Record<string, unknown> {
  const value = args.words[2] ?? flag(args, 'id') ?? flag(args, 'name')
  return { ref: required(value, '缺少脚本 id 或名称') }
}

function globalTaskRefParams(args: ParsedArgs): Record<string, unknown> {
  const value = args.words[2] ?? flag(args, 'id') ?? flag(args, 'name')
  return { ref: required(value, '缺少全局任务 id 或名称') }
}

async function globalTaskInput(
  args: ParsedArgs,
  info: ControlFile,
  base?: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const next: Record<string, unknown> = base ? { ...base } : {}
  if (flag(args, 'id')) next.id = flag(args, 'id')
  if (flag(args, 'kind')) next.kind = flag(args, 'kind')
  if (flag(args, 'cwd')) next.cwd = flag(args, 'cwd')
  if (flag(args, 'runner')) next.runner = flag(args, 'runner')
  if (flag(args, 'script') !== undefined) {
    const value = flag(args, 'script') ?? ''
    next.scriptId = value ? await resolveScriptId(info, value) : ''
  }
  if (flag(args, 'name')) next.name = flag(args, 'name')
  if (flag(args, 'command') !== undefined) next.command = flag(args, 'command')
  if (flag(args, 'cron') !== undefined) next.cron = flag(args, 'cron')
  if (args.boolean.has('enable')) next.enabled = true
  if (args.boolean.has('disable')) next.enabled = false
  if (args.boolean.has('auto-start')) next.autoStart = true
  if (args.boolean.has('no-auto-start')) next.autoStart = false
  if (args.boolean.has('auto-restart')) next.autoRestart = true
  if (args.boolean.has('no-auto-restart')) next.autoRestart = false
  return next
}

async function loadGlobalTask(args: ParsedArgs, info: ControlFile): Promise<Record<string, unknown>> {
  const result = await rpc(info, 'globalTask.list', {}, {})
  if (!result.ok) throw new CliError(result.error.code, result.error.message)
  const tasks = (result.data as { tasks?: Array<Record<string, unknown>> }).tasks ?? []
  const value = required(
    args.words[2] ?? flag(args, 'id') ?? flag(args, 'name'),
    '缺少全局任务 id 或名称'
  )
  const matches = tasks.filter((task) => task.id === value || task.name === value)
  if (!matches.length) throw new Error(`全局任务不存在：${value}`)
  if (matches.length > 1) throw new Error('存在多个同名全局任务，请提供 id')
  return matches[0]
}

async function loadTask(args: ParsedArgs, info: ControlFile): Promise<Record<string, unknown>> {
  const site = flag(args, 'site')
  const result = await rpc(info, 'task.list', site ? { site } : {}, {})
  if (!result.ok) throw new CliError(result.error.code, result.error.message)
  const tasks = (result.data as { tasks?: Array<Record<string, unknown>> }).tasks ?? []
  const value = required(
    args.words[2] ?? flag(args, 'id') ?? flag(args, 'name'),
    '缺少任务 id 或名称'
  )
  const matches = tasks.filter((task) => task.id === value || task.name === value)
  if (!matches.length) throw new Error(`任务不存在：${value}`)
  if (matches.length > 1) throw new Error('存在多个同名任务，请提供 id 或 --site')
  return matches[0]
}

function repeatedFlags(args: ParsedArgs, key: string): string[] {
  return args.flags.get(key) ?? []
}

function variablesFlag(args: ParsedArgs): Record<string, string> {
  const map: Record<string, string> = {}
  for (const entry of repeatedFlags(args, 'var')) {
    const index = entry.indexOf('=')
    if (index > 0) map[entry.slice(0, index)] = entry.slice(index + 1)
  }
  return map
}

function inlineApiRequest(args: ParsedArgs, url: string): Record<string, unknown> {
  const headers = repeatedFlags(args, 'header').map((line, index) => {
    const colon = line.indexOf(':')
    return {
      id: `cli-h-${index}`,
      key: colon > 0 ? line.slice(0, colon).trim() : line.trim(),
      value: colon > 0 ? line.slice(colon + 1).trim() : '',
      enabled: true
    }
  })
  const params = repeatedFlags(args, 'query').map((line, index) => {
    const equals = line.indexOf('=')
    return {
      id: `cli-q-${index}`,
      key: equals > 0 ? line.slice(0, equals) : line,
      value: equals > 0 ? line.slice(equals + 1) : '',
      enabled: true
    }
  })
  const body = flag(args, 'body') ?? flag(args, 'data') ?? ''
  const mode = body
    ? /^\s*[[{]/.test(body) ||
      headers.some((item) => item.key.toLowerCase() === 'content-type' && /json/i.test(item.value))
      ? 'json'
      : 'text'
    : 'none'
  const bearer = flag(args, 'bearer')
  const basic = flag(args, 'basic')
  return {
    name: url,
    method: (flag(args, 'method') ?? (body ? 'POST' : 'GET')).toUpperCase(),
    url,
    headers,
    params,
    body: { mode, text: body, params: [], filePath: '' },
    auth: bearer
      ? { type: 'bearer', token: bearer }
      : basic
        ? { type: 'basic', username: basic.split(':')[0] ?? '', password: basic.split(':').slice(1).join(':') }
        : { type: 'none' }
  }
}

async function resolveRequest(args: ParsedArgs, info: ControlFile): Promise<Request> {
  const [group, sub] = args.words
  const kind = args.words[2] ?? flag(args, 'kind')
  const version = args.words[3] ?? flag(args, 'version')

  switch (group) {
    case 'status':
      return { command: 'system.status', params: {} }
    case 'doctor':
      return { command: 'system.doctor', params: {} }
    case 'commands':
      return { command: 'system.commands', params: {} }
    case 'service':
      switch (sub) {
        case 'list':
          return { command: 'service.list', params: {} }
        case 'status':
          return { command: 'service.status', params: kind ? { kind } : {} }
        case 'start':
        case 'stop':
        case 'restart':
          return {
            command: `service.${sub}`,
            params: { kind: required(kind, '缺少服务类型（nginx / php / mysql / redis）') }
          }
        case 'start-all':
          return { command: 'service.startAll', params: {} }
        case 'start-version':
        case 'stop-version':
          return {
            command: sub === 'start-version' ? 'service.startVersion' : 'service.stopVersion',
            params: {
              kind: required(kind, '缺少服务类型'),
              version: required(version, '缺少版本号')
            }
          }
        default:
          throw new Error('用法：devdock service <list|status|start|stop|restart|start-all|start-version|stop-version>')
      }
    case 'version':
      switch (sub) {
        case 'list':
          return { command: 'version.list', params: kind ? { kind } : {} }
        case 'catalog':
          return { command: 'version.catalog', params: { kind: required(kind, '缺少服务类型') } }
        case 'refresh':
          return { command: 'version.refreshCatalog', params: { kind: required(kind, '缺少服务类型') } }
        case 'install':
          return {
            command: 'version.install',
            params: {
              kind: required(kind, '缺少服务类型'),
              version: required(args.words[3] ?? flag(args, 'version'), '缺少版本号')
            }
          }
        case 'import':
          return {
            command: 'version.import',
            params: {
              kind: required(kind, '缺少服务类型'),
              path: required(args.words[3] ?? flag(args, 'path'), '缺少 zip 安装包路径'),
              version: flag(args, 'version')
            }
          }
        case 'default':
          return {
            command: 'version.setDefault',
            params: { kind: required(kind, '缺少服务类型'), version: required(version, '缺少版本号') }
          }
        case 'activate':
          return {
            command: 'version.activate',
            params: { kind: required(kind, '缺少服务类型'), version: required(version, '缺少版本号') }
          }
        case 'set-port': {
          const port = numberFlag(args, 'port') ?? Number(version)
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('缺少合法端口')
          return {
            command: 'version.setPort',
            params: { kind: required(kind, '缺少服务类型'), port }
          }
        }
        case 'remove':
          return {
            command: 'version.remove',
            params: {
              kind: required(kind, '缺少服务类型'),
              version: required(version, '缺少版本号'),
              deleteData: args.boolean.has('delete-data')
            }
          }
        default:
          throw new Error('用法：devdock version <list|catalog|refresh|default|activate|set-port|remove>')
      }
    case 'site':
      switch (sub) {
        case 'list':
          return { command: 'site.list', params: {} }
        case 'get':
          return { command: 'site.get', params: refParams(args) }
        case 'create':
          return { command: 'site.save', params: { site: siteInput(args) } }
        case 'update': {
          const current = await rpc(info, 'site.get', refParams(args), {})
          if (!current.ok) throw new CliError(current.error.code, current.error.message)
          const site = current.data as Record<string, unknown>
          return {
            command: 'site.save',
            params: {
              site: siteInput(args, {
                id: site.id,
                name: site.name,
                domains: site.domains,
                projectDir: site.projectDir,
                publicDir: site.publicDir,
                port: site.port,
                phpVersion: site.phpVersion,
                nodeVersion: site.nodeVersion,
                indexFiles: site.indexFiles,
                extraConfig: site.extraConfig,
                notes: site.notes,
                ssl: site.ssl
              })
            }
          }
        }
        case 'remove':
          return { command: 'site.remove', params: refParams(args) }
        case 'hosts': {
          const action = args.words[2]
          if (action === 'apply') return { command: 'site.hostsApply', params: {} }
          if (action === 'restore') return { command: 'site.hostsRestore', params: {} }
          if (action === 'preview') return { command: 'site.hostsPreview', params: {} }
          throw new Error('用法：devdock site hosts <apply|restore|preview>')
        }
        case 'sync': {
          const state = required(args.words[3] ?? flag(args, 'enabled'), '缺少 on / off')
          if (!['on', 'off', 'true', 'false'].includes(state)) throw new Error('用法：devdock site sync <站点> on|off')
          return {
            command: 'site.setSync',
            params: { ...refParams(args), enabled: state === 'on' || state === 'true' }
          }
        }
        default:
          throw new Error('用法：devdock site <list|get|create|update|remove|hosts|sync>')
      }
    case 'task':
      switch (sub) {
        case 'list': {
          const site = flag(args, 'site') ?? args.words[2]
          return { command: 'task.list', params: site ? { site } : {} }
        }
        case 'add': {
          const task = await taskInput(args, info)
          if (!task.siteId) throw new Error('缺少 --site（站点 id / 名称 / 域名）')
          if (!task.kind) throw new Error('缺少 --kind（cron / queue）')
          if (!task.name) throw new Error('缺少 --name')
          if (!task.scriptId && !task.command) {
            throw new Error('缺少 --command（传给 php.exe / node.exe 的参数），或用 --script 引用脚本库')
          }
          return { command: 'task.save', params: { task } }
        }
        case 'update': {
          const current = await loadTask(args, info)
          const task = await taskInput(args, info, current)
          return { command: 'task.save', params: { task } }
        }
        case 'get':
          return { command: 'task.get', params: taskRefParams(args) }
        case 'remove':
        case 'run':
        case 'start':
        case 'stop':
          return { command: `task.${sub}`, params: taskRefParams(args) }
        case 'log':
          return {
            command: 'task.log',
            params: { ...taskRefParams(args), lines: numberFlag(args, 'lines') }
          }
        default:
          throw new Error('用法：devdock task <list|get|add|update|remove|run|start|stop|log>')
      }
    case 'gtask':
      switch (sub) {
        case 'list':
          return { command: 'globalTask.list', params: {} }
        case 'add': {
          const task = await globalTaskInput(args, info)
          if (!task.cwd) throw new Error('缺少 --cwd（执行目录，绝对路径且必须存在）')
          if (!task.kind) throw new Error('缺少 --kind（cron / queue）')
          if (!task.name) throw new Error('缺少 --name')
          if (!task.scriptId && !task.command) {
            throw new Error('缺少 --command（传给 php.exe / node.exe 的参数），或用 --script 引用脚本库')
          }
          return { command: 'globalTask.save', params: { task } }
        }
        case 'update': {
          const current = await loadGlobalTask(args, info)
          const task = await globalTaskInput(args, info, current)
          return { command: 'globalTask.save', params: { task } }
        }
        case 'get':
          return { command: 'globalTask.get', params: globalTaskRefParams(args) }
        case 'remove':
        case 'run':
        case 'start':
        case 'stop':
          return { command: `globalTask.${sub}`, params: globalTaskRefParams(args) }
        case 'log':
          return {
            command: 'globalTask.log',
            params: { ...globalTaskRefParams(args), lines: numberFlag(args, 'lines') }
          }
        default:
          throw new Error('用法：devdock gtask <list|get|add|update|remove|run|start|stop|log>')
      }
    case 'script':
      switch (sub) {
        case 'list':
          return { command: 'script.list', params: {} }
        case 'add': {
          const script = scriptInput(args)
          if (!script.name) throw new Error('缺少 --name')
          if (!script.command) throw new Error('缺少 --command（传给 php.exe / node.exe 的参数）')
          return { command: 'script.save', params: { script } }
        }
        case 'update': {
          const current = await loadScript(args, info)
          return { command: 'script.save', params: { script: scriptInput(args, current) } }
        }
        case 'remove':
          return { command: 'script.remove', params: scriptRefParams(args) }
        default:
          throw new Error('用法：devdock script <list|add|update|remove>')
      }
    case 'db':
      switch (sub) {
        case 'overview':
          return { command: 'db.overview', params: {} }
        case 'list':
          return { command: 'db.list', params: {} }
        case 'tables':
          return {
            command: 'db.tables',
            params: { database: required(args.words[2] ?? flag(args, 'database'), '缺少数据库名') }
          }
        case 'table':
          return {
            command: 'db.table',
            params: {
              database: required(args.words[2] ?? flag(args, 'database'), '缺少数据库名'),
              table: required(args.words[3] ?? flag(args, 'table'), '缺少表名'),
              limit: numberFlag(args, 'lines') ?? numberFlag(args, 'limit')
            }
          }
        case 'query':
        case 'query-write':
          return {
            command: sub === 'query' ? 'db.query' : 'db.queryWrite',
            params: {
              sql: required(flag(args, 'sql') ?? args.words.slice(2).join(' '), '缺少 SQL'),
              database: flag(args, 'database')
            }
          }
        case 'dump': {
          const databases = flagList(args, 'databases')
          const positional = args.words.slice(2)
          return {
            command: 'db.dump',
            params: {
              databases: databases.length ? databases : positional,
              path: flag(args, 'path')
            }
          }
        }
        case 'import':
          return {
            command: 'db.import',
            params: {
              database: required(args.words[2] ?? flag(args, 'database'), '缺少数据库名'),
              path: required(args.words[3] ?? flag(args, 'path'), '缺少 SQL 文件路径')
            }
          }
        case 'create':
          return {
            command: 'db.create',
            params: { name: required(args.words[2] ?? flag(args, 'name'), '缺少数据库名') }
          }
        case 'drop':
          return {
            command: 'db.drop',
            params: { name: required(args.words[2] ?? flag(args, 'name'), '缺少数据库名') }
          }
        case 'accounts':
          return { command: 'db.accounts', params: {} }
        case 'create-account':
          return {
            command: 'db.createAccount',
            params: {
              user: required(flag(args, 'user'), '缺少 --user'),
              host: flag(args, 'host') ?? 'localhost',
              password: required(flag(args, 'password'), '缺少 --password'),
              database: flag(args, 'database') ?? '',
              readOnly: args.boolean.has('read-only')
            }
          }
        case 'drop-account':
          return {
            command: 'db.dropAccount',
            params: {
              user: required(flag(args, 'user'), '缺少 --user'),
              host: flag(args, 'host') ?? 'localhost'
            }
          }
        case 'select':
          return {
            command: 'db.select',
            params: { version: required(args.words[2] ?? flag(args, 'version'), '缺少 MySQL 版本号') }
          }
        case 'set-root-password':
          return {
            command: 'db.setRootPassword',
            params: {
              currentPassword: flag(args, 'current-password') ?? '',
              newPassword: required(flag(args, 'password'), '缺少 --password')
            }
          }
        case 'logs':
          return { command: 'db.logs', params: {} }
        default:
          throw new Error('用法：devdock db <overview|list|tables|table|query|query-write|dump|import|create|drop|accounts|logs>')
      }
    case 'job':
      switch (sub) {
        case 'list':
          return { command: 'job.list', params: {} }
        case 'get':
          return {
            command: 'job.get',
            params: { id: required(args.words[2] ?? flag(args, 'id'), '缺少 jobId') }
          }
        case 'cancel':
          return {
            command: 'job.cancel',
            params: { id: required(args.words[2] ?? flag(args, 'id'), '缺少 jobId') }
          }
        default:
          throw new Error('用法：devdock job <list|get|cancel> [jobId]')
      }
    case 'log':
      if (sub !== 'read') throw new Error('用法：devdock log read <nginx|php|mysql|redis> [--lines 200]')
      return {
        command: 'log.read',
        params: {
          kind: required(args.words[2] ?? flag(args, 'kind'), '缺少服务类型'),
          lines: numberFlag(args, 'lines')
        }
      }
    case 'config':
      if (sub === 'set') {
        return {
          command: 'config.set',
          params: { config: parseJsonArg(flag(args, 'config'), '--config') }
        }
      }
      return { command: 'config.get', params: {} }
    case 'env': {
      const action = sub ?? 'status'
      if (action === 'status') return { command: 'env.status', params: {} }
      if (action === 'install-composer') return { command: 'env.installComposer', params: {} }
      if (action === 'uninstall-composer') return { command: 'env.uninstallComposer', params: {} }
      if (action === 'enable' || action === 'disable') {
        return {
          command: action === 'enable' ? 'env.enable' : 'env.disable',
          params: {
            kind: required(args.words[2] ?? flag(args, 'kind'), '缺少命令类型（php / mysql / composer）')
          }
        }
      }
      throw new Error(
        '用法：devdock env <status|enable|disable|install-composer|uninstall-composer> [php|mysql|composer]'
      )
    }
    case 'node': {
      const action = sub ?? 'list'
      if (action === 'list' || action === 'state') return { command: 'node.state', params: {} }
      if (action === 'catalog') {
        return { command: args.boolean.has('refresh') ? 'node.refreshCatalog' : 'node.state', params: {} }
      }
      if (action === 'install') {
        return {
          command: 'node.install',
          params: {
            version: required(args.words[2] ?? flag(args, 'version'), '缺少 Node 版本，例如 22.12.0')
          }
        }
      }
      if (action === 'import') {
        return {
          command: 'node.import',
          params: {
            path: required(args.words[2] ?? flag(args, 'path'), '缺少 zip 安装包路径'),
            version: flag(args, 'version')
          }
        }
      }
      if (action === 'remove') {
        return {
          command: 'node.remove',
          params: { version: required(args.words[2], '缺少要删除的 Node 版本') }
        }
      }
      if (action === 'default' || action === 'use') {
        return {
          command: 'node.setDefault',
          params: { version: required(args.words[2], '缺少要设为默认的 Node 版本') }
        }
      }
      if (action === 'registry') {
        const registry = args.words[2] ?? flag(args, 'url')
        if (!registry) return { command: 'node.state', params: {} }
        return { command: 'node.setRegistry', params: { registry } }
      }
      if (action === 'global') {
        const value = args.words[2]
        if (value !== 'on' && value !== 'off') throw new Error('用法：devdock node global on|off')
        return { command: 'node.setGlobal', params: { enabled: value === 'on' } }
      }
      throw new Error(
        '用法：devdock node <list|catalog [--refresh]|install <版本>|import <zip>|remove <版本>|default <版本>|registry [url]|global on|off>'
      )
    }
    case 'api': {
      const action = sub ?? 'list'
      const vars = variablesFlag(args)
      const env = flag(args, 'env')
      if (action === 'list') return { command: 'api.list', params: {} }
      if (action === 'get') {
        return {
          command: 'api.get',
          params: {
            ref: required(args.words[2] ?? flag(args, 'ref'), '缺少请求 id 或名称'),
            collection: flag(args, 'collection')
          }
        }
      }
      if (action === 'send') {
        const target = required(args.words[2] ?? flag(args, 'url'), '缺少请求 id / 名称 / URL')
        if (/^https?:\/\//i.test(target)) {
          return {
            command: 'api.send',
            params: {
              request: inlineApiRequest(args, target),
              environment: env,
              variables: Object.keys(vars).length ? vars : undefined
            }
          }
        }
        return {
          command: 'api.send',
          params: {
            ref: target,
            collectionId: flag(args, 'collection'),
            environment: env,
            variables: Object.keys(vars).length ? vars : undefined
          }
        }
      }
      if (action === 'run') {
        return {
          command: 'api.run',
          params: {
            collection: required(args.words[2] ?? flag(args, 'collection'), '缺少集合 id 或名称'),
            environment: env,
            variables: Object.keys(vars).length ? vars : undefined,
            stopOnFailure: !args.boolean.has('no-stop-on-failure')
          }
        }
      }
      if (action === 'docs') {
        return {
          command: 'api.docs',
          params: { collection: required(args.words[2] ?? flag(args, 'collection'), '缺少集合 id 或名称') }
        }
      }
      if (action === 'import-curl') {
        return {
          command: 'api.importCurl',
          params: {
            text: required(flag(args, 'text') ?? args.words.slice(2).join(' '), '缺少 curl 命令')
          }
        }
      }
      if (action === 'import-openapi') {
        return {
          command: 'api.importOpenapi',
          params: {
            path: required(args.words[2] ?? flag(args, 'path'), '缺少 OpenAPI JSON 文件路径'),
            name: flag(args, 'name')
          }
        }
      }
      if (action === 'remove') {
        return {
          command: 'api.removeNode',
          params: { id: required(args.words[2] ?? flag(args, 'id'), '缺少节点 id') }
        }
      }
      throw new Error(
        '用法：devdock api <list|get|send|run|docs|import-curl|import-openapi|remove> [参数]'
      )
    }
    case 'mock': {
      const action = sub ?? 'status'
      if (action === 'status') {
        return { command: 'mock.status', params: { environment: flag(args, 'env') } }
      }
      if (action === 'logs') {
        return { command: 'mock.logs', params: { lines: numberFlag(args, 'lines') } }
      }
      if (action === 'start') {
        return {
          command: 'mock.start',
          params: {
            port: numberFlag(args, 'port'),
            environment: flag(args, 'env')
          }
        }
      }
      if (action === 'stop') return { command: 'mock.stop', params: {} }
      if (action === 'clear-logs') return { command: 'mock.clearLogs', params: {} }
      throw new Error(
        '用法：devdock mock <status|start|stop|logs|clear-logs> [--port 3211] [--env 环境] [--lines 50]'
      )
    }
    default:
      throw new Error(`未知命令：${group ?? ''}；运行 devdock --help 查看用法`)
  }
}

function formatStatus(data: unknown): string {
  const state = data as {
    homeDir?: string
    services?: Array<{ kind: string; running: boolean; version: string; port: number; pid?: number }>
  }
  const lines = [state.homeDir ? `环境目录：${state.homeDir}` : '']
  for (const item of state.services ?? []) {
    lines.push(
      `${item.kind.padEnd(6)} ${(item.version || '未安装').padEnd(10)} ${String(item.port).padEnd(6)} ${
        item.running ? `运行中${item.pid ? ` PID ${item.pid}` : ''}` : '未启动'
      }`
    )
  }
  return lines.filter(Boolean).join('\n')
}

function formatResult(request: Request, data: unknown): string {
  if (request.command === 'system.status' || request.command === 'service.list') return formatStatus(data)
  if (request.command === 'service.status') {
    return Array.isArray(data)
      ? formatStatus({ services: data as never[] })
      : formatStatus({ services: [data as never] })
  }
  if (request.command === 'log.read') return (data as { text: string }).text
  if (request.command === 'system.doctor') {
    const result = data as { ok: boolean; checks: Array<{ label: string; ok: boolean; detail: string }> }
    return result.checks
      .map((check) => `${check.ok ? '[ok]' : '[!!]'} ${check.label}：${check.detail}`)
      .join('\n')
  }
  if (request.command === 'version.list') {
    const result = data as {
      active: Record<string, string>
      installed: Record<string, string[]>
    }
    return Object.keys(result.installed)
      .map((kind) => {
        const versions = result.installed[kind].map((version) =>
          version === result.active[kind] ? `${version}（默认）` : version
        )
        return `${kind.padEnd(6)} ${versions.length ? versions.join('，') : '未安装'}`
      })
      .join('\n')
  }
  if (request.command === 'site.list') {
    const result = data as {
      sites: Array<{ name: string; domains: string[]; port: number; phpVersion: string }>
    }
    if (!result.sites.length) return '还没有站点'
    return result.sites
      .map(
        (site) =>
          `${site.name}  ${site.domains.join(', ')}  :${site.port}  ${site.phpVersion || '静态'}`
      )
      .join('\n')
  }
  if (request.command === 'task.log') return (data as { text: string }).text
  if (request.command === 'task.list') {
    const result = data as {
      tasks: Array<{
        id: string
        siteId: string
        kind: string
        runner: string
        scriptId: string
        name: string
        command: string
        cron: string
        autoStart: boolean
      }>
      runtimes: Array<{
        taskId: string
        running: boolean
        pid?: number
        nextRunAt?: number
        lastExitCode?: number
        lastError?: string
        restarts: number
      }>
      scripts: Array<{ id: string; name: string; runner: string; command: string }>
    }
    if (!result.tasks.length) return '还没有站点任务'
    const runtimeOf = (id: string): (typeof result.runtimes)[number] | undefined =>
      result.runtimes.find((item) => item.taskId === id)
    const scriptOf = (id: string): (typeof result.scripts)[number] | undefined =>
      id ? result.scripts.find((item) => item.id === id) : undefined
    return result.tasks
      .map((task) => {
        const runtime = runtimeOf(task.id)
        const script = scriptOf(task.scriptId)
        const runner = script?.runner ?? task.runner
        const command = !task.scriptId
          ? task.command
          : task.command
            ? `${task.command}（覆盖脚本「${script?.name ?? '已删除'}」）`
            : `脚本「${script?.name ?? '已删除'}」：${script?.command ?? ''}`
        const schedule =
          task.kind === 'cron'
            ? describeCron(task.cron)
            : task.autoStart
              ? '随 DevDock 启动'
              : '手动启动'
        const status = runtime?.running
          ? `运行中${runtime.pid ? ` PID ${runtime.pid}` : ''}`
          : runtime?.lastError
            ? `失败：${runtime.lastError}`
            : '已停止'
        return `${task.name}  [${task.kind}/${runner}]  ${schedule}  ${status}  ${command}`
      })
      .join('\n')
  }
  if (request.command === 'script.list') {
    const result = data as {
      scripts: Array<{
        id: string
        name: string
        runner: string
        command: string
        note: string
      }>
    }
    if (!result.scripts.length) return '脚本库还是空的'
    return result.scripts
      .map(
        (script) =>
          `${script.name}  [${script.runner}]  ${script.command}${script.note ? `  （${script.note}）` : ''}  id=${script.id}`
      )
      .join('\n')
  }
  if (request.command === 'api.list') {
    const state = data as {
      collections: Array<{ name: string; children: unknown[] }>
      environments: Array<{ name: string }>
    }
    const lines = state.collections.length
      ? state.collections.map((item) => `${item.name}（${item.children.length} 个顶层节点）`)
      : ['还没有接口集合']
    lines.push(`环境：${state.environments.map((item) => item.name).join('、') || '无'}`)
    return lines.join('\n')
  }
  if (request.command === 'api.send') {
    const result = data as {
      ok: boolean
      status: number
      statusText: string
      url: string
      durationMs: number
      size: number
      body: string
      binary: boolean
      error?: string
      assertions: Array<{ passed: boolean; target: string; expected: string; actual: string }>
    }
    if (result.error) return `请求失败：${result.error}`
    const lines = [
      `${result.status} ${result.statusText}  ${result.durationMs}ms  ${result.size}B`,
      result.url
    ]
    for (const item of result.assertions) {
      lines.push(`${item.passed ? '[ok]' : '[!!]'} ${item.target} 期望 ${item.expected}，实际 ${item.actual}`)
    }
    if (!result.binary) lines.push('', result.body.slice(0, 8000))
    return lines.join('\n')
  }
  if (request.command === 'api.run') {
    const result = data as {
      total: number
      passed: number
      failed: number
      stopped: boolean
      items: Array<{ name: string; ok: boolean; status: number; durationMs: number; error?: string }>
    }
    return [
      `共 ${result.total} 个请求，通过 ${result.passed}，失败 ${result.failed}${result.stopped ? '（已停止）' : ''}`,
      ...result.items.map(
        (item) =>
          `${item.ok ? '[ok]' : '[!!]'} ${item.name}  ${item.status}  ${item.durationMs}ms${
            item.error ? `  ${item.error}` : ''
          }`
      )
    ].join('\n')
  }
  if (request.command === 'api.docs') {
    const result = data as { markdown: string; savedTo?: string }
    return result.savedTo ? `已写入 ${result.savedTo}\n\n${result.markdown}` : result.markdown
  }
  if (
    request.command === 'mock.status' ||
    request.command === 'mock.start' ||
    request.command === 'mock.stop' ||
    request.command === 'mock.clearLogs'
  ) {
    const status = data as {
      running: boolean
      port: number
      url: string
      routeCount: number
      requestCount: number
      environment: { name: string } | null
      collections: Array<{
        id: string
        name: string
        baseUrl: string
        requestCount: number
        targets: Array<{
          host: string
          baseUrl: string
          scopedBaseUrl: string
          requestCount: number
        }>
      }>
      duplicates: Array<{
        method: string
        host: string
        path: string
        requests: Array<{ id: string; name: string; collection: string }>
      }>
      hits: Array<{
        at: number
        method: string
        path: string
        status: number
        durationMs: number
        request?: string
      }>
    }
    const lines = [
      status.running ? `Mock 运行中  ${status.url}` : `Mock 未运行（端口 ${status.port}）`,
      `路由 ${status.routeCount} 条 / 请求 ${status.requestCount} 个${
        status.environment ? ` · 环境 ${status.environment.name}` : ''
      }`
    ]
    for (const item of status.collections) {
      lines.push(`集合「${item.name}」（${item.requestCount} 个请求）`)
      for (const target of item.targets) {
        lines.push(`  ${target.host || '相对路径'}  ${target.baseUrl}`)
      }
    }
    for (const item of status.duplicates) {
      const route = item.host ? `${item.host}${item.path}` : item.path
      lines.push(`同名接口：${item.method} ${route}（路径不变，默认第一个）`)
      item.requests.forEach((request, index) => {
        lines.push(
          `  ${request.collection} / ${request.name}${
            index === 0 ? '（默认）' : `  ?__request=${request.name}`
          }`
        )
      })
    }
    if (status.running && status.hits.length) {
      lines.push('最近命中：')
      for (const hit of status.hits.slice(0, 10)) {
        const time = new Date(hit.at).toLocaleTimeString('zh-CN', { hour12: false })
        lines.push(
          `${time}  ${hit.method} ${hit.path}  ${hit.status}  ${hit.durationMs}ms${
            hit.request ? `  ${hit.request}` : ''
          }`
        )
      }
    }
    return lines.join('\n')
  }
  if (request.command === 'mock.logs') {
    const hits = data as Array<{
      at: number
      method: string
      path: string
      status: number
      durationMs: number
      request?: string
      note?: string
    }>
    if (!hits.length) return '还没有命中记录'
    return hits
      .map((hit) => {
        const time = new Date(hit.at).toLocaleTimeString('zh-CN', { hour12: false })
        return `${time}  ${hit.method} ${hit.path}  ${hit.status}  ${hit.durationMs}ms${
          hit.request ? `  ${hit.request}` : ''
        }${hit.note ? `  ${hit.note}` : ''}`
      })
      .join('\n')
  }
  if (request.command === 'db.list') {
    const databases = (data as { databases: string[] }).databases
    return databases.length ? databases.join('\n') : '没有数据库'
  }
  if (request.command === 'db.accounts') {
    const accounts = data as Array<{ user: string; host: string }>
    return accounts.map((item) => `${item.user}@${item.host}`).join('\n') || '没有账号'
  }
  return JSON.stringify(data, null, 2)
}

const HELP = `DevDock 命令行（与界面共用命令内核）

用法：devdock <命令> [参数] [选项]

  status                          查看服务状态
  doctor                          环境自检
  commands                        命令清单与参数 Schema
  service list|status|start|stop|restart|start-all
  service start-version <kind> <version>
  version list|catalog|refresh [kind]
  version install <kind> <version>
  version import <kind> <zip 路径> [--version x.y.z]
  version default|activate <kind> <version>
  version set-port <kind> <port>
  version remove <kind> <version> --confirm <version> [--delete-data]
  site list|get|create|update|remove
  site 表单参数：--name --domain --project-dir --public-dir --php --node --port --index --nginx --notes --ssl
  site hosts apply|restore|preview
  site sync <站点> on|off
  task list [站点] | task add --site <站点> --kind cron|queue [--runner php|node] --name <名称> --command <参数>
  task add ... --script <脚本 id|名称> [--command <覆盖参数>]   引用脚本库，省略 --command 即跟随脚本
  script list | script add --name <名称> [--runner php|node] --command <参数> [--note 备注]
  script update <脚本> [--command ...] [--runner ...] [--note ...]
  script remove <脚本> --confirm <脚本名>                       被任务引用时拒绝删除
  task get <任务>
  task update <任务> [--command ...] [--cron ...] [--enable|--disable]
  task remove <任务> --confirm <任务名>
  task run|start|stop <任务>
  task log <任务> [--lines 200]
  gtask list | gtask add --cwd <绝对目录> --kind cron|queue --name <名称> --command <参数>
  gtask add ... [--runner php|node] [--script <脚本 id|名称>]   不依赖站点的全局任务
  gtask update <任务> [--cwd ...] [--command ...] [--cron ...] [--enable|--disable]
  gtask get|remove|run|start|stop|log <任务> [--lines 200]
  gtask remove <任务> --confirm <任务名>
  db overview|list|tables <库>|table <库> <表>
  db query "<只读 SQL>" [--database 库]
  db query-write "<SQL>" --database 库 --confirm <库>
  db dump <库> --path <文件>
  db import <库> <文件> --confirm <库>
  db create|drop <库>
  db accounts|logs
  db create-account --user u --password p --database 库 [--read-only]
  db drop-account --user u [--host localhost] --confirm u@localhost
  log read <nginx|php|mysql|redis> [--lines 200]
  node list | node catalog [--refresh]
  node install <版本> | node import <zip> [--version x.y.z]
  node default <版本> | node remove <版本> --confirm <版本>
  node registry [url] | node global on|off
  api list
  api get <请求 id|名称> [--collection 集合]
  api send <请求 id|名称|URL> [--env 环境] [--var k=v] [--method GET] [--header "K: V"] [--query k=v] [--body 文本] [--bearer token]
  api run <集合> [--env 环境] [--var k=v] [--no-stop-on-failure]
  api docs <集合> [--out docs\api.md]
  api import-curl "<curl 命令>"
  api import-openapi <openapi.json> [--name 集合名]
  api remove <节点 id> --confirm <节点名>
  mock status [--env 环境]
  mock start [--port 3211] [--env 环境]
  mock stop | mock logs [--lines 50] | mock clear-logs
  job list | job get <jobId> | job cancel <jobId>
  config get | config set --config @配置.json
  env status | env install-composer | env uninstall-composer
  env enable|disable <php|mysql|composer> --confirm <php|mysql|composer>
  mcp --token <AI token>          stdio 客户端转接到本地 /mcp

选项：
  --json          stdout 输出完整 JSON 信封
  --dry-run       只校验并返回将要执行的动作
  --confirm 目标  危险操作的确认目标
  --no-start      应用未运行时不要自动拉起
  --timeout 秒    单次请求超时（默认 600）
`

function exitCode(code: string): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 2
    case 'CONFLICT':
      return 3
    case 'CONFIRM_REQUIRED':
      return 4
    case 'FORBIDDEN':
      return 5
    case 'UNAVAILABLE':
      return 6
    default:
      return 1
  }
}

async function main(): Promise<number> {
  let args: ParsedArgs
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  if (args.boolean.has('help') || args.words.length === 0) {
    process.stdout.write(HELP)
    return 0
  }

  let info: ControlFile
  try {
    info = await connect(args.boolean.has('no-start'))
  } catch (error) {
    process.stderr.write(`错误 [UNAVAILABLE] ${error instanceof Error ? error.message : String(error)}\n`)
    return 6
  }

  if (args.words[0] === 'mcp') {
    const token = flag(args, 'token') ?? process.env.DEVDOCK_TOKEN
    if (!token) {
      process.stderr.write('错误 [INVALID_ARGUMENT] 缺少 AI token：请用 --token 或 DEVDOCK_TOKEN 传入\n')
      return 2
    }
    return runMcpProxy(info, token)
  }

  let request: Request
  try {
    request = await resolveRequest(args, info)
  } catch (error) {
    if (error instanceof CliError) {
      process.stderr.write(`错误 [${error.code}] ${error.message}\n`)
      return exitCode(error.code)
    }
    process.stderr.write(`错误 [INVALID_ARGUMENT] ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }

  const timeoutSec = numberFlag(args, 'timeout')
  let result: ControlResult
  try {
    result = await rpc(info, request.command, request.params, {
      dryRun: args.boolean.has('dry-run'),
      confirm: flag(args, 'confirm'),
      wait: !args.boolean.has('no-wait'),
      timeoutSec
    })
  } catch (error) {
    process.stderr.write(`错误 [UNAVAILABLE] 请求控制服务失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 6
  }

  let finalResult = result
  if (result.ok && isJobData(result.data)) {
    if (args.boolean.has('no-wait')) {
      finalResult = result
    } else {
      try {
        finalResult = await waitForJobAny(info, result.data.jobId, timeoutSec)
      } catch (error) {
        process.stderr.write(
          `错误 [UNAVAILABLE] 查询任务失败：${error instanceof Error ? error.message : String(error)}\n`
        )
        return 6
      }
    }
  }

  if (finalResult.ok && request.command === 'api.docs') {
    const out = flag(args, 'out')
    const markdown = (finalResult.data as { markdown?: string }).markdown ?? ''
    if (out) {
      writeFileSync(out, markdown, 'utf8')
      finalResult = { ...finalResult, data: { savedTo: out, markdown } }
    }
  }

  const asJson = args.boolean.has('json') || !process.stdout.isTTY
  if (asJson) {
    process.stdout.write(`${JSON.stringify(finalResult, null, 2)}\n`)
  } else if (finalResult.ok) {
    process.stdout.write(`${formatResult(request, finalResult.data)}\n`)
  }

  if (!finalResult.ok) {
    process.stderr.write(`错误 [${finalResult.error.code}] ${finalResult.error.message}\n`)
    for (const hint of finalResult.hints ?? []) process.stderr.write(`提示：${hint}\n`)
    return exitCode(finalResult.error.code)
  }
  return 0
}

void main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`错误 [INTERNAL] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
)
