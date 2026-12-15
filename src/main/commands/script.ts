import { getTaskScripts } from '../store'
import { removeScript, saveScript, validateScriptInput } from '../services/task-manager'
import type { TaskScriptConfig, TaskScriptInput } from '../../shared/types'
import { invalidArgument, notFound, type CommandDefinition, type SchemaProperty } from './types'

interface ScriptRef {
  id?: string
  ref?: string
  name?: string
}

const REF_PROPERTIES = {
  id: { type: 'string' as const, description: '脚本 id' },
  ref: { type: 'string' as const, description: '脚本 id / 名称' },
  name: { type: 'string' as const, description: '脚本名称' }
}

const SCRIPT_INPUT_PROPERTIES: Record<string, SchemaProperty> = {
  id: { type: 'string', description: '更新已有脚本时传入 id；新建时省略' },
  name: { type: 'string', description: '脚本名称，全局唯一，最多 40 个字符' },
  runner: {
    type: 'string',
    enum: ['php', 'node'],
    description: '执行器：php（默认）= 站点 PHP 版本的 php.exe；node = 站点绑定的 Node 版本（未绑定用默认版本）的 node.exe'
  },
  command: {
    type: 'string',
    description:
      '传给解释器的参数，不含 php.exe / node.exe 本身。例如 artisan queue:work --tries=3、scripts/worker.js；不经过 shell，不支持管道'
  },
  note: { type: 'string', description: '备注，最多 200 字符' }
}

function findScript(input: ScriptRef): TaskScriptConfig {
  const value = (input.id ?? input.ref ?? input.name ?? '').trim()
  if (!value) throw invalidArgument('缺少脚本标识：请提供 id 或 name')
  const scripts = getTaskScripts()
  const byId = scripts.find((script) => script.id === value)
  if (byId) return byId
  const byName = scripts.find((script) => script.name === value)
  if (!byName) throw notFound(`脚本不存在：${value}`)
  return byName
}

export const scriptCommands: CommandDefinition<any, any>[] = [
  {
    name: 'script.list',
    summary: '列出脚本库：可被站点任务复用的命令（id / 名称 / 执行器 / 命令 / 备注）',
    scopes: ['task:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ scripts: [...getTaskScripts()].sort((a, b) => a.createdAt - b.createdAt) })
  },
  {
    name: 'script.save',
    summary:
      '新增或更新脚本库条目；保存后引用它的运行中队列会按新命令重启，引用任务可留空命令跟随脚本',
    scopes: ['task:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        script: {
          type: 'object',
          description:
            '脚本配置。示例：{"name":"Laravel 队列","runner":"php","command":"artisan queue:work --tries=3","note":"本地常驻"}。更新时传 id 并可只传要改的字段。',
          properties: SCRIPT_INPUT_PROPERTIES
        }
      },
      required: ['script']
    },
    handler: async (input: { script: TaskScriptInput }, ctx) => {
      if (!input.script || typeof input.script !== 'object') throw invalidArgument('script 必须是对象')
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: input.script.id ? 'script.update' : 'script.create',
          ...validateScriptInput(input.script)
        }
      }
      return saveScript(input.script)
    }
  },
  {
    name: 'script.remove',
    summary: '删除脚本库条目；仍被任务引用时拒绝删除并返回引用任务',
    scopes: ['task:write'],
    risk: 'destructive',
    confirmTarget: (input: ScriptRef) => findScript(input).name,
    confirmAliases: (input: ScriptRef) => [findScript(input).id],
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: async (input: ScriptRef, ctx) => {
      const script = findScript(input)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'script.remove', id: script.id, name: script.name }
      }
      return removeScript(script.id)
    }
  }
]