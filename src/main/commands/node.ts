import { existsSync } from 'node:fs'
import {
  cancelNodeDownload,
  downloadAndInstallNode,
  installNodeZip,
  nodeState,
  normalizeNodeVersion,
  refreshNodeCatalog,
  removeNodeVersion,
  setDefaultNode,
  setNodeRegistry
} from '../services/node-manager'
import { setGlobalCommand } from '../services/env-path'
import { startJob } from '../services/jobs'
import { auditJobEvent } from './registry'
import { invalidArgument, notFound, type CommandDefinition } from './types'

interface VersionInput {
  version: string
}

function validVersion(version: unknown): string {
  try {
    return normalizeNodeVersion(version)
  } catch (error) {
    throw invalidArgument((error as Error).message)
  }
}

export const nodeCommands: CommandDefinition<any, any>[] = [
  {
    name: 'node.state',
    summary: 'Node 版本、默认版本、在线目录、npm 镜像与全局命令状态',
    scopes: ['env:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => nodeState()
  },
  {
    name: 'node.refreshCatalog',
    summary: '抓取 nodejs.org 官方版本目录（最新 LTS + 最新两个版本）',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, never>, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'node.refreshCatalog' }
      await refreshNodeCatalog()
      return nodeState()
    }
  },
  {
    name: 'node.install',
    summary: '下载并安装指定 Node 版本，返回 jobId',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string', description: '例如 22.12.0（可带 v 前缀）' } },
      required: ['version']
    },
    handler: (input: VersionInput, ctx) => {
      const version = validVersion(input.version)
      if (ctx.dryRun) return { dryRun: true, action: 'node.install', version }
      const job = startJob({
        command: 'node.install',
        meta: { version },
        cancel: () => cancelNodeDownload(),
        run: async ({ signal, progress }) => {
          await downloadAndInstallNode(version, (update) => {
            progress({
              percent: update.percent,
              received: update.received,
              total: update.total,
              message: update.error ? update.error : update.done ? '安装中…' : '下载中…'
            })
          })
          if (signal.aborted) throw new Error('已取消下载')
          return { version }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'node.install',
            args: { version },
            ok: record.status === 'succeeded',
            canceled: record.status === 'canceled',
            durationMs: (record.finishedAt ?? Date.now()) - record.startedAt,
            error: record.error
          })
      })
      return { jobId: job.id, status: job.status }
    }
  },
  {
    name: 'node.import',
    summary: '从本地官方 zip 安装 Node 版本，返回 jobId',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'node-v<version>-win-x64.zip 的绝对路径' },
        version: { type: 'string', description: '可选；省略时从文件名识别' }
      },
      required: ['path']
    },
    handler: (input: { path: string; version?: string }, ctx) => {
      const path = String(input.path ?? '').trim()
      if (!path) throw invalidArgument('缺少 zip 路径')
      if (!existsSync(path)) throw notFound(`安装包不存在：${path}`)
      const version = input.version ? validVersion(input.version) : undefined
      if (ctx.dryRun) return { dryRun: true, action: 'node.import', path, version: version ?? '(从文件名识别)' }
      const job = startJob({
        command: 'node.import',
        meta: { path, version },
        run: async ({ progress }) => {
          progress({ message: '解压安装中…' })
          const target = await installNodeZip(path, version)
          return { target }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'node.import',
            args: { path, version },
            ok: record.status === 'succeeded',
            canceled: record.status === 'canceled',
            durationMs: (record.finishedAt ?? Date.now()) - record.startedAt,
            error: record.error
          })
      })
      return { jobId: job.id, status: job.status }
    }
  },
  {
    name: 'node.remove',
    summary: '删除已安装的 Node 版本',
    scopes: ['env:write'],
    risk: 'destructive',
    confirmTarget: (input: VersionInput) => normalizeNodeVersion(input.version),
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string', description: '要删除的版本' } },
      required: ['version']
    },
    handler: async (input: VersionInput, ctx) => {
      const version = validVersion(input.version)
      if (ctx.dryRun) return { dryRun: true, action: 'node.remove', version }
      await removeNodeVersion(version)
      return nodeState()
    }
  },
  {
    name: 'node.setDefault',
    summary: '设置默认 Node 版本并切换全局命令入口',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string', description: '已安装的版本' } },
      required: ['version']
    },
    handler: async (input: VersionInput, ctx) => {
      const version = validVersion(input.version)
      if (ctx.dryRun) return { dryRun: true, action: 'node.setDefault', version }
      await setDefaultNode(version)
      return nodeState()
    }
  },
  {
    name: 'node.setRegistry',
    summary: '写入 npm 镜像到 %USERPROFILE%\\.npmrc',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        registry: { type: 'string', description: 'https 地址，例如 https://registry.npmmirror.com/' }
      },
      required: ['registry']
    },
    handler: async (input: { registry: string }, ctx) => {
      const registry = String(input.registry ?? '').trim()
      if (!/^https?:\/\/[^\s]+$/i.test(registry)) throw invalidArgument('npm 镜像必须是 http(s) 地址')
      if (ctx.dryRun) return { dryRun: true, action: 'node.setRegistry', registry }
      await setNodeRegistry(registry)
      return nodeState()
    }
  },
  {
    name: 'node.setGlobal',
    summary: '开启 / 关闭当前用户 PATH 中的 Node 全局命令',
    scopes: ['env:write'],
    risk: 'system',
    confirmTarget: () => 'node',
    inputSchema: {
      type: 'object',
      properties: { enabled: { type: 'boolean', description: 'true 加入 PATH，false 移除' } },
      required: ['enabled']
    },
    handler: async (input: { enabled: boolean }, ctx) => {
      if (typeof input.enabled !== 'boolean') throw invalidArgument('enabled 必须是布尔值')
      if (ctx.dryRun) return { dryRun: true, action: 'node.setGlobal', enabled: input.enabled }
      await setGlobalCommand('node', input.enabled)
      return nodeState()
    }
  }
]
