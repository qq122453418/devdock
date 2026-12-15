import { getConfig, getConfigDefaults, normalizeConfig, setConfig } from '../store'
import { refreshNginx } from '../services/site-manager'
import type { AppConfig } from '../../shared/types'
import { invalidArgument, type CommandDefinition } from './types'

export const configCommands: CommandDefinition<any, any>[] = [
  {
    name: 'config.get',
    summary: '读取服务生成参数与运行阈值',
    scopes: ['config:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => getConfig()
  },
  {
    name: 'config.defaults',
    summary: '读取内置默认值（供界面恢复默认值使用）',
    scopes: ['config:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => getConfigDefaults()
  },
  {
    name: 'config.set',
    summary: '保存配置；写坏 Nginx 配置时自动回滚',
    scopes: ['config:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { config: { type: 'object', description: 'AppConfig 结构（允许局部字段）' } },
      required: ['config']
    },
    handler: async (input: { config: AppConfig }, ctx) => {
      if (!input.config || typeof input.config !== 'object') throw invalidArgument('config 必须是对象')
      const next = normalizeConfig(input.config)
      if (next.service.nginxPort === next.service.sslPort) {
        throw invalidArgument(
          `Nginx HTTP 端口不能与 HTTPS 端口相同（都是 ${next.service.nginxPort}），请改其中一个`
        )
      }
      if (ctx.dryRun) return { dryRun: true, action: 'config.set', config: next }
      const previous = getConfig()
      const saved = setConfig(input.config)
      try {
        await refreshNginx()
      } catch (error) {
        setConfig(previous)
        throw error
      }
      return saved
    }
  }
]
