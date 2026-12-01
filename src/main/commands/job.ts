import { cancelJob, cancelJobsByMeta, getJob, listJobs } from '../services/jobs'
import { notFound, type CommandDefinition } from './types'

export const jobCommands: CommandDefinition<any, any>[] = [
  {
    name: 'job.get',
    summary: '查询长任务状态、进度与结果',
    scopes: ['system:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'jobId' } },
      required: ['id']
    },
    handler: (input: { id: string }) => {
      const job = getJob(input.id)
      if (!job) throw notFound(`任务不存在：${input.id}`)
      return job
    }
  },
  {
    name: 'job.list',
    summary: '列出最近的长任务（最多 50 个）',
    scopes: ['system:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ jobs: listJobs() })
  },
  {
    name: 'job.cancel',
    summary: '取消正在运行的长任务',
    scopes: ['system:read'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'jobId' },
        kind: { type: 'string', enum: ['nginx', 'php', 'mysql', 'redis'], description: '也可按服务取消' }
      }
    },
    handler: (input: { id?: string; kind?: string }) => {
      if (input.id) {
        const job = cancelJob(input.id)
        if (!job) throw notFound(`任务不存在：${input.id}`)
        return job
      }
      if (input.kind) {
        cancelJobsByMeta('kind', input.kind)
        return { canceled: true, kind: input.kind }
      }
      throw notFound('缺少 jobId 或服务类型')
    }
  }
]
