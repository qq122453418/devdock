import { globalCommandsState, setGlobalCommand } from '../services/env-path'
import { resolveActive } from '../services/runtime-manager'
import type { GlobalCommandKind } from '../../shared/types'
import { notFound, type CommandDefinition } from './types'

const KIND_PROPERTY = {
  type: 'string' as const,
  enum: ['php', 'mysql'],
  description: '命令类型'
}

export const envCommands: CommandDefinition<any, any>[] = [
  {
    name: 'env.status',
    summary: '查看 PHP / MySQL 全局命令是否已加入当前用户 PATH',
    scopes: ['env:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => globalCommandsState()
  },
  {
    name: 'env.enable',
    summary: '把命令入口加入当前用户 PATH；需要确认命令类型',
    scopes: ['env:write'],
    risk: 'system',
    confirmTarget: (input: { kind: GlobalCommandKind }) => input.kind,
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: async (input: { kind: GlobalCommandKind }, ctx) => {
      if (!resolveActive(input.kind)) throw notFound(`还没有安装 ${input.kind}，安装后再开启全局命令`)
      if (ctx.dryRun) return { dryRun: true, action: 'env.enable', kind: input.kind }
      return setGlobalCommand(input.kind, true)
    }
  },
  {
    name: 'env.disable',
    summary: '从当前用户 PATH 移除命令入口；需要确认命令类型',
    scopes: ['env:write'],
    risk: 'system',
    confirmTarget: (input: { kind: GlobalCommandKind }) => input.kind,
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: async (input: { kind: GlobalCommandKind }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'env.disable', kind: input.kind }
      return setGlobalCommand(input.kind, false)
    }
  }
]
