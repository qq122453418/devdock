import { inspectPort, killPortOwner } from '../services/port-owner'
import type { CommandDefinition } from './types'

const PORT_PROPERTY = {
  type: 'integer' as const,
  description: '端口号',
  minimum: 1,
  maximum: 65535
}

export const portCommands: CommandDefinition<any, any>[] = [
  {
    name: 'port.inspect',
    summary:
      '查询监听指定端口的进程（PID / 进程名 / 可执行文件路径 / 是否为不可结束的系统进程 / 释放端口的建议 hints）',
    scopes: ['service:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { port: PORT_PROPERTY },
      required: ['port']
    },
    handler: (input: { port: number }) => inspectPort(input.port)
  },
  {
    name: 'port.kill',
    summary: '结束监听指定端口的进程并校验端口释放；系统关键进程与 DevDock 自身会被拒绝',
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
    handler: (input: { port: number; pid: number }) => killPortOwner(input.port, input.pid)
  }
]
