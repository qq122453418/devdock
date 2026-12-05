import {
  clearMockHits,
  mockHits,
  mockStatus,
  startMock,
  stopMock
} from '../services/mock-server'
import type { MockStartInput } from '../../shared/types'
import type { CommandDefinition } from './types'

export const mockCommands: CommandDefinition<any, any>[] = [
  {
    name: 'mock.status',
    summary: '查看 Mock 服务状态、路由数、host 地址、同名接口与最近命中',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        environment: {
          type: 'string',
          description: '未启动时用于预览的环境 id 或名称；启动后固定使用启动时的环境'
        }
      }
    },
    handler: (input: { environment?: string }) => mockStatus(input.environment)
  },
  {
    name: 'mock.logs',
    summary: '查看 Mock 命中日志；默认 50 条，最多 200 条',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        lines: {
          type: 'integer',
          description: '返回条数，默认 50',
          minimum: 1,
          maximum: 200
        }
      }
    },
    handler: (input: { lines?: number }) => mockHits(input.lines)
  },
  {
    name: 'mock.start',
    summary:
      '启动本地 Mock 服务；路由来自接口集合的请求与示例响应。端口被占用时报错，不回退随机端口',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        port: {
          type: 'integer',
          description: '监听端口，默认 3211',
          minimum: 1,
          maximum: 65535
        },
        environment: {
          type: 'string',
          description: '用于渲染示例中 {{var}} 的环境 id 或名称'
        }
      }
    },
    handler: (input: MockStartInput) => startMock(input)
  },
  {
    name: 'mock.stop',
    summary: '停止本地 Mock 服务并释放端口',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: {} },
    handler: () => stopMock()
  },
  {
    name: 'mock.clearLogs',
    summary: '清空 Mock 命中日志；服务运行状态不变',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: {} },
    handler: () => clearMockHits()
  }
]
