import {
  clearMongoPorts,
  clearMysqlPorts,
  clearPhpPorts,
  clearPostgresPorts,
  clearRedisPorts,
  getSettings,
  setPort,
  setVersionPort
} from '../store'
import { existsSync } from 'node:fs'
import { manager } from '../services/process-manager'
import { buildState, refreshAfterInstall, rememberRunning } from '../services/app-state'
import {
  activate,
  catalogFetchedAt,
  catalogOf,
  installZip,
  isInstalled,
  listInstalled,
  resolveActive
} from '../services/runtime-manager'
import { cancelDownload, downloadAndInstall } from '../services/downloader'
import { startJob } from '../services/jobs'
import { removeVersion } from '../services/version-remove'
import { refreshCatalog } from '../services/version-source'
import { ensurePhpPorts } from '../services/php-ports'
import { ensureMysqlPorts } from '../services/mysql-ports'
import { ensureRedisPorts } from '../services/redis-ports'
import { ensureMongoPorts } from '../services/mongo-ports'
import { ensurePostgresPorts } from '../services/postgres-ports'
import { writeNginxConf, nginxPort } from '../services/config-generator'
import { syncGlobalCommands } from '../services/env-path'
import type { ServiceKind } from '../../shared/types'
import { auditJobEvent } from './registry'
import { conflict, invalidArgument, notFound, type CommandDefinition } from './types'

const KIND_PROPERTY = {
  type: 'string' as const,
  enum: ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'],
  description: '服务类型'
}

const KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql']

interface KindInput {
  kind: ServiceKind
}

interface VersionInput extends KindInput {
  version: string
}

interface VersionPortInput extends VersionInput {
  port: number
}

function requireInstalled(kind: ServiceKind, version: string): void {
  if (!isInstalled(kind, version)) throw notFound(`${kind} ${version} 尚未安装`)
}

function validVersion(kind: ServiceKind, version: string): void {
  const pattern = kind === 'mysql' ? /^\d+\.\d+\.\d+(?:\.\d+)?$/ : /^\d+\.\d+\.\d+$/
  if (!pattern.test(version)) {
    throw invalidArgument(
      kind === 'mysql' ? 'MySQL 版本号应为 x.y.z 或 x.y.z.w' : '版本号格式应为 x.y.z'
    )
  }
}

/** 手动改端口前只校验配置层冲突；端口被外部程序占用由启动预检兜底 */
function assertPortAvailable(kind: ServiceKind, version: string, port: number): void {
  if (port === nginxPort()) throw invalidArgument(`端口 ${port} 已被 Nginx 使用，请换一个`)
  const settings = getSettings()
  if (port === settings.config.service.sslPort) {
    throw invalidArgument(`端口 ${port} 已被 HTTPS 占用，请换一个`)
  }
  const site = settings.sites.find((item) => item.port === port)
  if (site) throw conflict(`端口 ${port} 已被站点「${site.name}」占用`)
  const maps: Array<[ServiceKind, Record<string, number>]> = [
    ['php', settings.phpPorts],
    ['mysql', settings.mysqlPorts],
    ['redis', settings.redisPorts],
    ['mongodb', settings.mongoPorts],
    ['postgresql', settings.postgresPorts]
  ]
  for (const [otherKind, map] of maps) {
    for (const [otherVersion, otherPort] of Object.entries(map)) {
      if (otherKind === kind && otherVersion === version) continue
      if (otherPort === port) throw conflict(`端口 ${port} 已被 ${otherKind} ${otherVersion} 使用`)
    }
    if (otherKind !== kind && settings.ports[otherKind] === port) {
      throw conflict(`端口 ${port} 是 ${otherKind} 的基端口，已被占用`)
    }
  }
}

/** 切换默认版本（不启停）：与界面 version:set-default 行为一致 */
async function setDefaultVersion(kind: ServiceKind, version: string): Promise<void> {
  activate(kind, version)
  if (kind === 'php') {
    await ensurePhpPorts()
    writeNginxConf()
    await syncGlobalCommands().catch(() => undefined)
  } else if (kind === 'mysql') {
    await ensureMysqlPorts()
    await syncGlobalCommands().catch(() => undefined)
  } else if (kind === 'redis') {
    await ensureRedisPorts()
  } else if (kind === 'mongodb') {
    await ensureMongoPorts()
  }
}

