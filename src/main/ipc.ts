import { app, ipcMain, dialog, shell, clipboard, BrowserWindow, Notification } from 'electron'
import { mkdirSync, readFileSync, existsSync } from 'node:fs'
import { getSettings, setPreferences, takeNotice } from './store'
import { dispatch } from './commands'
import { buildState } from './services/app-state'
import { nginxCustomDir, nginxModules } from './services/config-generator'
import { phpConfigState, savePhpConfig, openPhpIni, completePhpIni } from './services/php-config'
import {
  installPhpExtension,
  phpExtensionsState,
  removePhpExtension
} from './services/php-extensions'
import {
  mysqlConfigState,
  saveMysqlConfig,
  openMysqlIni,
  completeMysqlIni
} from './services/mysql-config'
import {
  redisConfigState,
  saveRedisConfig,
  openRedisConf,
  openRedisData
} from './services/redis-config'
import { cancelDownload } from './services/downloader'
import { cancelNodeDownload, nodeState, openNodeDir } from './services/node-manager'
import { cancelMailpitInstall, setMailpitProgressReporter } from './services/mailpit'
import { cancelJobsByCommand, cancelJobsByMeta, onJobProgress, waitJob, type JobRecord } from './services/jobs'
import { refreshCatalog } from './services/version-source'
import { configDir, homeDir, logsDir, runtimeDir, wwwDir } from './paths'
import { isAutoStartEnabled, setAutoStart } from './services/autostart'
import { syncGlobalCommands } from './services/env-path'
import {
  createToken,
  listTokens,
  revokeAllTokens,
  revokeToken,
  setTrustedMode,
  trustedState
} from './services/control-auth'
import { resolveConfirmation, setConfirmationNotifier } from './services/control-confirm'
import {
  agentConfigState,
  agentState,
  cancelAgent,
  clearAgent,
  saveAgentConfig,
  sendAgentMessage,
  setAgentNotifier
} from './services/ai-agent'
import { controlServerInfo, restartControlServer } from './services/control-server'
import { openSite, openSiteRoot, pickSiteRoot } from './services/site-manager'
import {
  apiState,
  clearCookies,
  clearHistory,
  exportDocsToFile,
  findCollection,
  importCurl,
  importOpenapiAndSave,
  duplicateCollection,
  duplicateNode,
  moveNode,
  removeCookie,
  reorderCollections,
  run as runApi,
  send as sendApi
} from './services/api-client'
import { checkUpdate } from './services/update-check'
import {
  createPgDatabase,
  dropPgDatabase,
  listTables as listPostgresTables,
  pgOverview,
  pgQuery
} from './services/postgres-admin'
import { openPgConf, pgConfigState, savePgConfig } from './services/postgres-config'
import {
  listCollections as listMongoCollections,
  listDatabases as listMongoDatabases,
  listDocuments as listMongoDocuments,
  mongoOverview,
  queryDocuments as queryMongoDocuments,
  selectMongo
} from './services/mongo-admin'
import type {
  AgentEvent,
  AiAgentConfigPatch,
  AiConfirmationDecision,
  AiConfirmationRequest,
  AiPreset,
  AiState,
  AiTrustedMode,
  AppConfig,
  AppPreferences,
  AppState,
  CreateAccountInput,
  DownloadProgress,
  OpenTarget,
  PreferencesState,
  MockHit,
  MockStartInput,
  MockStatus,
  NodeDownloadProgress,
  MailpitDownloadProgress,
  ServiceKind,
  SiteInput,
  SiteTaskInput,
  GlobalTaskInput,
  GlobalTasksState,
  TaskScriptInput
} from '../shared/types'

const KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql']

function isKind(value: unknown): value is ServiceKind {
  return typeof value === 'string' && (KINDS as string[]).includes(value)
}

/**
 * IPC 是命令内核的适配器：renderer 仍拿到原来的返回值 / 错误，
 * 但服务、版本、站点、数据库等操作与 CLI 走同一条命令路径。
 */
async function invoke<T>(name: string, params: Record<string, unknown> = {}): Promise<T> {
  const result = await dispatch(name, params, { source: 'ipc', wait: true })
  if (!result.ok) throw new Error(result.error.message)
  return result.data as T
}

/** 长任务命令返回 jobId；界面侧等待任务结束再刷新状态 */
async function runJob<T>(
  name: string,
  params: Record<string, unknown>
): Promise<{ job: JobRecord; data: T }> {
  const started = await invoke<{ jobId: string }>(name, params)
  const job = await waitJob(started.jobId)
  if (job.status !== 'succeeded') {
    throw new Error(job.error || (job.status === 'canceled' ? '任务已取消' : '任务失败'))
  }
  return { job, data: job.result as T }
}

function isCreateAccountInput(value: unknown): value is CreateAccountInput {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return (
    typeof input.user === 'string' &&
    typeof input.host === 'string' &&
    typeof input.password === 'string' &&
    typeof input.database === 'string' &&
    typeof input.readOnly === 'boolean'
  )
}

