import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { logsDir } from '../paths'
import type { CommandInfo, ControlMeta, ControlResult } from '../../shared/control'
import {
  CommandError,
  type CommandContext,
  type CommandDefinition,
  type CommandRisk,
  type CommandSource,
  type JsonSchema
} from './types'

const definitions = new Map<string, CommandDefinition<Record<string, unknown>, unknown>>()

export function registerCommands(list: CommandDefinition<any, any>[]): void {
  for (const definition of list as CommandDefinition<Record<string, unknown>, unknown>[]) {
    definitions.set(definition.name, definition)
  }
}

export function listCommandInfo(): CommandInfo[] {
  return [...definitions.values()]
    .map((definition) => ({
      name: definition.name,
      summary: definition.summary,
      risk: definition.risk,
      scopes: definition.scopes,
      inputSchema: definition.inputSchema
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** 只允许单条只读 SQL；SELECT 的 INTO OUTFILE / DUMPFILE 会落盘，直接拒绝 */
export function assertReadOnlySql(sql: string): string {
  const text = sql.trim()
  if (!text) throw new CommandError('INVALID_ARGUMENT', 'SQL 不能为空')
  const body = text.replace(/;+\s*$/, '')
  if (body.includes(';')) throw new CommandError('INVALID_ARGUMENT', '只允许执行单条 SQL')
  if (!/^(select|show|explain|describe)\b/i.test(body)) {
    throw new CommandError('INVALID_ARGUMENT', '只允许 SELECT / SHOW / EXPLAIN / DESCRIBE')
  }
  if (/\binto\s+(outfile|dumpfile)\b/i.test(body)) {
    throw new CommandError('INVALID_ARGUMENT', '不允许使用 INTO OUTFILE / DUMPFILE 写文件')
  }
  return text
}

function typeMatches(expected: string, value: unknown): boolean {
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (expected === 'array') return Array.isArray(value)
  if (expected === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  return typeof value === expected
}

function validateValue(name: string, schema: JsonSchema['properties'][string], value: unknown): string | null {
  if (!typeMatches(schema.type, value)) return `参数 ${name} 需要为 ${schema.type}`
  if (schema.enum && typeof value === 'string' && !schema.enum.includes(value)) {
    return `参数 ${name} 只能是 ${schema.enum.join(' / ')}`
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    const num = value as number
    if (schema.minimum !== undefined && num < schema.minimum) return `参数 ${name} 不能小于 ${schema.minimum}`
    if (schema.maximum !== undefined && num > schema.maximum) return `参数 ${name} 不能大于 ${schema.maximum}`
  }
  if (schema.type === 'array' && schema.items) {
    const items = value as unknown[]
    for (const item of items) {
      const problem = validateValue(`${name}[]`, schema.items, item)
      if (problem) return problem
    }
  }
  if (schema.type === 'object' && schema.properties) {
    const record = value as Record<string, unknown>
    for (const key of schema.required ?? []) {
      if (record[key] === undefined || record[key] === null) return `缺少参数 ${name}.${key}`
    }
    for (const [key, item] of Object.entries(record)) {
      if (item === undefined) continue
      const property = schema.properties[key]
      if (!property) {
        if (schema.additionalProperties === false) return `未知参数 ${name}.${key}`
        continue
      }
      const problem = validateValue(`${name}.${key}`, property, item)
      if (problem) return problem
    }
  }
  return null
}

function validateInput(schema: JsonSchema, input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new CommandError('INVALID_ARGUMENT', '参数必须是对象')
  }
  const params = input as Record<string, unknown>
  for (const key of schema.required ?? []) {
    if (params[key] === undefined || params[key] === null) {
      throw new CommandError('INVALID_ARGUMENT', `缺少参数 ${key}`)
    }
  }
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    const property = schema.properties[key]
    if (!property) {
      if (schema.additionalProperties === false) {
        throw new CommandError('INVALID_ARGUMENT', `未知参数 ${key}`)
      }
      continue
    }
    const problem = validateValue(key, property, value)
    if (problem) throw new CommandError('INVALID_ARGUMENT', problem)
  }
  return params
}

/** 把 service 层抛出的普通错误归到稳定错误码，便于 CLI 决定退出码 */
function classify(error: unknown): CommandError {
  if (error instanceof CommandError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (/尚未安装|不存在|还没有安装|没有可用|找不到/.test(message)) {
    return new CommandError('NOT_FOUND', message)
  }
  if (/占用|冲突|端口|仍在使用|已存在/.test(message)) {
    return new CommandError('CONFLICT', message)
  }
  if (/请先启动|不可用/.test(message)) {
    return new CommandError('UNAVAILABLE', message)
  }
  return new CommandError('INTERNAL', message)
}

const SECRET_KEY = /pass|token|secret|authorization|password/i

export function redactCommandArgs(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[deep]'
  if (Array.isArray(value)) return value.map((item) => redactCommandArgs(item, depth + 1))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  // 键值对形式的敏感项（如请求头 Authorization、变量 secret）
  if (
    typeof record.key === 'string' &&
    SECRET_KEY.test(record.key) &&
    typeof record.value === 'string'
  ) {
    return { ...record, value: '***' }
  }
  for (const [key, item] of Object.entries(record)) {
    if (SECRET_KEY.test(key)) {
      result[key] = '***'
      continue
    }
    if (key === 'sql' && typeof item === 'string') {
      result[key] = {
        head: item.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? '',
        hash: createHash('sha256').update(item).digest('hex').slice(0, 12)
      }
      continue
    }
    result[key] = redactCommandArgs(item, depth + 1)
  }
  return result
}

interface AuditEntry {
  ts: string
  source: CommandSource
  token?: string
  command: string
  args: unknown
  dryRun: boolean
  confirmation?: string
  ok: boolean
  error?: string
  durationMs: number
}

const AUDIT_FILE = (): string => join(logsDir, 'control.log')
const AUDIT_MAX_BYTES = 5 * 1024 * 1024

function rotateAudit(file: string): void {
  try {
    if (!existsSync(file) || statSync(file).size < AUDIT_MAX_BYTES) return
    for (let index = 3; index >= 1; index--) {
      const source = index === 1 ? file : `${file}.${index - 1}`
      const target = `${file}.${index}`
      if (!existsSync(source)) continue
      if (existsSync(target)) unlinkSync(target)
      renameSync(source, target)
    }
  } catch {
    // 轮转失败不影响命令执行
  }
}

function writeAudit(entry: AuditEntry): void {
  try {
    mkdirSync(logsDir, { recursive: true })
    const file = AUDIT_FILE()
    rotateAudit(file)
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // 审计写入失败不阻塞命令
  }
}

export function auditJobEvent(input: {
  source: CommandSource
  token?: string
  command: string
  args: unknown
  ok: boolean
  canceled?: boolean
  durationMs: number
  error?: string
}): void {
  writeAudit({
    ts: new Date().toISOString(),
    source: input.source,
    token: input.token,
    command: input.command,
    args: redactCommandArgs(input.args),
    dryRun: false,
    confirmation: input.canceled ? 'canceled' : 'not-required',
    ok: input.ok,
    error: input.error,
    durationMs: input.durationMs
  })
}

/** 写操作串行：避免两个命令同时改同一份配置 */
let writeTail: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = writeTail.then(task, task)
  writeTail = next.catch(() => undefined)
  return next
}

export interface DispatchOptions {
  source?: CommandSource
  token?: string
  dryRun?: boolean
  confirm?: string
  wait?: boolean
  timeoutSec?: number
  /** token 允许的 scope；省略表示不检查（GUI IPC） */
  scopes?: string[]
  /** trusted 档位或该 token 的信任窗口：跳过 GUI 确认弹窗 */
  allowDestructive?: boolean
  /** MCP 调用危险操作时请求 GUI 确认 */
  requestConfirmation?: (request: {
    command: string
    target: string
    risk: string
    args: unknown
  }) => Promise<'approved' | 'denied' | 'timeout'>
}

function metaOf(
  context: CommandContext,
  command: string,
  startedAt: number,
  dryRun: boolean
): ControlMeta {
  return {
    command,
    durationMs: Date.now() - startedAt,
    source: context.source,
    at: new Date(startedAt).toISOString(),
    dryRun: dryRun || undefined
  }
}

export async function dispatch(
  name: string,
  params: unknown,
  options: DispatchOptions = {}
): Promise<ControlResult> {
  const startedAt = Date.now()
  const context: CommandContext = {
    source: options.source ?? 'cli',
    token: options.token,
    dryRun: options.dryRun === true,
    confirm: options.confirm,
    wait: options.wait !== false,
    timeoutSec: options.timeoutSec
  }
  const definition = definitions.get(name)
  if (!definition) {
    const error = new CommandError('NOT_FOUND', `未知命令：${name}`)
    return {
      ok: false,
      error: { code: error.code, message: error.message },
      hints: ['运行 devdock commands 查看可用命令'],
      meta: metaOf(context, name, startedAt, context.dryRun)
    }
  }

  const risk = definition.risk as CommandRisk
  const allowedScopes = options.scopes
  let input: Record<string, unknown>
  let confirmation = 'not-required'
  try {
    input = validateInput(definition.inputSchema, params)
    if (
      allowedScopes &&
      !definition.scopes.every((scope) => allowedScopes.includes(scope))
    ) {
      throw new CommandError('FORBIDDEN', `当前 token 没有执行 ${name} 的权限`, {
        command: name,
        requiredScopes: definition.scopes
      })
    }
    if (risk === 'destructive' && context.source !== 'ipc') {
      const target = definition.confirmTarget ? definition.confirmTarget(input) : ''
      if (!target) {
        throw new CommandError('CONFIRM_REQUIRED', `${name} 需要确认，但当前参数无法确定确认目标`, {
          command: name
        })
      }
      if (context.source === 'cli') {
        const accepted = new Set(
          [target, ...(definition.confirmAliases ? definition.confirmAliases(input) : [])].filter(Boolean)
        )
        if (!context.confirm || !accepted.has(context.confirm)) {
          throw new CommandError(
            'CONFIRM_REQUIRED',
            `${name} 会修改或删除「${target}」，需要显式确认`,
            { command: name, target },
            [`重试时加上 --confirm ${target}`, '在 GUI 中操作可跳过命令行确认']
          )
        }
        confirmation = 'approved'
      } else if (options.allowDestructive) {
        confirmation = 'trusted'
      } else {
        const decision = options.requestConfirmation
          ? await options.requestConfirmation({
              command: name,
              target,
              risk,
              args: redactCommandArgs(input)
            })
          : 'timeout'
        if (decision === 'denied') {
          confirmation = 'denied'
          throw new CommandError('FORBIDDEN', `用户拒绝了 ${name} 的操作`, { command: name, target })
        }
        if (decision === 'timeout') {
          confirmation = 'timeout'
          throw new CommandError(
            'CONFIRM_REQUIRED',
            `${name} 需要用户在 DevDock 窗口中确认`,
            { command: name, target, reason: 'timeout' },
            ['在 DevDock 窗口的授权弹窗中允许一次，或为该 token 开启信任']
          )
        }
        confirmation = 'approved'
      }
    } else if (risk === 'destructive') {
      confirmation = 'gui'
    }
  } catch (error) {
    const failure = classify(error)
    writeAudit({
      ts: new Date().toISOString(),
      source: context.source,
      token: context.token,
      command: name,
      args: redactCommandArgs(params),
      dryRun: context.dryRun,
      confirmation,
      ok: false,
      error: failure.message,
      durationMs: Date.now() - startedAt
    })
    return {
      ok: false,
      error: { code: failure.code, message: failure.message, details: failure.details },
      hints: failure.hints,
      meta: metaOf(context, name, startedAt, context.dryRun)
    }
  }

  const execute = (): Promise<unknown> => Promise.resolve(definition.handler(input, context))
  try {
    const data = risk === 'read' || context.dryRun ? await execute() : await enqueue(execute)
    writeAudit({
      ts: new Date().toISOString(),
      source: context.source,
      token: context.token,
      command: name,
      args: redactCommandArgs(input),
      dryRun: context.dryRun,
      confirmation,
      ok: true,
      durationMs: Date.now() - startedAt
    })
    return { ok: true, data, meta: metaOf(context, name, startedAt, context.dryRun) }
  } catch (error) {
    const failure = classify(error)
    writeAudit({
      ts: new Date().toISOString(),
      source: context.source,
      token: context.token,
      command: name,
      args: redactCommandArgs(input),
      dryRun: context.dryRun,
      confirmation,
      ok: false,
      error: failure.message,
      durationMs: Date.now() - startedAt
    })
    return {
      ok: false,
      error: { code: failure.code, message: failure.message, details: failure.details },
      hints: failure.hints,
      meta: metaOf(context, name, startedAt, context.dryRun)
    }
  }
}
