import { contextBridge, ipcRenderer } from 'electron'
import type {
  AgentEvent,
  AgentSendResult,
  AgentState,
  AiAgentConfigPatch,
  AiAgentConfigState,
  AiConfirmationDecision,
  AiConfirmationRequest,
  AiState,
  AiTokenCreateInput,
  AiTokenCreated,
  AiTrustedMode,
  AppConfig,
  AppPreferences,
  ApiCollection,
  ApiEnvironment,
  ApiFolder,
  ApiKeyValue,
  ApiRequest,
  ApiRequestDraft,
  ApiRunInput,
  ApiRunResult,
  ApiSendInput,
  ApiSendResult,
  ApiState,
  CreateAccountInput,
  DevDockApi,
  DownloadProgress,
  GlobalCommandKind,
  GlobalTaskInput,
  GlobalTasksState,
  MockHit,
  MockStartInput,
  MockStatus,
  MailpitDownloadProgress,
  MysqlConfig,
  NodeDownloadProgress,
  OpenTarget,
  PgConfig,
  PhpConfig,
  PhpIniCompleteResult,
  RedisConfig,
  RemoveVersionOptions,
  ServiceKind,
  SiteInput,
  SiteSyncConfig,
  SiteTaskInput,
  TaskScriptInput,
  SiteTasksState,
  UpdateInfo
} from '../shared/types'

