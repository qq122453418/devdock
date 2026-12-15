import { manager } from '../services/process-manager'
import { buildState, rememberRunning } from '../services/app-state'
import { isInstalled, resolveActive } from '../services/runtime-manager'
import type { ServiceKind } from '../../shared/types'
import { notFound, type CommandDefinition } from './types'

const KIND_PROPERTY = {
  type: 'string' as const,
  enum: ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'],
  description: '服务类型'
}

interface KindInput {
  kind: ServiceKind
}

interface VersionInput extends KindInput {
  version: string
}

export const serviceCommands: CommandDefinition<any, any>[] = [
  {
    name: 'service.list',
    summary: '列出各服务的运行状态',
    scopes: ['service:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => manager.getStatuses()
  },
  {
    name: 'service.status',
    summary: '查看单个或全部服务状态',
    scopes: ['service:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { kind: { ...KIND_PROPERTY, description: '省略时返回全部服务' } }
    },
    handler: async (input: { kind?: ServiceKind }) => {
      const statuses = await manager.getStatuses()
      if (!input.kind) return statuses
      const status = statuses.find((item) => item.kind === input.kind)
      if (!status) throw notFound(`未知服务：${input.kind}`)
      return status
    }
  },
  {
    name: 'service.start',
    summary: '启动服务（PHP / MySQL / Redis 启动默认版本）',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        wait: { type: 'boolean', description: '等待就绪，默认 true' }
      },
      required: ['kind']
    },
    handler: async (input: KindInput, ctx) => {
      const version = resolveActive(input.kind)
      if (!version) throw notFound(`${input.kind} 还没有安装任何版本`)
      if (ctx.dryRun) return { dryRun: true, action: 'service.start', kind: input.kind, version }
      await manager.start(input.kind)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'service.startVersion',
    summary: '启动指定版本的 PHP / MySQL / Redis',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY, version: { type: 'string' } },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput, ctx) => {
      if (input.kind === 'nginx') {
        throw notFound('Nginx 只有一个实例，请使用 service.start')
      }
      if (!isInstalled(input.kind, input.version)) {
        throw notFound(`${input.kind} ${input.version} 尚未安装`)
      }
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'service.startVersion',
          kind: input.kind,
          version: input.version
        }
      }
      await manager.startVersion(input.kind, input.version)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'service.stop',
    summary: '停止服务（PHP / MySQL / Redis 停止全部版本实例）',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: { kind: KIND_PROPERTY }, required: ['kind'] },
    handler: async (input: KindInput, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'service.stop', kind: input.kind }
      await manager.stop(input.kind)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'service.stopVersion',
    summary: '停止指定版本的 PHP / MySQL / Redis',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY, version: { type: 'string' } },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput, ctx) => {
      if (input.kind === 'nginx') throw notFound('Nginx 只有一个实例，请使用 service.stop')
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'service.stopVersion',
          kind: input.kind,
          version: input.version
        }
      }
      await manager.stopVersion(input.kind, input.version)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'service.restart',
    summary: '重启服务并恢复重启前运行的版本',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: { kind: KIND_PROPERTY }, required: ['kind'] },
    handler: async (input: KindInput, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'service.restart', kind: input.kind }
      await manager.restart(input.kind)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'service.restartVersion',
    summary: '重启指定版本；该版本未运行时不启动，返回 restarted=false',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY, version: { type: 'string' } },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput, ctx) => {
      if (input.kind === 'nginx') throw notFound('Nginx 只有一个实例，请使用 service.restart')
      const running = manager.isVersionRunning(input.kind, input.version)
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'service.restartVersion',
          kind: input.kind,
          version: input.version,
          restarted: running
        }
      }
      if (!running) return { restarted: false }
      await manager.stopVersion(input.kind, input.version)
      await manager.startVersion(input.kind, input.version)
      rememberRunning()
      return { restarted: true }
    }
  },
  {
    name: 'service.startAll',
    summary: '依次启动全部已安装服务，返回失败原因',
    scopes: ['service:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, never>, ctx) => {
      if (ctx.dryRun) {
        const kinds = (['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'] as ServiceKind[]).filter((kind) =>
          resolveActive(kind)
        )
        return { dryRun: true, action: 'service.startAll', kinds }
      }
      const failed = await manager.startAll()
      rememberRunning()
      return { state: await buildState(), failed }
    }
  }
]