function isSiteInput(value: unknown): value is SiteInput {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return (
    (input.id === undefined || typeof input.id === 'string') &&
    typeof input.name === 'string' &&
    Array.isArray(input.domains) &&
    input.domains.every((item) => typeof item === 'string') &&
    typeof input.projectDir === 'string' &&
    (input.publicDir === undefined || typeof input.publicDir === 'string') &&
    typeof input.phpVersion === 'string' &&
    (input.nodeVersion === undefined || typeof input.nodeVersion === 'string') &&
    (input.indexFiles === undefined || typeof input.indexFiles === 'string') &&
    (input.extraConfig === undefined || typeof input.extraConfig === 'string') &&
    (input.notes === undefined || typeof input.notes === 'string') &&
    typeof input.ssl === 'boolean' &&
    typeof input.port === 'number' &&
    Number.isInteger(input.port) &&
    input.port >= 1 &&
    input.port <= 65535
  )
}

function isTaskScriptInput(value: unknown): value is TaskScriptInput {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return (
    (input.id === undefined || typeof input.id === 'string') &&
    typeof input.name === 'string' &&
    (input.runner === undefined || input.runner === 'php' || input.runner === 'node') &&
    typeof input.command === 'string' &&
    (input.note === undefined || typeof input.note === 'string')
  )
}

function isSiteTaskInput(value: unknown): value is SiteTaskInput {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return (
    (input.id === undefined || typeof input.id === 'string') &&
    typeof input.siteId === 'string' &&
    (input.kind === 'cron' || input.kind === 'queue') &&
    (input.runner === undefined || input.runner === 'php' || input.runner === 'node') &&
    (input.scriptId === undefined || typeof input.scriptId === 'string') &&
    typeof input.name === 'string' &&
    typeof input.command === 'string' &&
    (input.cron === undefined || typeof input.cron === 'string') &&
    (input.enabled === undefined || typeof input.enabled === 'boolean') &&
    (input.autoStart === undefined || typeof input.autoStart === 'boolean') &&
    (input.autoRestart === undefined || typeof input.autoRestart === 'boolean')
  )
}

function isGlobalTaskInput(value: unknown): value is GlobalTaskInput {
  if (!value || typeof value !== 'object') return false
  const input = value as Record<string, unknown>
  return (
    (input.id === undefined || typeof input.id === 'string') &&
    (input.kind === 'cron' || input.kind === 'queue') &&
    (input.runner === undefined || input.runner === 'php' || input.runner === 'node') &&
    (input.scriptId === undefined || typeof input.scriptId === 'string') &&
    typeof input.name === 'string' &&
    typeof input.command === 'string' &&
    typeof input.cwd === 'string' &&
    (input.cron === undefined || typeof input.cron === 'string') &&
    (input.enabled === undefined || typeof input.enabled === 'boolean') &&
    (input.autoStart === undefined || typeof input.autoStart === 'boolean') &&
    (input.autoRestart === undefined || typeof input.autoRestart === 'boolean')
  )
}

function isPreferencePatch(value: unknown): value is Partial<AppPreferences> {  if (!value || typeof value !== 'object') return false
  const patch = value as Record<string, unknown>
  if (patch.closeToTray !== undefined && typeof patch.closeToTray !== 'boolean') return false
  if (patch.autoStart !== undefined && typeof patch.autoStart !== 'boolean') return false
  if (patch.theme !== undefined && patch.theme !== 'dark' && patch.theme !== 'light') return false
  if (
    patch.controlPort !== undefined &&
    (typeof patch.controlPort !== 'number' ||
      !Number.isInteger(patch.controlPort) ||
      patch.controlPort < 1 ||
      patch.controlPort > 65535)
  ) {
    return false
  }
  if (patch.autoStartServices !== undefined) {
    if (!patch.autoStartServices || typeof patch.autoStartServices !== 'object') return false
    const map = patch.autoStartServices as Record<string, unknown>
    if (KINDS.some((kind) => typeof map[kind] !== 'boolean')) return false
  }
  return true
}

async function preferencesState(): Promise<PreferencesState> {
  return {
    ...getSettings().preferences,
    autoStartRegistered: await isAutoStartEnabled(),
    controlPortActive: controlServerInfo()?.port ?? 0
  }
}

function broadcastProgress(progress: DownloadProgress): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('download:progress', progress)
  }
}

function broadcastNodeProgress(progress: NodeDownloadProgress): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('node:download-progress', progress)
  }
}

function broadcastMailpitProgress(progress: MailpitDownloadProgress): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('mailpit:download-progress', progress)
  }
}

const flashingWindows = new WeakSet<BrowserWindow>()
const activeNotifications = new Set<Notification>()

/** 把 DevDock 从最小化 / 托盘唤到前台，并让任务栏闪烁直到用户聚焦 */
function focusForConfirmation(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  const wasFocused = win.isFocused()
  if (win.isMinimized()) win.restore()
  if (!win.isVisible()) win.show()
  app.focus({ steal: true })
  win.focus()
  win.moveTop()
  if (!wasFocused && !flashingWindows.has(win)) {
    flashingWindows.add(win)
    win.flashFrame(true)
    win.once('focus', () => {
      flashingWindows.delete(win)
      win.flashFrame(false)
    })
  }
  // 聚焦成功时立即停止闪烁；聚焦失败则保留闪烁提醒
  if (win.isFocused()) {
    flashingWindows.delete(win)
    win.flashFrame(false)
  }
}

