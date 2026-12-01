/** 命令系统协议：主进程命令内核、本地控制服务与 CLI 共用 */

export type CommandErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'CONFIRM_REQUIRED'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'INTERNAL'

export interface ControlError {
  code: CommandErrorCode
  message: string
  details?: Record<string, unknown>
}

export interface ControlMeta {
  command: string
  durationMs: number
  source: string
  at: string
  dryRun?: boolean
}

export type ControlResult<T = unknown> =
  | { ok: true; data: T; meta: ControlMeta }
  | { ok: false; error: ControlError; hints?: string[]; meta?: ControlMeta }

/** config/control.json：CLI / MCP 连接本地控制服务所需的端口与 token */
export interface ControlFile {
  port: number
  token: string
  pid: number
  version: string
  startedAt: number
  url: string
}

/** system.commands 返回的单条命令说明 */
export interface CommandInfo {
  name: string
  summary: string
  risk: string
  scopes: string[]
  inputSchema: unknown
}