const api: DevDockApi = {
  getState: () => ipcRenderer.invoke('app:get-state'),
  getInfo: () => ipcRenderer.invoke('app:info'),
  checkUpdate: (): Promise<UpdateInfo> => ipcRenderer.invoke('app:check-update'),
  start: (kind: ServiceKind) => ipcRenderer.invoke('service:start', kind),
  startVersion: (kind: ServiceKind, version: string) =>
    ipcRenderer.invoke('service:start-version', kind, version),
  stopVersion: (kind: ServiceKind, version: string) =>
    ipcRenderer.invoke('service:stop-version', kind, version),
  startAll: () => ipcRenderer.invoke('service:start-all'),
  stop: (kind: ServiceKind) => ipcRenderer.invoke('service:stop', kind),
  restart: (kind: ServiceKind) => ipcRenderer.invoke('service:restart', kind),
  restartVersion: (kind: ServiceKind, version: string): Promise<{ restarted: boolean }> =>
    ipcRenderer.invoke('service:restart-version', kind, version),
  activate: (kind: ServiceKind, version: string) => ipcRenderer.invoke('version:activate', kind, version),
  setDefault: (kind: ServiceKind, version: string) =>
    ipcRenderer.invoke('version:set-default', kind, version),
  removeVersion: (kind: ServiceKind, version: string, options?: RemoveVersionOptions) =>
    ipcRenderer.invoke('version:remove', kind, version, options ?? {}),
  setPort: (kind: ServiceKind, port: number) => ipcRenderer.invoke('config:set-port', kind, port),
  setVersionPort: (kind: ServiceKind, version: string, port: number) =>
    ipcRenderer.invoke('config:set-version-port', kind, version, port),
  inspectPort: (port: number) => ipcRenderer.invoke('port:inspect', port),
  killPortOwner: (port: number, pid: number) => ipcRenderer.invoke('port:kill', port, pid),
  certState: () => ipcRenderer.invoke('cert:state'),
  certInstall: () => ipcRenderer.invoke('cert:install'),
  certTrust: () => ipcRenderer.invoke('cert:trust'),
  certReissue: () => ipcRenderer.invoke('cert:reissue'),
  mailpitState: () => ipcRenderer.invoke('mailpit:state'),
  mailpitInstall: () => ipcRenderer.invoke('mailpit:install'),
  mailpitStart: () => ipcRenderer.invoke('mailpit:start'),
  mailpitStop: () => ipcRenderer.invoke('mailpit:stop'),
  mailpitSetPorts: (smtpPort: number, uiPort: number) =>
    ipcRenderer.invoke('mailpit:set-ports', smtpPort, uiPort),
  mailpitCancelInstall: () => ipcRenderer.invoke('mailpit:install-cancel'),
  mailpitUninstall: () => ipcRenderer.invoke('mailpit:uninstall'),
  onMailpitDownload: (cb: (progress: MailpitDownloadProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: MailpitDownloadProgress): void => cb(progress)
    ipcRenderer.on('mailpit:download-progress', handler)
    return () => ipcRenderer.removeListener('mailpit:download-progress', handler)
  },
  importZip: (kind: ServiceKind) => ipcRenderer.invoke('version:import', kind),
  download: (kind: ServiceKind, version: string) => ipcRenderer.invoke('version:download', kind, version),
  refreshCatalog: (kind: ServiceKind) => ipcRenderer.invoke('catalog:refresh', kind),
  cancel: (kind: ServiceKind) => ipcRenderer.invoke('version:cancel', kind),
  readLog: (kind: ServiceKind, lines: number) => ipcRenderer.invoke('log:read', kind, lines),
  openPath: (target: OpenTarget) => ipcRenderer.invoke('app:open-path', target),
  openUrl: (url: string) => ipcRenderer.invoke('app:open-url', url),
  copyText: (text: string) => ipcRenderer.invoke('app:copy-text', text),
  phpConfig: (version: string) => ipcRenderer.invoke('php:config', version),
  phpSaveConfig: (version: string, config: PhpConfig) =>
    ipcRenderer.invoke('php:save-config', version, config),
  phpOpenIni: (version: string) => ipcRenderer.invoke('php:open-ini', version),
  phpCompleteIni: (version: string): Promise<PhpIniCompleteResult> =>
    ipcRenderer.invoke('php:complete-ini', version),
  phpExtensions: (version: string) => ipcRenderer.invoke('php:extensions', version),
  phpInstallExtension: (version: string, ext: string) =>
    ipcRenderer.invoke('php:install-extension', version, ext),
  phpRemoveExtension: (version: string, ext: string) =>
    ipcRenderer.invoke('php:remove-extension', version, ext),
  pgOverview: (version: string) => ipcRenderer.invoke('pg:overview', version),
  pgTables: (version: string, db: string) => ipcRenderer.invoke('pg:tables', version, db),
  pgQuery: (version: string, db: string, sql: string) => ipcRenderer.invoke('pg:query', version, db, sql),
  pgCreateDatabase: (version: string, name: string) =>
    ipcRenderer.invoke('pg:create-database', version, name),
  pgDropDatabase: (version: string, name: string) =>
    ipcRenderer.invoke('pg:drop-database', version, name),
  pgConfig: (version: string) => ipcRenderer.invoke('pg:config', version),
  pgSaveConfig: (version: string, config: PgConfig) =>
    ipcRenderer.invoke('pg:save-config', version, config),
  pgOpenConf: (version: string) => ipcRenderer.invoke('pg:open-conf', version),
  nginxModules: () => ipcRenderer.invoke('nginx:modules'),
  mysqlConfig: (version: string) => ipcRenderer.invoke('mysql:config', version),
  mysqlSaveConfig: (version: string, config: MysqlConfig) =>
    ipcRenderer.invoke('mysql:save-config', version, config),
  mysqlOpenIni: (version: string) => ipcRenderer.invoke('mysql:open-ini', version),
  mysqlCompleteIni: (version: string) => ipcRenderer.invoke('mysql:complete-ini', version),
  redisConfig: (version: string) => ipcRenderer.invoke('redis:config', version),
  redisSaveConfig: (version: string, config: RedisConfig) =>
    ipcRenderer.invoke('redis:save-config', version, config),
  redisOpenConf: (version: string) => ipcRenderer.invoke('redis:open-conf', version),
  redisOpenData: (version: string) => ipcRenderer.invoke('redis:open-data', version),
  onDownload: (cb: (progress: DownloadProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: DownloadProgress): void => cb(progress)
    ipcRenderer.on('download:progress', handler)
    return () => ipcRenderer.removeListener('download:progress', handler)
  },
  nodeState: () => ipcRenderer.invoke('node:state'),
  nodeRefreshCatalog: () => ipcRenderer.invoke('node:refresh-catalog'),
  nodeDownload: (version: string) => ipcRenderer.invoke('node:download', version),
  nodeCancel: () => ipcRenderer.invoke('node:cancel'),
  nodeImportZip: () => ipcRenderer.invoke('node:import'),
  nodeRemove: (version: string) => ipcRenderer.invoke('node:remove', version),
  nodeSetDefault: (version: string) => ipcRenderer.invoke('node:set-default', version),
  nodeSetRegistry: (registry: string) => ipcRenderer.invoke('node:set-registry', registry),
  nodeSetGlobal: (enabled: boolean) => ipcRenderer.invoke('node:set-global', enabled),
  nodeOpenDir: (version?: string) => ipcRenderer.invoke('node:open-dir', version),
  onNodeDownload: (cb: (progress: NodeDownloadProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: NodeDownloadProgress): void =>
      cb(progress)
    ipcRenderer.on('node:download-progress', handler)
    return () => ipcRenderer.removeListener('node:download-progress', handler)
  },
  mysqlOverview: () => ipcRenderer.invoke('mysql:overview'),
  mysqlSelect: (version: string) => ipcRenderer.invoke('mysql:select', version),
  mysqlSetRootPassword: (currentPassword: string, newPassword: string) =>
    ipcRenderer.invoke('mysql:set-root-password', currentPassword, newPassword),
  mysqlAccounts: () => ipcRenderer.invoke('mysql:accounts'),
  mysqlCreateAccount: (input: CreateAccountInput) => ipcRenderer.invoke('mysql:create-account', input),
  mysqlDropAccount: (user: string, host: string) => ipcRenderer.invoke('mysql:drop-account', user, host),
  mysqlDatabases: () => ipcRenderer.invoke('mysql:databases'),
  mysqlCreateDatabase: (name: string) => ipcRenderer.invoke('mysql:create-database', name),
  mysqlTables: (database: string) => ipcRenderer.invoke('mysql:tables', database),
  mysqlTable: (database: string, table: string) => ipcRenderer.invoke('mysql:table', database, table),
  mysqlQuery: (sql: string, database: string) => ipcRenderer.invoke('mysql:query', sql, database),
  mysqlExport: (databases: string[], targetPath?: string) =>
    ipcRenderer.invoke('mysql:export', databases, targetPath),
  mysqlImport: (database: string, sourcePath?: string) =>
    ipcRenderer.invoke('mysql:import', database, sourcePath),
  mysqlLogs: () => ipcRenderer.invoke('mysql:logs'),
  mongoOverview: () => ipcRenderer.invoke('mongo:overview'),
  mongoSelect: (version: string) => ipcRenderer.invoke('mongo:select', version),
  mongoDatabases: () => ipcRenderer.invoke('mongo:databases'),
  mongoCollections: (database: string) => ipcRenderer.invoke('mongo:collections', database),
  mongoDocuments: (database: string, collection: string, limit?: number) =>
    ipcRenderer.invoke('mongo:documents', database, collection, limit),
  mongoQuery: (database: string, collection: string, filter: string, limit?: number) =>
    ipcRenderer.invoke('mongo:query', database, collection, filter, limit),
  sitesList: () => ipcRenderer.invoke('sites:list'),
  sitesSave: (input: SiteInput) => ipcRenderer.invoke('sites:save', input),
  sitesRemove: (id: string) => ipcRenderer.invoke('sites:remove', id),
  sitesPickRoot: () => ipcRenderer.invoke('sites:pick-root'),
  sitesApplyHosts: () => ipcRenderer.invoke('sites:apply-hosts'),
  sitesRestoreHosts: () => ipcRenderer.invoke('sites:restore-hosts'),
  sitesHostsPreview: () => ipcRenderer.invoke('sites:hosts-preview'),
  sitesOpen: (id: string) => ipcRenderer.invoke('sites:open', id),
  sitesOpenRoot: (id: string) => ipcRenderer.invoke('sites:open-root', id),
  sitesSync: (id: string, enabled: boolean) => ipcRenderer.invoke('sites:sync', id, enabled),
  sitesSaveSyncConfig: (id: string, config: SiteSyncConfig) =>
    ipcRenderer.invoke('sites:save-sync-config', id, config),
  tasksList: (siteId?: string): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:list', siteId),
  taskSave: (input: SiteTaskInput): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:save', input),
  taskRemove: (id: string): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:remove', id),
  taskRun: (id: string): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:run', id),
  taskStart: (id: string): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:start', id),
  taskStop: (id: string): Promise<SiteTasksState> => ipcRenderer.invoke('tasks:stop', id),
  taskLog: (id: string, lines: number): Promise<string> => ipcRenderer.invoke('tasks:log', id, lines),
  scriptSave: (input: TaskScriptInput): Promise<SiteTasksState> =>
    ipcRenderer.invoke('scripts:save', input),
  scriptRemove: (id: string): Promise<SiteTasksState> => ipcRenderer.invoke('scripts:remove', id),
  globalTasksList: (): Promise<GlobalTasksState> => ipcRenderer.invoke('global-tasks:list'),
  globalTaskSave: (input: GlobalTaskInput): Promise<GlobalTasksState> =>
    ipcRenderer.invoke('global-tasks:save', input),
  globalTaskRemove: (id: string): Promise<GlobalTasksState> =>
    ipcRenderer.invoke('global-tasks:remove', id),
  globalTaskRun: (id: string): Promise<GlobalTasksState> => ipcRenderer.invoke('global-tasks:run', id),
  globalTaskStart: (id: string): Promise<GlobalTasksState> =>
    ipcRenderer.invoke('global-tasks:start', id),
  globalTaskStop: (id: string): Promise<GlobalTasksState> =>
    ipcRenderer.invoke('global-tasks:stop', id),
  globalTaskLog: (id: string, lines: number): Promise<string> =>
    ipcRenderer.invoke('global-tasks:log', id, lines),
  globalTaskOpenDir: (id: string): Promise<void> =>
    ipcRenderer.invoke('global-tasks:open-dir', id),
  apiState: (): Promise<ApiState> => ipcRenderer.invoke('api:state'),
  apiSaveCollection: (collection: ApiCollection): Promise<ApiState> =>
    ipcRenderer.invoke('api:save-collection', collection),
  apiReorderCollections: (ids: string[]): Promise<ApiState> =>
    ipcRenderer.invoke('api:reorder-collections', ids),
  apiDuplicateCollection: (collectionId: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:duplicate-collection', collectionId),
  apiDuplicateNode: (collectionId: string, nodeId: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:duplicate-node', collectionId, nodeId),
  apiMoveNode: (
    sourceCollectionId: string,
    nodeId: string,
    targetCollectionId: string,
    targetParentId: string,
    targetIndex?: number
  ): Promise<ApiState> =>
    ipcRenderer.invoke(
      'api:move-node',
      sourceCollectionId,
      nodeId,
      targetCollectionId,
      targetParentId,
      targetIndex
    ),
  apiSaveFolder: (collectionId: string, folder: ApiFolder, parentId?: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:save-folder', collectionId, folder, parentId),
  apiSaveRequest: (collectionId: string, request: ApiRequest, folderId?: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:save-request', collectionId, request, folderId),
  apiRemoveNode: (id: string): Promise<ApiState> => ipcRenderer.invoke('api:remove-node', id),
  apiSaveEnvironment: (
    environment: ApiEnvironment | null,
    globals?: ApiKeyValue[]
  ): Promise<ApiState> => ipcRenderer.invoke('api:save-environment', environment, globals),
  apiRemoveEnvironment: (id: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:remove-environment', id),
  apiSend: (input: ApiSendInput): Promise<ApiSendResult> => ipcRenderer.invoke('api:send', input),
  apiRun: (input: ApiRunInput): Promise<ApiRunResult> => ipcRenderer.invoke('api:run', input),
  apiImportCurl: (text: string): Promise<ApiRequestDraft> =>
    ipcRenderer.invoke('api:import-curl', text),
  apiImportOpenapi: (text?: string, path?: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:import-openapi', text, path),
  apiPickOpenapi: (): Promise<string> => ipcRenderer.invoke('api:pick-openapi'),
  apiDocs: (collectionId: string): Promise<{ markdown: string }> =>
    ipcRenderer.invoke('api:docs', collectionId),
  apiExportDocs: (collectionId: string): Promise<string> =>
    ipcRenderer.invoke('api:export-docs', collectionId),
  apiHistoryClear: (): Promise<ApiState> => ipcRenderer.invoke('api:history-clear'),
  apiRemoveCookie: (domain: string, name: string): Promise<ApiState> =>
    ipcRenderer.invoke('api:remove-cookie', domain, name),
  apiClearCookies: (): Promise<ApiState> => ipcRenderer.invoke('api:clear-cookies'),
  mockStatus: (environment?: string): Promise<MockStatus> =>
    ipcRenderer.invoke('mock:status', environment),
  mockStart: (input?: MockStartInput): Promise<MockStatus> =>
    ipcRenderer.invoke('mock:start', input),
  mockStop: (): Promise<MockStatus> => ipcRenderer.invoke('mock:stop'),
  mockLogs: (lines?: number): Promise<MockHit[]> => ipcRenderer.invoke('mock:logs', lines),
  mockClearLogs: (): Promise<MockStatus> => ipcRenderer.invoke('mock:clear-logs'),
  preferences: () => ipcRenderer.invoke('app:preferences'),
  updatePreferences: (patch: Partial<AppPreferences>) => ipcRenderer.invoke('app:update-preferences', patch),
  globalCommands: () => ipcRenderer.invoke('env:commands'),
  setGlobalCommand: (kind: GlobalCommandKind, enabled: boolean) =>
    ipcRenderer.invoke('env:set-command', kind, enabled),
  installComposer: () => ipcRenderer.invoke('env:install-composer'),
  uninstallComposer: () => ipcRenderer.invoke('env:uninstall-composer'),
  aiState: (): Promise<AiState> => ipcRenderer.invoke('ai:state'),
  aiCreateToken: (input: AiTokenCreateInput): Promise<AiTokenCreated> =>
    ipcRenderer.invoke('ai:create-token', input),
  aiRevokeToken: (id: string): Promise<AiState> => ipcRenderer.invoke('ai:revoke-token', id),
  aiRevokeAllTokens: (): Promise<AiState> => ipcRenderer.invoke('ai:revoke-all-tokens'),
  aiSetTrusted: (id: string, mode: AiTrustedMode): Promise<AiState> =>
    ipcRenderer.invoke('ai:set-trusted', id, mode),
  onAiConfirmation: (cb: (request: AiConfirmationRequest) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, request: AiConfirmationRequest): void => cb(request)
    ipcRenderer.on('ai:confirmation', handler)
    return () => ipcRenderer.removeListener('ai:confirmation', handler)
  },
  aiRespondConfirmation: (id: string, decision: AiConfirmationDecision) =>
    ipcRenderer.invoke('ai:respond-confirmation', id, decision),
  aiAgentState: (): Promise<AgentState> => ipcRenderer.invoke('ai-agent:state'),
  aiAgentSend: (text: string): Promise<AgentSendResult> => ipcRenderer.invoke('ai-agent:send', text),
  aiAgentCancel: (): Promise<boolean> => ipcRenderer.invoke('ai-agent:cancel'),
  aiAgentClear: (): Promise<AgentState> => ipcRenderer.invoke('ai-agent:clear'),
  aiAgentGetConfig: (): Promise<AiAgentConfigState> => ipcRenderer.invoke('ai-agent:get-config'),
  aiAgentSetConfig: (patch: AiAgentConfigPatch): Promise<AiAgentConfigState> =>
    ipcRenderer.invoke('ai-agent:set-config', patch),
  onAiAgentEvent: (cb: (event: AgentEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: AgentEvent): void => cb(event)
    ipcRenderer.on('ai-agent:event', handler)
    return () => ipcRenderer.removeListener('ai-agent:event', handler)
  },
  config: () => ipcRenderer.invoke('app:config'),
  configDefaults: () => ipcRenderer.invoke('config:defaults'),
  saveConfig: (config: AppConfig) => ipcRenderer.invoke('app:save-config', config)
}

contextBridge.exposeInMainWorld('api', api)