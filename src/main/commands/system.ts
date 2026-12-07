import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homeDir, logsDir, settingsFile, tmpDir, wwwDir } from '../paths'
import { getSettings } from '../store'
import { manager } from '../services/process-manager'
import { buildState } from '../services/app-state'
import { listInstalled, resolveActive } from '../services/runtime-manager'
import { globalCommandsState } from '../services/env-path'
import { listCommandInfo } from './registry'
import type { CommandDefinition } from './types'
import type { ServiceKind } from '../../shared/types'

const KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql']

interface DoctorCheck {
  id: string
  label: string
  ok: boolean
  detail: string
}

async function doctor(): Promise<{ ok: boolean; checks: DoctorCheck[] }> {
  const checks: DoctorCheck[] = []

  try {
    writeFileSync(join(tmpDir, `doctor-${process.pid}.tmp`), 'ok', 'utf8')
    unlinkSync(join(tmpDir, `doctor-${process.pid}.tmp`))
    checks.push({ id: 'home-writable', label: '环境目录可写', ok: true, detail: homeDir })
  } catch (error) {
    checks.push({
      id: 'home-writable',
      label: '环境目录可写',
      ok: false,
      detail: error instanceof Error ? error.message : String(error)
    })
  }

  for (const [id, label, dir] of [
    ['www', '站点根目录', wwwDir],
    ['logs', '日志目录', logsDir]
  ] as const) {
    checks.push({ id, label, ok: existsSync(dir), detail: dir })
  }

  try {
    const settings = getSettings()
    checks.push({
      id: 'settings',
      label: 'settings.json 可读取',
      ok: true,
      detail: existsSync(settingsFile)
        ? `站点 ${settings.sites.length} 个，配置已归一化`
        : '尚未生成，使用默认配置'
    })
  } catch (error) {
    checks.push({
      id: 'settings',
      label: 'settings.json 可读取',
      ok: false,
      detail: error instanceof Error ? error.message : String(error)
    })
  }

  const statuses = await manager.getStatuses()
  for (const status of statuses) {
    checks.push({
      id: `service-${status.kind}`,
      label: `${status.kind} 状态`,
      ok: true,
      detail: `${status.running ? '运行中' : '未启动'}，端口 ${status.port}${
        status.version ? `，版本 ${status.version}` : '，尚未安装'
      }`
    })
  }

  const missing = KINDS.filter((kind) => !resolveActive(kind))
  checks.push({
    id: 'installed',
    label: '已安装版本',
    ok: true,
    detail:
      missing.length === 0
        ? '四个服务均有可用版本'
        : `尚未安装：${missing.join('、')}（${KINDS.map((kind) => `${kind} ${listInstalled(kind).length}`).join('，')}）`
  })

  try {
    const commands = await globalCommandsState()
    checks.push({
      id: 'env-commands',
      label: '全局命令',
      ok: !commands.error,
      detail:
        commands.error ??
        commands.commands.map((item) => `${item.label} ${item.enabled ? '已启用' : '未启用'}`).join('；')
    })
  } catch (error) {
    checks.push({
      id: 'env-commands',
      label: '全局命令',
      ok: false,
      detail: error instanceof Error ? error.message : String(error)
    })
  }

  return { ok: checks.every((check) => check.ok), checks }
}

export const systemCommands: CommandDefinition<any, any>[] = [
  {
    name: 'system.status',
    summary: '返回四服务状态、端口、版本与安装列表（与界面一致）',
    scopes: ['system:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => buildState()
  },
  {
    name: 'system.doctor',
    summary: '检查目录可写、配置可读、服务状态与全局命令',
    scopes: ['system:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => doctor()
  },
  {
    name: 'system.commands',
    summary: '列出全部命令、风险级别与参数 Schema',
    scopes: ['system:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({
      commands: listCommandInfo(),
      errorCodes: [
        'INVALID_ARGUMENT',
        'NOT_FOUND',
        'CONFLICT',
        'CONFIRM_REQUIRED',
        'FORBIDDEN',
        'UNAVAILABLE',
        'TIMEOUT',
        'INTERNAL'
      ]
    })
  }
]