/** 窗口在托盘或后台时补一条系统通知，点击通知回到确认窗口；通知失败不能影响窗口内确认 */
function notifyConfirmation(request: AiConfirmationRequest, win: BrowserWindow): void {
  try {
    if (!Notification.isSupported()) return
    const notice = new Notification({
      title: 'DevDock 需要确认',
      body: `token「${request.tokenLabel}」请求执行 ${request.command}`
    })
    activeNotifications.add(notice)
    notice.on('click', () => {
      activeNotifications.delete(notice)
      focusForConfirmation(win)
    })
    notice.on('close', () => activeNotifications.delete(notice))
    notice.on('failed', () => activeNotifications.delete(notice))
    notice.show()
  } catch {
    // 系统通知不可用时，仍由窗口内确认弹窗兜底
  }
}

function aiState(): AiState {
  const info = controlServerInfo()
  const tokens = listTokens()
  return {
    url: info?.url ?? '',
    mcpUrl: info ? `${info.url}/mcp` : '',
    tokens,
    trusts: Object.fromEntries(tokens.map((token) => [token.id, trustedState(token.id)]))
  }
}

const AI_PRESETS: AiPreset[] = ['readonly', 'standard', 'trusted']

export function registerIpc(): void {
  setMailpitProgressReporter(broadcastMailpitProgress)
  setConfirmationNotifier((request) => {
    const windows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed())
    const primary = windows[0]
    const needAttention = Boolean(primary && !primary.isFocused())
    for (const win of windows) {
      try {
        focusForConfirmation(win)
      } catch {
        // 唤起失败仍要继续发送确认弹窗
      }
      try {
        win.webContents.send('ai:confirmation', request)
      } catch {
        // 单个窗口异常不影响其他窗口的确认弹窗
      }
    }
    if (primary && needAttention) notifyConfirmation(request, primary)
  })

  setAgentNotifier((event: AgentEvent) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue
      try {
        win.webContents.send('ai-agent:event', event)
      } catch {
        // 单个窗口异常不影响对话循环
      }
    }
  })

  onJobProgress((job) => {
    const kind = job.meta?.kind
    const version = job.meta?.version
    if (typeof kind !== 'string' || typeof version !== 'string') return
    if (job.status !== 'running' || job.progress.received === undefined) return
    broadcastProgress({
      kind: kind as ServiceKind,
      version,
      received: job.progress.received ?? 0,
      total: job.progress.total ?? 0,
      percent: job.progress.percent ?? 0,
      done: false
    })
  })

  onJobProgress((job) => {
    if (job.command !== 'node.install') return
    const version = job.meta?.version
    if (typeof version !== 'string') return
    if (job.status !== 'running' || job.progress.received === undefined) return
    broadcastNodeProgress({
      version,
      received: job.progress.received ?? 0,
      total: job.progress.total ?? 0,
      percent: job.progress.percent ?? 0,
      done: false
    })
  })

  ipcMain.handle('ai:state', () => aiState())

  ipcMain.handle('ai:create-token', (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('参数错误')
    const value = input as Record<string, unknown>
    if (typeof value.name !== 'string' || !AI_PRESETS.includes(value.preset as AiPreset)) {
      throw new Error('参数错误')
    }
    const days = Number(value.expiresInDays ?? 0)
    return createToken({
      name: value.name,
      preset: value.preset as AiPreset,
      expiresInDays: Number.isFinite(days) ? days : 0
    })
  })

  ipcMain.handle('ai:revoke-token', (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    revokeToken(id)
    return aiState()
  })

  ipcMain.handle('ai:revoke-all-tokens', () => {
    revokeAllTokens()
    return aiState()
  })

  ipcMain.handle('ai:set-trusted', (_event, id: unknown, mode: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    if (mode !== 'off' && mode !== '30m' && mode !== 'session') throw new Error('参数错误')
    if (!setTrustedMode(id, mode as AiTrustedMode)) throw new Error('token 不存在')
    return aiState()
  })

  ipcMain.handle('ai:respond-confirmation', (_event, id: unknown, decision: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    if (decision !== 'once' && decision !== 'trusted30' && decision !== 'deny') {
      throw new Error('参数错误')
    }
    resolveConfirmation(id, decision as AiConfirmationDecision)
  })

  ipcMain.handle('ai-agent:state', () => agentState())

  ipcMain.handle('ai-agent:send', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('参数错误')
    return sendAgentMessage(text)
  })

  ipcMain.handle('ai-agent:cancel', () => cancelAgent())

  ipcMain.handle('ai-agent:clear', () => clearAgent())

  ipcMain.handle('ai-agent:get-config', () => agentConfigState())

  ipcMain.handle('ai-agent:set-config', (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('参数错误')
    const value = input as Record<string, unknown>
    const patch: AiAgentConfigPatch = {}
    if (value.baseUrl !== undefined) {
      if (typeof value.baseUrl !== 'string') throw new Error('参数错误')
      patch.baseUrl = value.baseUrl
    }
    if (value.model !== undefined) {
      if (typeof value.model !== 'string') throw new Error('参数错误')
      patch.model = value.model
    }
    if (value.apiKey !== undefined) {
      if (typeof value.apiKey !== 'string') throw new Error('参数错误')
      patch.apiKey = value.apiKey
    }
    if (value.clearApiKey !== undefined) {
      if (typeof value.clearApiKey !== 'boolean') throw new Error('参数错误')
      patch.clearApiKey = value.clearApiKey
    }
    return saveAgentConfig(patch)
  })

  ipcMain.handle('app:get-state', async () => {
    const state = await invoke<AppState>('system.status')
    return { ...state, notice: takeNotice() ?? undefined }
  })

  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  }))

  ipcMain.handle('app:check-update', () => checkUpdate())

  ipcMain.handle('service:start', async (_event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    return invoke('service.start', { kind })
  })

  ipcMain.handle('service:start-version', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    return invoke('service.startVersion', { kind, version })
  })

  ipcMain.handle('service:stop-version', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    return invoke('service.stopVersion', { kind, version })
  })

  ipcMain.handle('service:start-all', async () => invoke('service.startAll'))

  ipcMain.handle('service:stop', async (_event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    return invoke('service.stop', { kind })
  })

  ipcMain.handle('service:restart', async (_event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    return invoke('service.restart', { kind })
  })

  ipcMain.handle('service:restart-version', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    return invoke('service.restartVersion', { kind, version })
  })

  ipcMain.handle('version:activate', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    return invoke('version.activate', { kind, version })
  })

  ipcMain.handle('version:set-default', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    return invoke('version.setDefault', { kind, version })
  })

  ipcMain.handle(
    'version:remove',
    async (_event, kind: unknown, version: unknown, options: unknown) => {
      if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
      const deleteData =
        Boolean(options) && typeof options === 'object' && (options as Record<string, unknown>).deleteData === true
      return invoke('version.remove', { kind, version, deleteData })
    }
  )

  ipcMain.handle('config:set-port', async (_event, kind: unknown, rawPort: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    if (kind === 'nginx') {
      throw new Error('Nginx 的 HTTP 端口请到「Nginx 参数」面板修改')
    }
    const port = Number(rawPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口需为 1-65535 之间的整数')
    }
    return invoke('version.setPort', { kind, port })
  })

  ipcMain.handle(
    'config:set-version-port',
    async (_event, kind: unknown, version: unknown, rawPort: unknown) => {
      if (!isKind(kind)) throw new Error('未知服务类型')
      if (typeof version !== 'string' || !version.trim()) throw new Error('参数错误')
      const port = Number(rawPort)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('端口需为 1-65535 之间的整数')
      }
      return invoke('version.setVersionPort', { kind, version, port })
    }
  )

  ipcMain.handle('port:inspect', async (_event, rawPort: unknown) => {
    const port = Number(rawPort)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口需为 1-65535 之间的整数')
    }
    return invoke('port.inspect', { port })
  })

  ipcMain.handle('port:kill', async (_event, rawPort: unknown, rawPid: unknown) => {
    const port = Number(rawPort)
    const pid = Number(rawPid)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('端口需为 1-65535 之间的整数')
    }
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('PID 需为正整数')
    return invoke('port.kill', { port, pid })
  })

  ipcMain.handle('cert:state', () => invoke('cert.state'))
  ipcMain.handle('cert:install', () => invoke('cert.install'))
  ipcMain.handle('cert:trust', () => invoke('cert.trust'))
  ipcMain.handle('cert:reissue', () => invoke('cert.reissue'))

  ipcMain.handle('mailpit:state', () => invoke('mailpit.state'))
  ipcMain.handle('mailpit:install', () => invoke('mailpit.install'))
  ipcMain.handle('mailpit:install-cancel', () => cancelMailpitInstall())
  ipcMain.handle('mailpit:uninstall', () => invoke('mailpit.uninstall'))
  ipcMain.handle('mailpit:start', () => invoke('mailpit.start'))
  ipcMain.handle('mailpit:stop', () => invoke('mailpit.stop'))
  ipcMain.handle(
    'mailpit:set-ports',
    async (_event, rawSmtp: unknown, rawUi: unknown) => {
      const smtpPort = Number(rawSmtp)
      const uiPort = Number(rawUi)
      for (const port of [smtpPort, uiPort]) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('端口需为 1-65535 之间的整数')
        }
      }
      return invoke('mailpit.setPorts', { smtpPort, uiPort })
    }
  )

  ipcMain.handle('version:import', async (event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const result = await dialog.showOpenDialog(win!, {
      title: `选择 ${kind} 安装包`,
      properties: ['openFile'],
      filters: [{ name: '压缩包', extensions: ['zip'] }]
    })
    if (result.canceled || !result.filePaths.length) return buildState()
    await runJob('version.import', { kind, path: result.filePaths[0] })
    return buildState()
  })

  ipcMain.handle('version:download', async (_event, kind: unknown, version: unknown) => {
    if (!isKind(kind) || typeof version !== 'string') throw new Error('参数错误')
    try {
      const { job } = await runJob('version.install', { kind, version })
      broadcastProgress({
        kind,
        version,
        received: job.progress.received ?? 0,
        total: job.progress.total ?? 0,
        percent: 100,
        done: true
      })
    } catch (error) {
      broadcastProgress({
        kind,
        version,
        received: 0,
        total: 0,
        percent: 0,
        done: true,
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    return buildState()
  })

  ipcMain.handle('version:cancel', (_event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    cancelDownload(kind)
    cancelJobsByMeta('kind', kind)
  })

  ipcMain.handle('node:state', () => nodeState())

  ipcMain.handle('node:refresh-catalog', () => invoke('node.refreshCatalog', {}))

  ipcMain.handle('node:download', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    try {
      const { job } = await runJob('node.install', { version })
      broadcastNodeProgress({
        version,
        received: job.progress.received ?? 0,
        total: job.progress.total ?? 0,
        percent: 100,
        done: true
      })
    } catch (error) {
      broadcastNodeProgress({
        version,
        received: 0,
        total: 0,
        percent: 0,
        done: true,
        error: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    return nodeState()
  })

  ipcMain.handle('node:cancel', () => {
    cancelNodeDownload()
    cancelJobsByCommand('node.install')
  })

  ipcMain.handle('node:import', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const result = await dialog.showOpenDialog(win!, {
      title: '选择 Node 安装包',
      properties: ['openFile'],
      filters: [{ name: 'Node zip', extensions: ['zip'] }]
    })
    if (result.canceled || !result.filePaths.length) return nodeState()
    await runJob('node.import', { path: result.filePaths[0] })
    return nodeState()
  })

  ipcMain.handle('node:remove', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return invoke('node.remove', { version })
  })

  ipcMain.handle('node:set-default', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return invoke('node.setDefault', { version })
  })

  ipcMain.handle('node:set-registry', (_event, registry: unknown) => {
    if (typeof registry !== 'string') throw new Error('参数错误')
    return invoke('node.setRegistry', { registry })
  })

  ipcMain.handle('node:set-global', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('参数错误')
    return invoke('node.setGlobal', { enabled })
  })

  ipcMain.handle('node:open-dir', async (_event, version: unknown) => {
    if (version !== undefined && typeof version !== 'string') throw new Error('参数错误')
    await openNodeDir(version)
  })

  ipcMain.handle('catalog:refresh', async (_event, kind: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    await refreshCatalog(kind)
    return buildState()
  })

  ipcMain.handle('log:read', async (_event, kind: unknown, lines: unknown) => {
    if (!isKind(kind)) throw new Error('未知服务类型')
    const count = Math.min(Math.max(Number(lines) || 300, 1), 5000)
    const result = await invoke<{ text: string }>('log.read', { kind, lines: count })
    return result.text
  })

  ipcMain.handle('app:open-path', async (_event, target: unknown) => {
    const map: Record<OpenTarget, string> = {
      home: homeDir,
      runtime: runtimeDir,
      www: wwwDir,
      logs: logsDir,
      config: configDir,
      'nginx-custom': nginxCustomDir()
    }
    const dir = map[target as OpenTarget]
    if (!dir) throw new Error('未知目录')
    if (target === 'nginx-custom') mkdirSync(dir, { recursive: true })
    await shell.openPath(dir)
  })

  ipcMain.handle('app:open-url', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('非法地址')
    await shell.openExternal(url)
  })

  ipcMain.handle('app:copy-text', (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('参数错误')
    clipboard.writeText(text)
  })

  ipcMain.handle('nginx:modules', () => nginxModules())

  ipcMain.handle('php:config', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return phpConfigState(version)
  })

  ipcMain.handle('php:save-config', (_event, version: unknown, config: unknown) => {
    if (typeof version !== 'string' || !config || typeof config !== 'object') throw new Error('参数错误')
    const state = savePhpConfig(version, config)
    void syncGlobalCommands().catch(() => undefined)
    return state
  })

  ipcMain.handle('php:open-ini', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    await openPhpIni(version)
  })

  ipcMain.handle('php:complete-ini', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    const result = completePhpIni(version)
    void syncGlobalCommands().catch(() => undefined)
    return result
  })

  ipcMain.handle('php:extensions', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return phpExtensionsState(version)
  })

  ipcMain.handle('php:install-extension', async (_event, version: unknown, ext: unknown) => {
    if (typeof version !== 'string' || typeof ext !== 'string') throw new Error('参数错误')
    const state = await installPhpExtension(version, ext)
    void syncGlobalCommands().catch(() => undefined)
    return state
  })

  ipcMain.handle('php:remove-extension', (_event, version: unknown, ext: unknown) => {
    if (typeof version !== 'string' || typeof ext !== 'string') throw new Error('参数错误')
    const state = removePhpExtension(version, ext)
    void syncGlobalCommands().catch(() => undefined)
    return state
  })

  ipcMain.handle('mysql:config', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return mysqlConfigState(version)
  })

  ipcMain.handle('mysql:save-config', (_event, version: unknown, config: unknown) => {
    if (typeof version !== 'string' || !config || typeof config !== 'object') throw new Error('参数错误')
    return saveMysqlConfig(version, config)
  })

  ipcMain.handle('mysql:open-ini', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    await openMysqlIni(version)
  })

  ipcMain.handle('mysql:complete-ini', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return completeMysqlIni(version)
  })

  ipcMain.handle('redis:config', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return redisConfigState(version)
  })

  ipcMain.handle('redis:save-config', (_event, version: unknown, config: unknown) => {
    if (typeof version !== 'string' || !config || typeof config !== 'object') throw new Error('参数错误')
    return saveRedisConfig(version, config)
  })

  ipcMain.handle('redis:open-conf', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    await openRedisConf(version)
  })

  ipcMain.handle('redis:open-data', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    await openRedisData(version)
  })

  ipcMain.handle('mysql:overview', () => invoke('db.overview'))

  ipcMain.handle('mysql:select', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return invoke('db.select', { version })
  })

  ipcMain.handle('mysql:set-root-password', async (_event, currentPassword: unknown, newPassword: unknown) => {
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') throw new Error('参数错误')
    await invoke('db.setRootPassword', { currentPassword, newPassword })
  })

  ipcMain.handle('mysql:accounts', () => invoke('db.accounts'))

  ipcMain.handle('mysql:create-account', async (_event, input: unknown) => {
    if (!isCreateAccountInput(input)) throw new Error('参数错误')
    await invoke('db.createAccount', { ...input })
  })

  ipcMain.handle('mysql:drop-account', async (_event, user: unknown, host: unknown) => {
    if (typeof user !== 'string' || typeof host !== 'string') throw new Error('参数错误')
    await invoke('db.dropAccount', { user, host })
  })

  ipcMain.handle('mysql:databases', async () => {
    const result = await invoke<{ databases: string[] }>('db.list')
    return result.databases
  })

  ipcMain.handle('mysql:create-database', async (_event, name: unknown) => {
    if (typeof name !== 'string') throw new Error('参数错误')
    await invoke('db.create', { name })
  })

  ipcMain.handle('mysql:tables', async (_event, database: unknown) => {
    if (typeof database !== 'string') throw new Error('参数错误')
    const result = await invoke<{ tables: string[] }>('db.tables', { database })
    return result.tables
  })

  ipcMain.handle('mysql:table', async (_event, database: unknown, table: unknown) => {
    if (typeof database !== 'string' || typeof table !== 'string') throw new Error('参数错误')
    return invoke('db.table', { database, table })
  })

  ipcMain.handle('mysql:query', async (_event, sql: unknown, database: unknown) => {
    if (typeof sql !== 'string' || typeof database !== 'string') throw new Error('参数错误')
    return invoke('db.query', { sql, database })
  })

  ipcMain.handle('mysql:export', async (_event, databases: unknown, targetPath: unknown) => {
    if (!Array.isArray(databases) || !databases.every((item) => typeof item === 'string')) {
      throw new Error('参数错误')
    }
    if (targetPath !== undefined && typeof targetPath !== 'string') throw new Error('参数错误')
    const { data } = await runJob<{ path: string }>('db.dump', { databases, path: targetPath })
    return data.path
  })

  ipcMain.handle('mysql:import', async (_event, database: unknown, sourcePath: unknown) => {
    if (typeof database !== 'string') throw new Error('参数错误')
    if (sourcePath !== undefined && typeof sourcePath !== 'string') throw new Error('参数错误')
    const { data } = await runJob<{ path: string }>('db.import', { database, path: sourcePath })
    return data.path
  })

  ipcMain.handle('mysql:logs', () => invoke('db.logs'))

  ipcMain.handle('mongo:overview', () => mongoOverview())

  ipcMain.handle('mongo:select', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return selectMongo(version)
  })

  ipcMain.handle('mongo:databases', () => listMongoDatabases())

  ipcMain.handle('mongo:collections', async (_event, database: unknown) => {
    if (typeof database !== 'string') throw new Error('参数错误')
    return listMongoCollections(database)
  })

  ipcMain.handle('mongo:documents', async (_event, database: unknown, collection: unknown, limit: unknown) => {
    if (typeof database !== 'string' || typeof collection !== 'string') throw new Error('参数错误')
    return listMongoDocuments(database, collection, typeof limit === 'number' ? limit : undefined)
  })

  ipcMain.handle(
    'mongo:query',
    async (_event, database: unknown, collection: unknown, filter: unknown, limit: unknown) => {
      if (typeof database !== 'string' || typeof collection !== 'string' || typeof filter !== 'string') {
        throw new Error('参数错误')
      }
      return queryMongoDocuments(
        database,
        collection,
        filter,
        typeof limit === 'number' ? limit : undefined
      )
    }
  )

  ipcMain.handle('pg:overview', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return pgOverview(version)
  })

  ipcMain.handle('pg:tables', async (_event, version: unknown, db: unknown) => {
    if (typeof version !== 'string' || typeof db !== 'string') throw new Error('参数错误')
    return listPostgresTables(version, db)
  })

  ipcMain.handle('pg:query', async (_event, version: unknown, db: unknown, sql: unknown) => {
    if (typeof version !== 'string' || typeof db !== 'string' || typeof sql !== 'string') {
      throw new Error('参数错误')
    }
    return pgQuery(version, db, sql)
  })

  ipcMain.handle('pg:create-database', async (_event, version: unknown, name: unknown) => {
    if (typeof version !== 'string' || typeof name !== 'string') throw new Error('参数错误')
    return createPgDatabase(version, name)
  })

  ipcMain.handle('pg:drop-database', async (_event, version: unknown, name: unknown) => {
    if (typeof version !== 'string' || typeof name !== 'string') throw new Error('参数错误')
    return dropPgDatabase(version, name)
  })

  ipcMain.handle('pg:config', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    return pgConfigState(version)
  })

  ipcMain.handle('pg:save-config', async (_event, version: unknown, config: unknown) => {
    if (typeof version !== 'string' || !config || typeof config !== 'object') throw new Error('参数错误')
    return savePgConfig(version, config)
  })

  ipcMain.handle('pg:open-conf', async (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('参数错误')
    await openPgConf(version)
  })

  ipcMain.handle('sites:list', () => invoke('site.list'))

  ipcMain.handle('sites:save', async (_event, input: unknown) => {
    if (!isSiteInput(input)) throw new Error('参数错误')
    return invoke('site.save', { site: input })
  })

  ipcMain.handle('sites:remove', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('site.remove', { id })
  })

  ipcMain.handle('sites:pick-root', () => pickSiteRoot())

  ipcMain.handle('sites:apply-hosts', () => invoke('site.hostsApply'))

  ipcMain.handle('sites:restore-hosts', () => invoke('site.hostsRestore'))

  ipcMain.handle('sites:hosts-preview', async () => {
    const result = await invoke<{ content: string }>('site.hostsPreview')
    return result.content
  })

  ipcMain.handle('sites:open', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    await openSite(id)
  })

  ipcMain.handle('sites:open-root', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    await openSiteRoot(id)
  })

  ipcMain.handle('sites:sync', async (_event, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || typeof enabled !== 'boolean') throw new Error('参数错误')
    return invoke('site.setSync', { id, enabled })
  })

  ipcMain.handle('sites:save-sync-config', async (_event, id: unknown, config: unknown) => {
    if (typeof id !== 'string' || !config || typeof config !== 'object') throw new Error('参数错误')
    return invoke('site.saveSyncConfig', { id, config })
  })

  ipcMain.handle('tasks:list', async (_event, siteId?: unknown) => {
    if (siteId !== undefined && typeof siteId !== 'string') throw new Error('参数错误')
    return invoke('task.list', siteId ? { siteId } : {})
  })

  ipcMain.handle('tasks:save', async (_event, input: unknown) => {
    if (!isSiteTaskInput(input)) throw new Error('参数错误')
    return invoke('task.save', { task: input })
  })

  ipcMain.handle('tasks:remove', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('task.remove', { id })
  })

  ipcMain.handle('tasks:run', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('task.run', { id })
  })

  ipcMain.handle('tasks:start', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('task.start', { id })
  })

  ipcMain.handle('tasks:stop', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('task.stop', { id })
  })

  ipcMain.handle('tasks:log', async (_event, id: unknown, lines: unknown) => {
    if (typeof id !== 'string' || typeof lines !== 'number') throw new Error('参数错误')
    const result = await invoke<{ text: string }>('task.log', { id, lines })
    return result.text
  })

  ipcMain.handle('scripts:save', async (_event, input: unknown) => {
    if (!isTaskScriptInput(input)) throw new Error('参数错误')
    return invoke('script.save', { script: input })
  })

  ipcMain.handle('scripts:remove', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('script.remove', { id })
  })

  ipcMain.handle('global-tasks:list', () => invoke('globalTask.list', {}))

  ipcMain.handle('global-tasks:save', async (_event, input: unknown) => {
    if (!isGlobalTaskInput(input)) throw new Error('参数错误')
    return invoke('globalTask.save', { task: input })
  })

  ipcMain.handle('global-tasks:remove', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('globalTask.remove', { id })
  })

  ipcMain.handle('global-tasks:run', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('globalTask.run', { id })
  })

  ipcMain.handle('global-tasks:start', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('globalTask.start', { id })
  })

  ipcMain.handle('global-tasks:stop', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('globalTask.stop', { id })
  })

  ipcMain.handle('global-tasks:log', async (_event, id: unknown, lines: unknown) => {
    if (typeof id !== 'string' || typeof lines !== 'number') throw new Error('参数错误')
    const result = await invoke<{ text: string }>('globalTask.log', { id, lines })
    return result.text
  })

  ipcMain.handle('global-tasks:open-dir', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    const state = await invoke<GlobalTasksState>('globalTask.list', {})
    const task = state.tasks.find((item) => item.id === id)
    if (!task) throw new Error('任务不存在')
    if (!existsSync(task.cwd)) throw new Error(`执行目录不存在：${task.cwd}`)
    const failure = await shell.openPath(task.cwd)
    if (failure) throw new Error(failure)
  })

  ipcMain.handle('app:preferences', () => preferencesState())

  ipcMain.handle('app:update-preferences', async (_event, patch: unknown) => {
    if (!isPreferencePatch(patch)) throw new Error('参数错误')
    const previousPort = getSettings().preferences.controlPort
    if (typeof patch.autoStart === 'boolean') {
      await setAutoStart(patch.autoStart)
    }
    setPreferences(patch)
    if (typeof patch.controlPort === 'number' && patch.controlPort !== previousPort) {
      try {
        await restartControlServer()
      } catch (error) {
        throw new Error(
          `控制服务重启失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    return preferencesState()
  })

  ipcMain.handle('env:commands', () => invoke('env.status'))

  ipcMain.handle('env:install-composer', () => invoke('env.installComposer'))

  ipcMain.handle('env:uninstall-composer', () => invoke('env.uninstallComposer'))

  ipcMain.handle('env:set-command', async (_event, kind: unknown, enabled: unknown) => {
    if (kind !== 'php' && kind !== 'mysql' && kind !== 'composer') throw new Error('未知命令类型')
    if (typeof enabled !== 'boolean') throw new Error('参数错误')
    return invoke(enabled ? 'env.enable' : 'env.disable', { kind })
  })

  ipcMain.handle('app:config', () => invoke('config.get'))

  ipcMain.handle('config:defaults', () => invoke('config.defaults'))

  ipcMain.handle('app:save-config', async (_event, value: unknown) => {
    if (!value || typeof value !== 'object') throw new Error('参数错误')
    return invoke('config.set', { config: value as AppConfig })
  })

  ipcMain.handle('api:state', () => apiState())

  ipcMain.handle('api:save-collection', async (_event, collection: unknown) =>
    invoke('api.saveCollection', { collection })
  )

  ipcMain.handle('api:duplicate-collection', async (_event, collectionId: unknown) => {
    if (typeof collectionId !== 'string') throw new Error('参数错误')
    return duplicateCollection(collectionId)
  })

  ipcMain.handle(
    'api:duplicate-node',
    async (_event, collectionId: unknown, nodeId: unknown) => {
      if (typeof collectionId !== 'string' || typeof nodeId !== 'string') {
        throw new Error('参数错误')
      }
      return duplicateNode(collectionId, nodeId)
    }
  )

  ipcMain.handle('api:reorder-collections', async (_event, ids: unknown) => {
    if (!Array.isArray(ids) || ids.some((item) => typeof item !== 'string')) {
      throw new Error('参数错误')
    }
    return reorderCollections(ids as string[])
  })

  ipcMain.handle(
    'api:move-node',
    async (
      _event,
      sourceCollectionId: unknown,
      nodeId: unknown,
      targetCollectionId: unknown,
      targetParentId: unknown,
      targetIndex?: unknown
    ) => {
      if (
        typeof sourceCollectionId !== 'string' ||
        typeof nodeId !== 'string' ||
        typeof targetCollectionId !== 'string' ||
        typeof targetParentId !== 'string' ||
        (targetIndex !== undefined && typeof targetIndex !== 'number')
      ) {
        throw new Error('参数错误')
      }
      return moveNode(
        sourceCollectionId,
        nodeId,
        targetCollectionId,
        targetParentId,
        targetIndex as number | undefined
      )
    }
  )

  ipcMain.handle(
    'api:save-folder',
    async (_event, collectionId: unknown, folder: unknown, parentId?: unknown) => {
      if (typeof collectionId !== 'string') throw new Error('参数错误')
      return invoke('api.saveFolder', { collectionId, folder, parentId })
    }
  )

  ipcMain.handle(
    'api:save-request',
    async (_event, collectionId: unknown, request: unknown, folderId?: unknown) => {
      if (typeof collectionId !== 'string') throw new Error('参数错误')
      return invoke('api.saveRequest', { collectionId, request, folderId })
    }
  )

  ipcMain.handle('api:remove-node', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('api.removeNode', { id })
  })

  ipcMain.handle(
    'api:save-environment',
    async (_event, environment: unknown, globals?: unknown) =>
      invoke('api.saveEnvironment', { environment, globals })
  )

  ipcMain.handle('api:remove-environment', async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return invoke('api.removeEnvironment', { id })
  })

  ipcMain.handle('api:send', async (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('参数错误')
    return sendApi(input as never)
  })

  ipcMain.handle('api:run', async (_event, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('参数错误')
    return runApi(input as never)
  })

  ipcMain.handle('api:import-curl', async (_event, text: unknown) => {
    if (typeof text !== 'string') throw new Error('参数错误')
    return importCurl(text)
  })

  ipcMain.handle('api:import-openapi', async (_event, text?: unknown, path?: unknown) => {
    const source =
      typeof text === 'string' && text.trim()
        ? text
        : typeof path === 'string' && path.trim()
          ? readFileSync(path, 'utf8')
          : ''
    if (!source.trim()) throw new Error('请提供 OpenAPI JSON 文本或文件')
    return importOpenapiAndSave(source)
  })

  ipcMain.handle('api:pick-openapi', async () => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const result = win
      ? await dialog.showOpenDialog(win, {
          title: '选择 OpenAPI / Swagger JSON',
          filters: [{ name: 'JSON', extensions: ['json'] }],
          properties: ['openFile']
        })
      : await dialog.showOpenDialog({
          title: '选择 OpenAPI / Swagger JSON',
          filters: [{ name: 'JSON', extensions: ['json'] }],
          properties: ['openFile']
        })
    return result.canceled ? '' : result.filePaths[0] ?? ''
  })

  ipcMain.handle('api:docs', async (_event, collectionId: unknown) => {
    if (typeof collectionId !== 'string') throw new Error('参数错误')
    return invoke<{ markdown: string }>('api.docs', { collection: collectionId })
  })

  ipcMain.handle('api:export-docs', async (_event, collectionId: unknown) => {
    if (typeof collectionId !== 'string') throw new Error('参数错误')
    const collection = findCollection(collectionId)
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const options = {
      title: '导出接口文档',
      defaultPath: `${collection.name}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }]
    }
    const result = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return ''
    return exportDocsToFile(collectionId, result.filePath)
  })

  ipcMain.handle('api:history-clear', () => clearHistory())

  ipcMain.handle('api:remove-cookie', async (_event, domain: unknown, name: unknown) => {
    if (typeof domain !== 'string' || typeof name !== 'string') throw new Error('参数错误')
    return removeCookie(domain, name)
  })

  ipcMain.handle('api:clear-cookies', () => clearCookies())

  ipcMain.handle('mock:status', async (_event, environment?: unknown) =>
    invoke<MockStatus>('mock.status', {
      environment: typeof environment === 'string' ? environment : undefined
    })
  )

  ipcMain.handle('mock:start', async (_event, input?: unknown) => {
    const params =
      input && typeof input === 'object' ? (input as Record<string, unknown>) : undefined
    return invoke<MockStatus>('mock.start', params)
  })

  ipcMain.handle('mock:stop', () => invoke<MockStatus>('mock.stop'))

  ipcMain.handle('mock:logs', async (_event, lines?: unknown) =>
    invoke<MockHit[]>('mock.logs', {
      lines: typeof lines === 'number' ? lines : undefined
    })
  )

  ipcMain.handle('mock:clear-logs', () => invoke<MockStatus>('mock.clearLogs'))
}
