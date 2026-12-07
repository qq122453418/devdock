import { composerInstalled, installComposer, uninstallComposer } from '../services/composer'
import { globalCommandsState, setGlobalCommand } from '../services/env-path'
import { resolveActive } from '../services/runtime-manager'
import type { GlobalCommandKind } from '../../shared/types'
import { notFound, type CommandDefinition } from './types'

type EnvCommandKind = Exclude<GlobalCommandKind, 'node'>

const KIND_PROPERTY = {
  type: 'string' as const,
  enum: ['php', 'mysql', 'composer'],
  description: '命令类型'
}

export const envCommands: CommandDefinition<any, any>[] = [
  {
    name: 'env.status',
    summary: '查看 PHP / MySQL / Composer 全局命令是否已加入当前用户 PATH',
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
    confirmTarget: (input: { kind: EnvCommandKind }) => input.kind,
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: async (input: { kind: EnvCommandKind }, ctx) => {
      if (input.kind === 'composer') {
        if (!composerInstalled()) throw notFound('还没有安装 Composer，安装后再开启全局命令')
        if (!resolveActive('php')) throw notFound('Composer 需要 PHP，请先安装并设置默认 PHP 版本')
      } else if (!resolveActive(input.kind)) {
        throw notFound(`还没有安装 ${input.kind}，安装后再开启全局命令`)
      }
      if (ctx.dryRun) return { dryRun: true, action: 'env.enable', kind: input.kind }
      return setGlobalCommand(input.kind, true)
    }
  },
  {
    name: 'env.disable',
    summary: '从当前用户 PATH 移除命令入口；需要确认命令类型',
    scopes: ['env:write'],
    risk: 'system',
    confirmTarget: (input: { kind: EnvCommandKind }) => input.kind,
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: async (input: { kind: EnvCommandKind }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'env.disable', kind: input.kind }
      return setGlobalCommand(input.kind, false)
    }
  },
  {
    name: 'env.installComposer',
    summary: '下载并安装 Composer（需要先安装 PHP）',
    scopes: ['env:write'],
    risk: 'system',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, unknown>, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'env.installComposer' }
      await installComposer()
      return globalCommandsState()
    }
  },
  {
    name: 'env.uninstallComposer',
    summary: '卸载 Composer：移出 PATH 并删除 phar；保留 data/composer 全局缓存',
    scopes: ['env:write'],
    risk: 'system',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, unknown>, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'env.uninstallComposer' }
      await setGlobalCommand('composer', false)
      uninstallComposer()
      return globalCommandsState()
    }
  }
]
