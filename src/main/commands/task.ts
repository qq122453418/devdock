import { getSettings, getSiteTasks } from '../store'
import {
  readTaskLog,
  removeTask,
  runTaskNow,
  saveTask,
  startQueue,
  stopQueue,
  taskState,
  validateTaskInput
} from '../services/task-manager'
import type { SiteConfig, SiteTaskConfig, SiteTaskInput } from '../../shared/types'
import { invalidArgument, notFound, type CommandDefinition } from './types'

interface TaskRef {
  id?: string
  ref?: string
  name?: string
  site?: string
}

interface TaskLogInput extends TaskRef {
  lines?: number
}

function findSiteRef(value: string): SiteConfig {
  const site = getSettings().sites.find(
    (item) => item.id === value || item.name === value || item.domains.includes(value)
  )
  if (!site) throw notFound(`站点不存在：${value}`)
  return site
}

function findTask(input: TaskRef): SiteTaskConfig {
  const value = (input.id ?? input.ref ?? input.name ?? '').trim()
  if (!value) throw invalidArgument('缺少任务标识：请提供 id 或 name')
  const site = input.site ? findSiteRef(input.site.trim()) : undefined

  const tasks = getSiteTasks()
  let matches = tasks.filter((task) => task.id === value)
  if (!matches.length) {
    matches = tasks.filter((task) => task.name === value && (!site || task.siteId === site.id))
  }
  if (!matches.length) throw notFound(`任务不存在：${value}`)
  if (matches.length > 1) throw invalidArgument('存在多个同名任务，请提供任务 id 或站点')
  return matches[0]
}

const REF_PROPERTIES = {
  id: { type: 'string' as const, description: '任务 id' },
  ref: { type: 'string' as const, description: '任务 id / 名称' },
  name: { type: 'string' as const, description: '任务名称（同站点重名时需改用 id）' },
  site: { type: 'string' as const, description: '站点 id / 名称 / 域名，按名称查找任务时可缩小范围' }
}

export const taskCommands: CommandDefinition<any, any>[] = [
  {
    name: 'task.list',
    summary: '列出站点任务与运行状态',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        siteId: { type: 'string', description: '只返回该站点的任务' },
        site: { type: 'string', description: '站点 id / 名称 / 域名' }
      }
    },
    handler: (input: { siteId?: string; site?: string }) => {
      let siteId = typeof input.siteId === 'string' ? input.siteId.trim() : ''
      if (input.site) siteId = findSiteRef(input.site.trim()).id
      return taskState(siteId || undefined)
    }
  },
  {
    name: 'task.log',
    summary: '读取站点任务日志末尾若干行',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...REF_PROPERTIES,
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: '默认 300' }
      }
    },
    handler: (input: TaskLogInput) => {
      const task = findTask(input)
      const lines = Math.min(Math.max(input.lines ?? 300, 1), 2000)
      return { id: task.id, lines, text: readTaskLog(task.id, lines) }
    }
  },
  {
    name: 'task.save',
    summary: '新增或更新站点任务（带 id 为更新）',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { task: { type: 'object', description: 'SiteTaskInput 结构' } },
      required: ['task']
    },
    handler: async (input: { task: SiteTaskInput }, ctx) => {
      if (!input.task || typeof input.task !== 'object') throw invalidArgument('task 必须是对象')
      if (ctx.dryRun) {
        const normalized = validateTaskInput(input.task)
        return {
          dryRun: true,
          action: input.task.id ? 'task.update' : 'task.create',
          ...normalized
        }
      }
      return saveTask(input.task)
    }
  },
  {
    name: 'task.remove',
    summary: '删除站点任务；运行中的队列会先停止',
    scopes: ['task:write'],
    risk: 'destructive',
    confirmTarget: (input: TaskRef) => findTask(input).name,
    confirmAliases: (input: TaskRef) => {
      const task = findTask(input)
      return [task.id]
    },
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: TaskRef, ctx) => {
      const task = findTask(input)
      if (ctx.dryRun) return { dryRun: true, action: 'task.remove', id: task.id, name: task.name }
      return removeTask(task.id)
    }
  },
  {
    name: 'task.run',
    summary: '立即执行一次定时任务；队列任务等同启动',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: TaskRef, ctx) => {
      const task = findTask(input)
      if (ctx.dryRun) return { dryRun: true, action: 'task.run', id: task.id, name: task.name }
      return runTaskNow(task.id)
    }
  },
  {
    name: 'task.start',
    summary: '启动队列任务',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: TaskRef, ctx) => {
      const task = findTask(input)
      if (task.kind !== 'queue') throw invalidArgument('只有队列任务可以启动为常驻进程')
      if (ctx.dryRun) return { dryRun: true, action: 'task.start', id: task.id, name: task.name }
      return startQueue(task.id)
    }
  },
  {
    name: 'task.stop',
    summary: '停止队列任务',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: TaskRef, ctx) => {
      const task = findTask(input)
      if (task.kind !== 'queue') throw invalidArgument('只有队列任务可以停止')
      if (ctx.dryRun) return { dryRun: true, action: 'task.stop', id: task.id, name: task.name }
      return stopQueue(task.id)
    }
  }
]
