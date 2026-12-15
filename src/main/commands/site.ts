import { join } from 'node:path'
import { getSettings } from '../store'
import { wwwDir } from '../paths'
import { listInstalled } from '../services/runtime-manager'
import {
  applyHosts,
  hostsPreview,
  removeSite,
  restoreHosts,
  saveSite,
  saveSiteSyncConfig,
  setSiteSync,
  sitesState
} from '../services/site-manager'
import { normalizeSyncConfig } from '../../shared/sync'
import { normalizeProjectDir, parsePublicDir } from '../../shared/site'
import { syncStates } from '../services/sync-manager'
import type { SiteConfig, SiteInput, SiteSyncConfig } from '../../shared/types'
import { invalidArgument, notFound, type CommandDefinition } from './types'

interface SiteRef {
  ref?: string
  id?: string
  name?: string
  domain?: string
}

interface SiteSaveInput {
  site: SiteInput
}

function refValue(input: SiteRef): string {
  const value = input.ref ?? input.id ?? input.name ?? input.domain
  if (!value) throw invalidArgument('缺少站点标识：请提供 id / name / domain 之一')
  return value
}

function findSite(input: SiteRef): SiteConfig {
  const value = refValue(input)
  const site = getSettings().sites.find(
    (item) => item.id === value || item.name === value || item.domains.includes(value)
  )
  if (!site) throw notFound(`站点不存在：${value}`)
  return site
}

/** dryRun 用的轻量校验：覆盖界面保存前最关键的限制，不落盘、不生成证书 */
function validateSite(input: SiteInput): void {
  const domains = (input.domains ?? []).map((domain) => String(domain).trim().toLowerCase()).filter(Boolean)
  if (!domains.length) throw invalidArgument('至少填写一个域名')
  const settings = getSettings()
  const projectDir = normalizeProjectDir(input.projectDir?.trim() || join(wwwDir, domains[0]))
  if (!/^[A-Za-z]:[\\/]/.test(projectDir)) throw invalidArgument('项目目录必须是绝对路径')
  try {
    parsePublicDir(input.publicDir ?? '')
  } catch (error) {
    throw invalidArgument((error as Error).message)
  }
  const port = input.port === undefined ? settings.config.service.nginxPort : Number(input.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidArgument('站点端口需为 1-65535 之间的整数')
  }
  if (port === settings.config.service.sslPort) {
    throw invalidArgument(`站点端口不能与 HTTPS 端口（${port}）相同`)
  }
  const sslPort =
    input.sslPort === undefined || input.sslPort === null ? undefined : Number(input.sslPort)
  if (sslPort !== undefined) {
    if (!Number.isInteger(sslPort) || sslPort < 1 || sslPort > 65535) {
      throw invalidArgument('站点 HTTPS 端口需为 1-65535 之间的整数，留空则跟随全局 HTTPS 端口')
    }
    if (sslPort === port) {
      throw invalidArgument(`站点 HTTPS 端口不能与本站点 HTTP 端口（${port}）相同`)
    }
    if (sslPort === settings.config.service.nginxPort) {
      throw invalidArgument(`站点 HTTPS 端口不能与 Nginx HTTP 端口（${sslPort}）相同`)
    }
  }
  if (
    port === settings.ports.php ||
    port === settings.ports.mysql ||
    Object.values(settings.phpPorts).includes(port) ||
    Object.values(settings.mysqlPorts).includes(port)
  ) {
    throw invalidArgument(`站点端口 ${port} 已被 PHP / MySQL 使用，请换一个`)
  }
  const phpVersion = input.phpVersion?.trim() ?? ''
  if (phpVersion && !listInstalled('php').includes(phpVersion)) {
    throw notFound(`PHP ${phpVersion} 尚未安装`)
  }
  const extraConfig = input.extraConfig ?? ''
  if (extraConfig.length > 8000) throw invalidArgument('站点 Nginx 配置过长（最多 8000 字符）')
  const opens = (extraConfig.match(/{/g) ?? []).length
  const closes = (extraConfig.match(/}/g) ?? []).length
  if (opens !== closes) throw invalidArgument('站点 Nginx 配置的花括号不匹配')
}

