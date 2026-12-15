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
import { invalidArgument, notFound, type CommandDefinition, type SchemaProperty } from './types'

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

const TASK_INPUT_PROPERTIES: Record<string, SchemaProperty> = {
  id: { type: 'string', description: '更新已有任务时传入任务 id；新建时省略' },
  siteId: { type: 'string', description: '站点 id；与 site 二选一' },
  site: { type: 'string', description: '站点 id / 名称 / 域名；未提供 siteId 时用它在内部解析' },
  kind: { type: 'string', enum: ['cron', 'queue'], description: 'cron = 定时任务；queue = 常驻队列进程' },
  runner: {
    type: 'string',
    enum: ['php', 'node'],
    description:
      '执行器：php（默认）= 站点 PHP 版本的 php.exe；node = 站点绑定的 Node 版本（未绑定用默认版本）的 node.exe'
  },
  name: { type: 'string', description: '任务名称，同站点唯一，最多 40 个字符' },
  scriptId: {
    type: 'string',
    description: '引用脚本库条目（script.list 的 id）；引用后执行器与命令以脚本为准，command 留空表示跟随脚本，填写则覆盖参数'
  },
  command: {
    type: 'string',
    description:
      '传给解释器的参数，不含 php.exe / node.exe 本身。PHP 例如 artisan schedule:run、artisan queue:work --tries=3；Node 例如 scripts/cron.js；引用脚本时可省略（跟随脚本命令）；不经过 shell，不支持管道'
  },
  cron: {
    type: 'string',
    description:
      '5 字段 cron（分 时 日 月 周），例如 */5 * * * *、0 9 * * 1、0 2 1 * *；cron 任务必填，queue 任务省略'
  },
  enabled: { type: 'boolean', description: 'cron 任务是否启用，默认 true' },
  autoStart: { type: 'boolean', description: 'queue 是否随 DevDock 启动，默认 true' },
  autoRestart: { type: 'boolean', description: 'queue 崩溃后是否自动重启，默认 true' }
}

/** 命令层允许用站点名称代替 siteId；更新时允许只传要改的字段 */
function prepareSaveInput(raw: SiteTaskInput & { site?: string }): SiteTaskInput {
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  let input: SiteTaskInput & { site?: string } = { ...raw }
  if (id) {
    const existing = getSiteTasks().find((task) => task.id === id)
    if (!existing) throw notFound(`任务不存在：${id}`)
    input = { ...existing, ...input }
  }
  if (input.site) input.siteId = findSiteRef(input.site.trim()).id
  return input
}

function taskWithRuntime(task: SiteTaskConfig): Record<string, unknown> {
  const runtime = taskState(task.siteId).runtimes.find((item) => item.taskId === task.id)
  return { task, runtime }
}

export const taskCommands: CommandDefinition<any, any>[] = [
  {
    name: 'task.list',
    summary: '列出站点任务与运行状态；返回 tasks、runtimes（running / pid / nextRunAt / lastExitCode）与 scripts（脚本库）',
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
    name: 'task.get',
    summary: '按 id / 名称查看单个站点任务的配置与运行状态；修改前先读',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: (input: TaskRef) => taskWithRuntime(findTask(input))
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
    summary:
      '新增或更新站点任务：cron 定时任务或 queue 常驻队列；runner 选 php 或 node，command 只填传给解释器的参数（不带 php.exe / node.exe）；可用 scriptId 引用脚本库',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          description:
            '任务配置。新建 cron 示例：{"site":"blog","kind":"cron","name":"每分钟调度","command":"artisan schedule:run","cron":"* * * * *"}；queue 示例：{"site":"blog","kind":"queue","name":"队列","command":"artisan queue:work --tries=3","autoStart":true}；Node 示例：{"site":"blog","kind":"queue","runner":"node","name":"Node 队列","command":"scripts/worker.js"}；引用脚本示例：{"site":"blog","kind":"queue","name":"队列监听","scriptId":"<script.list 返回的 id>"}。更新时传 id 并可只传要改的字段。',
          properties: TASK_INPUT_PROPERTIES
        }
      },
      required: ['task']
    },
    handler: async (input: { task: SiteTaskInput & { site?: string } }, ctx) => {
      if (!input.task || typeof input.task !== 'object') throw invalidArgument('task 必须是对象')
      const prepared = prepareSaveInput(input.task)
      if (ctx.dryRun) {
        const normalized = validateTaskInput(prepared)
        return {
          dryRun: true,
          action: prepared.id ? 'task.update' : 'task.create',
          ...normalized
        }
      }
      return saveTask(prepared)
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