export const versionCommands: CommandDefinition<any, any>[] = [
  {
    name: 'version.list',
    summary: '列出已安装版本、默认版本、端口与在线目录',
    scopes: ['version:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { ...KIND_PROPERTY, description: '省略时返回全部服务' }
      }
    },
    handler: (input: { kind?: ServiceKind }) => {
      const settings = getSettings()
      const kinds = input.kind ? [input.kind] : KINDS
      return {
        active: Object.fromEntries(kinds.map((kind) => [kind, resolveActive(kind)])),
        installed: Object.fromEntries(kinds.map((kind) => [kind, listInstalled(kind)])),
        ports: {
          nginx: nginxPort(),
          php: settings.ports.php,
          mysql: settings.ports.mysql,
          redis: settings.ports.redis,
          mongodb: settings.ports.mongodb
        },
        versionPorts: {
          php: { ...settings.phpPorts },
          mysql: { ...settings.mysqlPorts },
          redis: { ...settings.redisPorts },
          mongodb: { ...settings.mongoPorts }
        },
        catalog: Object.fromEntries(
          kinds.map((kind) => [
            kind,
            { items: catalogOf(kind), fetchedAt: catalogFetchedAt(kind) ?? null }
          ])
        )
      }
    }
  },
  {
    name: 'version.catalog',
    summary: '读取在线版本目录缓存',
    scopes: ['version:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: (input: KindInput) => ({
      kind: input.kind,
      items: catalogOf(input.kind),
      fetchedAt: catalogFetchedAt(input.kind) ?? null
    })
  },
  {
    name: 'version.refreshCatalog',
    summary: '重新抓取在线版本目录',
    scopes: ['version:read'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY },
      required: ['kind']
    },
    handler: async (input: KindInput, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'version.refreshCatalog', kind: input.kind }
      await refreshCatalog(input.kind)
      return { kind: input.kind, items: catalogOf(input.kind), fetchedAt: catalogFetchedAt(input.kind) ?? null }
    }
  },
  {
    name: 'version.install',
    summary: '下载并安装指定版本，返回 jobId（进度用 job.get 查询）',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        version: { type: 'string', description: '例如 8.4.28 / 9.7.4.1' }
      },
      required: ['kind', 'version']
    },
    handler: (input: VersionInput, ctx) => {
      validVersion(input.kind, input.version)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'version.install', kind: input.kind, version: input.version }
      }
      const job = startJob({
        command: 'version.install',
        meta: { kind: input.kind, version: input.version },
        cancel: () => cancelDownload(input.kind),
        run: async ({ signal, progress }) => {
          await downloadAndInstall(input.kind, input.version, (update) => {
            progress({
              percent: update.percent,
              received: update.received,
              total: update.total,
              message: update.error ? update.error : update.done ? '安装中…' : '下载中…'
            })
          })
          if (signal.aborted) throw new Error('已取消下载')
          await refreshAfterInstall(input.kind)
          return { kind: input.kind, version: input.version }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'version.install',
            args: { kind: input.kind, version: input.version },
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
    name: 'version.import',
    summary: '从本地 zip 安装版本，返回 jobId',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        path: { type: 'string', description: 'zip 安装包绝对路径' },
        version: { type: 'string', description: '可选；省略时从文件名识别' }
      },
      required: ['kind', 'path']
    },
    handler: (input: { kind: ServiceKind; path: string; version?: string }, ctx) => {
      if (!input.path.trim()) throw invalidArgument('缺少 zip 安装包路径')
      if (!existsSync(input.path)) throw notFound(`安装包不存在：${input.path}`)
      if (input.version) validVersion(input.kind, input.version)
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'version.import',
          kind: input.kind,
          path: input.path,
          version: input.version ?? '(从文件名识别)'
        }
      }
      const job = startJob({
        command: 'version.import',
        meta: { kind: input.kind, path: input.path },
        run: async ({ progress }) => {
          progress({ message: '解压安装中…' })
          const installed = installZip(input.kind, input.path, input.version)
          await refreshAfterInstall(input.kind)
          progress({ message: '安装完成', percent: 100 })
          return { kind: input.kind, version: installed }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'version.import',
            args: { kind: input.kind, path: input.path, version: input.version },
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
    name: 'version.setDefault',
    summary: '切换默认版本，不启动 / 停止任何服务',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY, version: { type: 'string' } },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput, ctx) => {
      requireInstalled(input.kind, input.version)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'version.setDefault', kind: input.kind, version: input.version }
      }
      await setDefaultVersion(input.kind, input.version)
      return buildState()
    }
  },
  {
    name: 'version.activate',
    summary: '切换默认版本并按界面规则重启相关服务',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { kind: KIND_PROPERTY, version: { type: 'string' } },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput, ctx) => {
      requireInstalled(input.kind, input.version)
      const wasRunning = manager.isRunning(input.kind)
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'version.activate',
          kind: input.kind,
          version: input.version,
          wasRunning
        }
      }
      activate(input.kind, input.version)
      if (input.kind === 'php') {
        await ensurePhpPorts()
        if (wasRunning) {
          await manager.restart('php')
          if (!manager.isVersionRunning('php', input.version)) {
            await manager.startVersion('php', input.version)
          }
        }
        writeNginxConf()
        if (manager.isRunning('nginx')) await manager.restart('nginx')
        await syncGlobalCommands().catch(() => undefined)
      } else if (input.kind === 'mysql') {
        await ensureMysqlPorts()
        await syncGlobalCommands().catch(() => undefined)
      } else if (input.kind === 'redis') {
        await ensureRedisPorts()
      } else if (input.kind === 'mongodb') {
        await ensureMongoPorts()
      } else if (wasRunning) {
        await manager.restart('nginx')
      }
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'version.setPort',
    summary: '修改服务基端口（Nginx 端口改 config.service.nginxPort）',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        port: { type: 'integer', minimum: 1, maximum: 65535 }
      },
      required: ['kind', 'port']
    },
    handler: async (input: { kind: ServiceKind; port: number }, ctx) => {
      if (input.kind === 'nginx') {
        throw invalidArgument('Nginx 的 HTTP 端口请到「Nginx 参数」面板修改（config.set 的 service.nginxPort）')
      }
      if (ctx.dryRun) {
        return { dryRun: true, action: 'version.setPort', kind: input.kind, port: input.port }
      }
      const wasRunning = manager.isRunning(input.kind)
      setPort(input.kind, input.port)
      if (input.kind === 'php') {
        clearPhpPorts()
        await ensurePhpPorts()
        if (wasRunning) await manager.restart('php')
        writeNginxConf()
        if (manager.isRunning('nginx')) await manager.restart('nginx')
      } else if (input.kind === 'redis') {
        clearRedisPorts()
        await ensureRedisPorts()
        if (wasRunning) await manager.restart('redis')
      } else if (input.kind === 'mongodb') {
        clearMongoPorts()
        await ensureMongoPorts()
        if (wasRunning) await manager.restart('mongodb')
      } else if (input.kind === 'postgresql') {
        clearPostgresPorts()
        await ensurePostgresPorts()
        if (wasRunning) await manager.restart('postgresql')
      } else {
        clearMysqlPorts()
        await ensureMysqlPorts()
        if (wasRunning) await manager.restart('mysql')
      }
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'version.setVersionPort',
    summary: '修改某个已安装版本的端口（PHP fastcgi / MySQL / Redis / MongoDB / PostgreSQL），运行中的实例会重启',
    scopes: ['version:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        version: { type: 'string' },
        port: { type: 'integer', minimum: 1, maximum: 65535 }
      },
      required: ['kind', 'version', 'port']
    },
    handler: async (input: VersionPortInput, ctx) => {
      if (input.kind === 'nginx') {
        throw invalidArgument('Nginx 的 HTTP 端口请到「Nginx 参数」面板修改（config.set 的 service.nginxPort）')
      }
      requireInstalled(input.kind, input.version)
      assertPortAvailable(input.kind, input.version, input.port)
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'version.setVersionPort',
          kind: input.kind,
          version: input.version,
          port: input.port
        }
      }
      const wasRunning = manager.isVersionRunning(input.kind, input.version)
      if (wasRunning) await manager.stopVersion(input.kind, input.version)
      setVersionPort(input.kind, input.version, input.port)
      if (input.kind === 'php') {
        writeNginxConf()
        if (manager.isRunning('nginx')) await manager.restart('nginx')
      }
      if (wasRunning) await manager.startVersion(input.kind, input.version)
      rememberRunning()
      return buildState()
    }
  },
  {
    name: 'version.remove',
    summary: '卸载已安装版本；带数据删除必须显式 deleteData',
    scopes: ['version:write'],
    risk: 'destructive',
    confirmTarget: (input: VersionInput) => input.version,
    inputSchema: {
      type: 'object',
      properties: {
        kind: KIND_PROPERTY,
        version: { type: 'string' },
        deleteData: { type: 'boolean', description: 'MySQL / Redis / MongoDB / PostgreSQL 一并删除数据目录' }
      },
      required: ['kind', 'version']
    },
    handler: async (input: VersionInput & { deleteData?: boolean }, ctx) => {
      requireInstalled(input.kind, input.version)
      if (input.kind === 'php') {
        const usedBy = getSettings()
          .sites.filter((site) => site.phpVersion === input.version)
          .map((site) => site.name)
        if (usedBy.length) {
          throw conflict(`站点「${usedBy.join('、')}」仍在使用 PHP ${input.version}，请先改成其他版本`)
        }
      }
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'version.remove',
          kind: input.kind,
          version: input.version,
          deleteData: input.deleteData === true
        }
      }
      await removeVersion(input.kind, input.version, { deleteData: input.deleteData === true })
      await syncGlobalCommands().catch(() => undefined)
      rememberRunning()
      return buildState()
    }
  }
]
