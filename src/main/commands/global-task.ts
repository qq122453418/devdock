import { getGlobalTasks } from '../store'
import {
  globalTaskState,
  readTaskLog,
  removeGlobalTask,
  runGlobalTaskNow,
  saveGlobalTask,
  startGlobalQueue,
  stopGlobalQueue,
  validateGlobalTaskInput
} from '../services/task-manager'
import type { GlobalTaskConfig, GlobalTaskInput } from '../../shared/types'
import { invalidArgument, notFound, type CommandDefinition, type SchemaProperty } from './types'

interface GlobalTaskRef {
  id?: string
  ref?: string
  name?: string
}

interface GlobalTaskLogInput extends GlobalTaskRef {
  lines?: number
}

function findGlobalTaskRef(input: GlobalTaskRef): GlobalTaskConfig {
  const value = (input.id ?? input.ref ?? input.name ?? '').trim()
  if (!value) throw invalidArgument('缺少任务标识：请提供 id 或 name')
  const tasks = getGlobalTasks()
  let matches = tasks.filter((task) => task.id === value)
  if (!matches.length) matches = tasks.filter((task) => task.name === value)
  if (!matches.length) throw notFound(`全局任务不存在：${value}`)
  if (matches.length > 1) throw invalidArgument('存在多个同名全局任务，请提供任务 id')
  return matches[0]
}

const REF_PROPERTIES = {
  id: { type: 'string' as const, description: '全局任务 id' },
  ref: { type: 'string' as const, description: '全局任务 id / 名称' },
  name: { type: 'string' as const, description: '全局任务名称（重名时需改用 id）' }
}

const GLOBAL_TASK_INPUT_PROPERTIES: Record<string, SchemaProperty> = {
  id: { type: 'string', description: '更新已有任务时传入任务 id；新建时省略' },
  kind: { type: 'string', enum: ['cron', 'queue'], description: 'cron = 定时任务；queue = 常驻队列进程' },
  name: { type: 'string', description: '任务名称，全局唯一，最多 40 个字符' },
  cwd: {
    type: 'string',
    description:
      '执行目录，必填：绝对路径（盘符或 UNC）且目录必须存在，例如 D:\\code\\tools；不接受相对路径与环境变量'
  },
  runner: {
    type: 'string',
    enum: ['php', 'node'],
    description:
      '执行器：php（默认）= 默认 PHP 的 php.exe；node = 默认 Node 的 node.exe；引用脚本时以脚本为准'
  },
  scriptId: {
    type: 'string',
    description: '引用脚本库条目（script.list 的 id）；引用后执行器与命令以脚本为准，command 留空表示跟随脚本，填写则覆盖参数'
  },
  command: {
    type: 'string',
    description:
      '传给解释器的参数，不含 php.exe / node.exe 本身，相对路径按 cwd 解析。PHP 例如 artisan schedule:run；Node 例如 scripts/cleanup.js；引用脚本时可省略；不经过 shell，不支持管道'
  },
  cron: {
    type: 'string',
    description:
      '5 字段 cron（分 时 日 月 周），例如 */5 * * * *、0 3 * * *；cron 任务必填，queue 任务省略'
  },
  enabled: { type: 'boolean', description: 'cron 任务是否启用，默认 true' },
  autoStart: { type: 'boolean', description: 'queue 是否随 DevDock 启动，默认 true' },
  autoRestart: { type: 'boolean', description: 'queue 崩溃后是否自动重启，默认 true' }
}

/** 更新时允许只传要改的字段 */
function prepareSaveInput(raw: GlobalTaskInput): GlobalTaskInput {
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return { ...raw }
  const existing = getGlobalTasks().find((task) => task.id === id)
  if (!existing) throw notFound(`全局任务不存在：${id}`)
  return { ...existing, ...raw }
}

function taskWithRuntime(task: GlobalTaskConfig): Record<string, unknown> {
  const runtime = globalTaskState().runtimes.find((item) => item.taskId === task.id)
  return { task, runtime }
}

