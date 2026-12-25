import type { CommandErrorCode } from '../../shared/control'

export type CommandRisk = 'read' | 'write' | 'destructive' | 'system'
export type CommandSource = 'ipc' | 'cli' | 'mcp' | 'agent'

export type CommandScope =
  | 'system:read'
  | 'service:read'
  | 'service:write'
  | 'version:read'
  | 'version:write'
  | 'site:read'
  | 'site:write'
  | 'task:read'
  | 'task:write'
  | 'db:read'
  | 'db:write'
  | 'log:read'
  | 'config:read'
  | 'config:write'
  | 'env:read'
  | 'env:write'
  | 'api:read'
  | 'api:write'

export interface SchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
  description?: string
  enum?: string[]
  items?: SchemaProperty
  minimum?: number
  maximum?: number
  /** type=object 时的子字段，用于把嵌套输入描述给 CLI / MCP 客户端 */
  properties?: Record<string, SchemaProperty>
  required?: string[]
  additionalProperties?: boolean
}

export interface JsonSchema {
  type: 'object'
  properties: Record<string, SchemaProperty>
  required?: string[]
  additionalProperties?: boolean
}

export interface CommandContext {
  source: CommandSource
  /** 控制服务 token 名称；本地 CLI 固定为 local */
  token?: string
  dryRun: boolean
  /** 危险操作的确认目标；IPC 由界面自行确认，不校验该值 */
  confirm?: string
  wait: boolean
  timeoutSec?: number
}

export interface CommandDefinition<I = Record<string, unknown>, O = unknown> {
  name: string
  summary: string
  scopes: CommandScope[]
  risk: CommandRisk
  inputSchema: JsonSchema
  /** destructive 命令必须返回确认目标名；CLI 的 --confirm 要与它完全一致 */
  confirmTarget?: (input: I) => string
  /** 允许的额外确认别名，例如站点域名 */
  confirmAliases?: (input: I) => string[]
  handler: (input: I, ctx: CommandContext) => Promise<O> | O
}

/** 命令内核抛出的稳定错误；dispatch 会把它转成错误信封 */
export class CommandError extends Error {
  code: CommandErrorCode
  details?: Record<string, unknown>
  hints?: string[]

  constructor(
    code: CommandErrorCode,
    message: string,
    details?: Record<string, unknown>,
    hints?: string[]
  ) {
    super(message)
    this.name = 'CommandError'
    this.code = code
    this.details = details
    this.hints = hints
  }
}

export function invalidArgument(message: string): CommandError {
  return new CommandError('INVALID_ARGUMENT', message)
}

export function notFound(message: string): CommandError {
  return new CommandError('NOT_FOUND', message)
}

export function conflict(message: string): CommandError {
  return new CommandError('CONFLICT', message)
}

export function unavailable(message: string): CommandError {
  return new CommandError('UNAVAILABLE', message)
}