const REF_PROPERTIES = {
  ref: { type: 'string' as const, description: '站点 id / 名称 / 域名' },
  id: { type: 'string' as const, description: '站点 id' },
  name: { type: 'string' as const, description: '站点名称' },
  domain: { type: 'string' as const, description: '站点域名' }
}

export const siteCommands: CommandDefinition<any, any>[] = [
  {
    name: 'site.list',
    summary: '列出站点、hosts 与开发同步状态',
    scopes: ['site:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => sitesState()
  },
  {
    name: 'site.get',
    summary: '按 id / 名称 / 域名查看单个站点',
    scopes: ['site:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: REF_PROPERTIES },
    handler: (input: SiteRef) => {
      const site = findSite(input)
      return { ...site, domains: [...site.domains], sync: syncStates()[site.id] }
    }
  },
  {
    name: 'site.save',
    summary: '新增或更新站点（带 id 为更新）',
    scopes: ['site:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        site: {
          type: 'object',
          description:
            'SiteInput：projectDir 项目目录（绝对路径，命令运行基准）、publicDir 网站子目录（相对 projectDir，可空）、domains、port、phpVersion、indexFiles、extraConfig、notes、ssl、sslPort（省略即跟随全局 HTTPS 端口）'
        }
      },
      required: ['site']
    },
    handler: async (input: SiteSaveInput, ctx) => {
      if (!input.site || typeof input.site !== 'object') throw invalidArgument('site 必须是对象')
      if (ctx.dryRun) {
        validateSite(input.site)
        return { dryRun: true, action: input.site.id ? 'site.update' : 'site.create', site: input.site }
      }
      return saveSite(input.site)
    }
  },
  {
    name: 'site.remove',
    summary: '删除站点与对应 Nginx 配置',
    scopes: ['site:write'],
    risk: 'destructive',
    confirmTarget: (input: SiteRef) => findSite(input).name,
    confirmAliases: (input: SiteRef) => findSite(input).domains,
    inputSchema: {
      type: 'object',
      properties: REF_PROPERTIES
    },
    handler: async (input: SiteRef, ctx) => {
      const site = findSite(input)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'site.remove', id: site.id, name: site.name, domains: site.domains }
      }
      return removeSite(site.id)
    }
  },
  {
    name: 'site.hostsApply',
    summary: '把站点域名写入 hosts（需要管理员权限）',
    scopes: ['site:write'],
    risk: 'system',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, never>, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'site.hostsApply' }
      return applyHosts()
    }
  },
  {
    name: 'site.hostsRestore',
    summary: '用最近一次备份恢复 hosts',
    scopes: ['site:write'],
    risk: 'system',
    inputSchema: { type: 'object', properties: {} },
    handler: async (_input: Record<string, never>, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'site.hostsRestore' }
      return restoreHosts()
    }
  },
  {
    name: 'site.hostsPreview',
    summary: '预览将要写入 hosts 的内容',
    scopes: ['site:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ content: hostsPreview() })
  },
  {
    name: 'site.setSync',
    summary: '开启 / 关闭站点开发同步',
    scopes: ['site:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        ...REF_PROPERTIES,
        enabled: { type: 'boolean', description: 'true 开启，false 关闭' }
      },
      required: ['enabled']
    },
    handler: async (input: SiteRef & { enabled: boolean }, ctx) => {
      const site = findSite(input)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'site.setSync', id: site.id, enabled: input.enabled }
      }
      return setSiteSync(site.id, input.enabled)
    }
  },
  {
    name: 'site.saveSyncConfig',
    summary: '保存站点开发同步参数',
    scopes: ['site:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        ...REF_PROPERTIES,
        config: { type: 'object', description: 'SiteSyncConfig 结构' }
      },
      required: ['config']
    },
    handler: async (input: SiteRef & { config: SiteSyncConfig }, ctx) => {
      const site = findSite(input)
      const config = normalizeSyncConfig(input.config)
      if (ctx.dryRun) {
        return { dryRun: true, action: 'site.saveSyncConfig', id: site.id, config }
      }
      return saveSiteSyncConfig(site.id, config)
    }
  }
]