export const globalTaskCommands: CommandDefinition<any, any>[] = [
  {
    name: 'globalTask.list',
    summary:
      '列出全局任务与运行状态；返回 tasks、runtimes（running / pid / nextRunAt / lastExitCode / cwd）与 scripts（脚本库）',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => globalTaskState()
  },
  {
    name: 'globalTask.get',
    summary: '按 id / 名称查看单个全局任务的配置与运行状态；修改前先读',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: (input: GlobalTaskRef) => taskWithRuntime(findGlobalTaskRef(input))
  },
  {
    name: 'globalTask.log',
    summary: '读取全局任务日志末尾若干行（logs/global-tasks/<id>.log）',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ...REF_PROPERTIES,
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: '默认 300' }
      }
    },
    handler: (input: GlobalTaskLogInput) => {
      const task = findGlobalTaskRef(input)
      const lines = Math.min(Math.max(input.lines ?? 300, 1), 2000)
      return { id: task.id, lines, text: readTaskLog(task.id, lines) }
    }
  },
  {
    name: 'globalTask.save',
    summary:
      '新增或更新全局任务（不依赖站点）：cron 定时任务或 queue 常驻队列；cwd 必填且目录必须存在，runner 选 php 或 node，command 只填传给解释器的参数；可用 scriptId 引用脚本库',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'object',
          description:
            '任务配置。新建 cron 示例：{"kind":"cron","name":"日志清理","cwd":"D:\\\\code\\\\tools","runner":"node","command":"scripts/cleanup.js","cron":"0 3 * * *"}；queue 示例：{"kind":"queue","name":"本地构建","cwd":"D:\\\\code\\\\site","command":"scripts/worker.js","autoStart":true}；引用脚本示例：{"kind":"queue","name":"队列监听","cwd":"D:\\\\code\\\\site","scriptId":"<script.list 返回的 id>"}。更新时传 id 并可只传要改的字段。',
          properties: GLOBAL_TASK_INPUT_PROPERTIES
        }
      },
      required: ['task']
    },
    handler: async (input: { task: GlobalTaskInput }, ctx) => {
      if (!input.task || typeof input.task !== 'object') throw invalidArgument('task 必须是对象')
      const prepared = prepareSaveInput(input.task)
      if (ctx.dryRun) {
        const normalized = validateGlobalTaskInput(prepared)
        return {
          dryRun: true,
          action: prepared.id ? 'globalTask.update' : 'globalTask.create',
          ...normalized
        }
      }
      return saveGlobalTask(prepared)
    }
  },
  {
    name: 'globalTask.remove',
    summary: '删除全局任务；运行中的队列会先停止',
    scopes: ['task:write'],
    risk: 'destructive',
    confirmTarget: (input: GlobalTaskRef) => findGlobalTaskRef(input).name,
    confirmAliases: (input: GlobalTaskRef) => {
      const task = findGlobalTaskRef(input)
      return [task.id]
    },
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: GlobalTaskRef, ctx) => {
      const task = findGlobalTaskRef(input)
      if (ctx.dryRun) return { dryRun: true, action: 'globalTask.remove', id: task.id, name: task.name }
      return removeGlobalTask(task.id)
    }
  },
  {
    name: 'globalTask.run',
    summary: '立即执行一次全局定时任务；队列任务等同启动',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: GlobalTaskRef, ctx) => {
      const task = findGlobalTaskRef(input)
      if (ctx.dryRun) return { dryRun: true, action: 'globalTask.run', id: task.id, name: task.name }
      return runGlobalTaskNow(task.id)
    }
  },
  {
    name: 'globalTask.start',
    summary: '启动全局队列任务',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: GlobalTaskRef, ctx) => {
      const task = findGlobalTaskRef(input)
      if (task.kind !== 'queue') throw invalidArgument('只有队列任务可以启动为常驻进程')
      if (ctx.dryRun) return { dryRun: true, action: 'globalTask.start', id: task.id, name: task.name }
      return startGlobalQueue(task.id)
    }
  },
  {
    name: 'globalTask.stop',
    summary: '停止全局队列任务',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: GlobalTaskRef, ctx) => {
      const task = findGlobalTaskRef(input)
      if (task.kind !== 'queue') throw invalidArgument('只有队列任务可以停止')
      if (ctx.dryRun) return { dryRun: true, action: 'globalTask.stop', id: task.id, name: task.name }
      return stopGlobalQueue(task.id)
    }
  }
]