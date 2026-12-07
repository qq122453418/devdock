import { manager } from '../services/process-manager'
import type { ServiceKind } from '../../shared/types'
import type { CommandDefinition } from './types'

export const logCommands: CommandDefinition<any, any>[] = [
  {
    name: 'log.read',
    summary: '读取服务日志末尾若干行（MySQL 合并错误日志）',
    scopes: ['log:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'], description: '服务类型' },
        lines: { type: 'integer', minimum: 1, maximum: 5000, description: '默认 300' }
      },
      required: ['kind']
    },
    handler: (input: { kind: ServiceKind; lines?: number }) => {
      const lines = Math.min(Math.max(input.lines ?? 300, 1), 5000)
      return { kind: input.kind, lines, text: manager.readLog(input.kind, lines) }
    }
  }
]
