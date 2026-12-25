import { isAbsolute, relative } from 'node:path'
import { runtimeDir } from '../paths'
import { manager } from '../services/process-manager'
import { inspectPort, killPortOwner } from '../services/port-owner'
import type { PortOwnerInfo } from '../services/port-owner'
import type { ServiceKind } from '../../shared/types'
import type { CommandDefinition } from './types'

const PORT_PROPERTY = {
  type: 'integer' as const,
  description: '端口号',
  minimum: 1,
  maximum: 65535
}

const SERVICE_LABEL: Record<string, string> = {
  nginx: 'Nginx',
  php: 'PHP',
  mysql: 'MySQL',
  redis: 'Redis',
  mongodb: 'MongoDB',
  postgresql: 'PostgreSQL'
}

/** 占用者是 DevDock 正在运行的服务进程（含 Nginx worker、php-cgi 子进程）时标记为受保护 */
function guardRunningService(info: PortOwnerInfo): PortOwnerInfo {
  if (!info.owner || !info.exePath) return info
  const rel = relative(runtimeDir, info.exePath)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return info
  const [kind, version] = rel.split(/[\\/]/)
  const label = SERVICE_LABEL[kind]
  if (!label || !version) return info
  const running = manager.runningVersions()[kind as ServiceKind] ?? []
  if (!running.includes(version)) return info
  return {
    ...info,
    protected: true,
    reason: `这是 DevDock 正在运行的 ${label} ${version}（PID ${info.owner.pid}），端口由它自己监听属于正常现象`,
    hints: [
      `${label} ${version} 由 DevDock 运行中，要停止请在服务卡片点「停止」，需要重载请点「重启」`,
      '不要直接结束该进程，否则服务会被重新拉起或留下残留进程'
    ]
  }
}

export const portCommands: CommandDefinition<any, any>[] = [
  {
    name: 'port.inspect',
    summary:
      '查询监听指定端口的进程（PID / 进程名 / 可执行文件路径 / 是否受保护 / 释放端口的建议 hints）；系统进程、DevDock 自身与 DevDock 正在运行的服务进程都标记为 protected，只用于排查启动失败时的端口冲突，不要用它判断服务是否启动成功',
    scopes: ['service:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { port: PORT_PROPERTY },
      required: ['port']
    },
    handler: async (input: { port: number }) => guardRunningService(await inspectPort(input.port))
  },
  {
    name: 'port.kill',
    summary:
      '结束监听指定端口的进程并校验端口释放；系统关键进程、DevDock 自身与 DevDock 正在运行的服务进程会被拒绝',
    scopes: ['service:write'],
    risk: 'destructive',
    inputSchema: {
      type: 'object',
      properties: {
        port: PORT_PROPERTY,
        pid: { type: 'integer', description: '占用端口的进程 PID，必须与检测结果一致', minimum: 1 }
      },
      required: ['port', 'pid']
    },
    confirmTarget: (input: { port: number; pid: number }) => `端口 ${input.port} 上的进程 PID ${input.pid}`,
    handler: async (input: { port: number; pid: number }) => {
      const current = guardRunningService(await inspectPort(input.port))
      if (current.protected) {
        throw new Error(current.reason || `端口 ${input.port} 由受保护的进程占用，不允许结束`)
      }
      return killPortOwner(input.port, input.pid)
    }
  }
]
