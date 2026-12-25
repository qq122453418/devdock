<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ServiceCard from './components/ServiceCard.vue'
import ServiceConfigPanel from './components/ServiceConfigPanel.vue'
import MySqlPanel from './components/MySqlPanel.vue'
import MongoPanel from './components/MongoPanel.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import PortConflictDialog from './components/PortConflictDialog.vue'
import SitePanel from './components/SitePanel.vue'
import GlobalTasksDialog from './components/GlobalTasksDialog.vue'
import NodePanel from './components/NodePanel.vue'
import MailpitPanel from './components/MailpitPanel.vue'
import PgPanel from './components/PgPanel.vue'
import PgConfigPanel from './components/PgConfigPanel.vue'
import SettingsPanel from './components/SettingsPanel.vue'
import AiPanel from './components/AiPanel.vue'
import AiAgentDrawer from './components/AiAgentDrawer.vue'
const ApiPanel = defineAsyncComponent(() => import('./components/ApiPanel.vue'))
import type {
  AiConfirmationDecision,
  AiConfirmationRequest,
  AppConfig,
  AppInfo,
  AppState,
  DownloadProgress,
  OpenTarget,
  PreferencesState,
  ServiceKind,
  ThemeMode,
  UpdateInfo
} from '../../shared/types'

const KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql']

const state = ref<AppState | null>(null)
const basePorts = computed<Record<ServiceKind, number>>(
  () =>
    state.value?.ports ?? {
      nginx: 80,
      php: 9000,
      mysql: 3306,
      redis: 6379,
      mongodb: 27017,
      postgresql: 5432
    }
)
const info = ref<AppInfo | null>(null)
const update = ref<UpdateInfo | null>(null)
const aboutOpen = ref(false)
const settingsOpen = ref(false)
const aiOpen = ref(false)
const agentOpen = ref(false)
const apiOpen = ref(false)
const confirmation = ref<AiConfirmationRequest | null>(null)
const mysqlOpen = ref(false)
const nodeOpen = ref(false)
const mailpitOpen = ref(false)
const pgOpen = ref(false)
const pgVersion = ref('')
const pgConfigOpen = ref(false)
const mongoOpen = ref(false)
const siteOpen = ref(false)
const globalTasksOpen = ref(false)
const configOpen = ref(false)
const configKind = ref<ServiceKind>('nginx')
const configVersion = ref('')
const removeTarget = ref<{ kind: ServiceKind; version: string } | null>(null)
const removeData = ref(false)
const removing = ref(false)
const appConfig = ref<AppConfig | null>(null)
const pref = ref<PreferencesState | null>(null)
const busyAll = ref(false)
const busy = ref<Partial<Record<ServiceKind, boolean>>>({})
const downloads = ref<Partial<Record<ServiceKind, DownloadProgress>>>({})
const toast = ref<{ text: string; type: 'ok' | 'err' } | null>(null)
/** 启动失败且原因是端口被占用时，弹窗提供「结束占用进程 / 改端口」 */
const portConflict = ref<{
  kind: ServiceKind
  port: number
  message: string
  retry: () => Promise<void>
} | null>(null)
const catalogErrors = ref<Partial<Record<ServiceKind, string>>>({})
const refreshing = ref<Partial<Record<ServiceKind, boolean>>>({})
const logKind = ref<ServiceKind>('nginx')
const logText = ref('')
const logBody = ref<HTMLElement | null>(null)
const autoRefresh = ref(true)

const ERROR_LINE = /error|fail|fatal|exception|denied|refused|错误|失败|异常|拒绝/i

const logLines = computed(() => (logText.value ? logText.value.split(/\r?\n/) : []))

function isErrorLine(line: string): boolean {
  return ERROR_LINE.test(line)
}

let toastTimer: ReturnType<typeof setTimeout> | undefined
let unsubscribe: (() => void) | undefined
let unsubscribeConfirmation: (() => void) | undefined

const cards = computed(() => {
  const snapshot = state.value
  if (!snapshot) return []
  return KINDS.map((kind) => ({
    kind,
    service: snapshot.services.find((item) => item.kind === kind)!,
    installed: snapshot.installed[kind],
    catalog: snapshot.catalog[kind],
    ports:
      kind === 'php'
        ? snapshot.phpPorts
        : kind === 'mysql'
          ? snapshot.mysqlPorts
          : kind === 'redis'
            ? snapshot.redisPorts
            : kind === 'mongodb'
              ? snapshot.mongoPorts
              : kind === 'postgresql'
                ? snapshot.postgresPorts
                : {},
    defaultVersion: snapshot.active[kind]
  }))
})

function label(kind: ServiceKind): string {
  if (kind === 'php') return 'PHP'
  if (kind === 'mysql') return 'MySQL'
  if (kind === 'redis') return 'Redis'
  if (kind === 'mongodb') return 'MongoDB'
  if (kind === 'postgresql') return 'PostgreSQL'
  return 'Nginx'
}

function humanize(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

function showToast(text: string, type: 'ok' | 'err' = 'ok'): void {
  toast.value = { text, type }
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toast.value = null
  }, 3600)
}

async function refresh(): Promise<void> {
  try {
    const snapshot = await window.api.getState()
    state.value = snapshot
    if (snapshot.notice) showToast(snapshot.notice, 'err')
  } catch {
    // 静默失败，等待下一轮轮询
  }
}

async function loadLog(): Promise<void> {
  try {
    logText.value = await window.api.readLog(logKind.value, appConfig.value?.runtime.logLines ?? 300)
  } catch {
    logText.value = ''
  }
}

async function apply(kind: ServiceKind, task: () => Promise<AppState>, message: string): Promise<void> {
  busy.value[kind] = true
  try {
    state.value = await task()
    showToast(message)
    void loadLog()
  } catch (error) {
    const text = humanize(error)
    const match = text.match(/端口\s*(\d+)/)
    if (match && /占用/.test(text)) {
      portConflict.value = {
        kind,
        port: Number(match[1]),
        message: text,
        retry: () => apply(kind, task, message)
      }
      await refresh()
      return
    }
    showToast(text, 'err')
    await refresh()
  } finally {
    busy.value[kind] = false
  }
}

/** 弹窗里结束进程或改端口后重新执行上一次启动动作 */
async function retryPortConflict(): Promise<void> {
  const action = portConflict.value?.retry
  portConflict.value = null
  if (action) await action()
}

const stopService = (kind: ServiceKind): Promise<void> =>
  apply(kind, () => window.api.stop(kind), `${label(kind)} 已停止`)

const restartService = (kind: ServiceKind): Promise<void> =>
  apply(kind, () => window.api.restart(kind), `${label(kind)} 已重启`)

const activateVersion = (kind: ServiceKind, version: string): Promise<void> =>
  apply(kind, () => window.api.activate(kind, version), `${label(kind)} 已切换到 ${version}`)

/** 只切换默认版本，不碰正在运行的实例；下次启动 / 重启相关服务时生效 */
const setDefaultVersion = (kind: ServiceKind, version: string): Promise<void> =>
  apply(kind, () => window.api.setDefault(kind, version), `${label(kind)} 默认版本已设置为 ${version}，未重启服务`)

const startVersion = (kind: ServiceKind, version: string): Promise<void> =>
  apply(
    kind,
    async () => {
      // Nginx 单实例：点非运行版本的启动 = 切换版本，运行中由 activate 自动重启
      if (kind !== 'nginx') return window.api.startVersion(kind, version)
      let next = await window.api.activate(kind, version)
      if (!next.services.find((item) => item.kind === kind)?.running) {
        next = await window.api.start(kind)
      }
      return next
    },
    `${label(kind)} ${version} 已启动`
  )

const stopVersion = (kind: ServiceKind, version: string): Promise<void> =>
  apply(kind, () => window.api.stopVersion(kind, version), `${label(kind)} ${version} 已停止`)

const setVersionPort = (kind: ServiceKind, version: string, port: number): Promise<void> =>
  apply(
    kind,
    () => window.api.setVersionPort(kind, version, port),
    `${label(kind)} ${version} 端口已改为 ${port}`
  )

async function manageMysql(version: string): Promise<void> {
  try {
    await window.api.mysqlSelect(version)
    mysqlOpen.value = true
  } catch (error) {
    showToast(humanize(error), 'err')
  }
}

async function manageMongo(version: string): Promise<void> {
  try {
    await window.api.mongoSelect(version)
    mongoOpen.value = true
  } catch (error) {
    showToast(humanize(error), 'err')
  }
}

async function managePostgres(version: string): Promise<void> {
  pgVersion.value = version
  pgOpen.value = true
}

async function respondConfirmation(decision: AiConfirmationDecision): Promise<void> {
  const current = confirmation.value
  if (!current) return
  confirmation.value = null
  try {
    await window.api.aiRespondConfirmation(current.id, decision)
    if (decision === 'deny') showToast('已拒绝 AI 的危险操作')
    else if (decision === 'trusted30') showToast(`已允许，并为 token「${current.tokenLabel}」开启 30 分钟信任`)
    else showToast('已允许本次操作')
  } catch (error) {
    showToast(humanize(error), 'err')
  }
}

async function refreshCatalog(kind: ServiceKind): Promise<void> {
  busy.value[kind] = true
  refreshing.value[kind] = true
  catalogErrors.value[kind] = undefined
  try {
    state.value = await window.api.refreshCatalog(kind)
    showToast(`${label(kind)} 在线版本已更新`)
  } catch (error) {
    const message = humanize(error)
    catalogErrors.value[kind] = message
    showToast(message, 'err')
  } finally {
    busy.value[kind] = false
    refreshing.value[kind] = false
  }
}

async function importZip(kind: ServiceKind): Promise<void> {
  busy.value[kind] = true
  try {
    state.value = await window.api.importZip(kind)
    showToast(`${label(kind)} 安装包已导入`)
  } catch (error) {
    showToast(humanize(error), 'err')
  } finally {
    busy.value[kind] = false
  }
}

async function downloadVersion(kind: ServiceKind, version: string): Promise<void> {
  busy.value[kind] = true
  downloads.value[kind] = { kind, version, received: 0, total: 0, percent: 0, done: false }
  try {
    state.value = await window.api.download(kind, version)
    showToast(`${label(kind)} ${version} 安装完成`)
  } catch (error) {
    showToast(humanize(error), 'err')
  } finally {
    busy.value[kind] = false
    downloads.value[kind] = undefined
  }
}

async function downloadManual(kind: ServiceKind, version: string): Promise<void> {
  const value = version.trim()
  // MySQL 9.x 起有 4 段版本号（如 9.7.4.1），其余服务仍是 3 段
  const pattern = kind === 'mysql' ? /^\d+\.\d+\.\d+(?:\.\d+)?$/ : /^\d+\.\d+\.\d+$/
  if (!pattern.test(value)) {
    const example =
      kind === 'mysql'
        ? '版本号格式应为 x.y.z 或 x.y.z.w，例如 9.7.4.1'
        : kind === 'redis'
          ? '版本号格式应为 x.y.z，例如 8.10.3'
          : kind === 'mongodb'
            ? '版本号格式应为 x.y.z，例如 8.2.12'
            : '版本号格式应为 x.y.z，例如 8.0.46'
    showToast(example, 'err')
    return
  }
  await downloadVersion(kind, value)
}

async function cancelDownload(kind: ServiceKind): Promise<void> {
  try {
    await window.api.cancel(kind)
  } catch {
    // 取消失败时等待下载自身结束
  }
}

function applyTheme(theme: ThemeMode): void {
  document.documentElement.dataset.theme = theme
}

async function loadPreferences(): Promise<void> {
  try {
    pref.value = await window.api.preferences()
    applyTheme(pref.value.theme)
  } catch {
    // 读取失败时保持默认深色
  }
}

const autoStartServices = computed<Record<ServiceKind, boolean>>(
  () =>
    pref.value?.autoStartServices ?? {
      nginx: false,
      php: false,
      mysql: false,
      redis: false,
      mongodb: false,
      postgresql: false
    }
)

async function toggleServiceAutoStart(kind: ServiceKind, enabled: boolean): Promise<void> {
  const current = autoStartServices.value
  try {
    pref.value = await window.api.updatePreferences({
      autoStartServices: { ...current, [kind]: enabled }
    })
    showToast(`${label(kind)} ${enabled ? '已加入' : '已取消'}自启动`)
  } catch (error) {
    showToast(humanize(error), 'err')
    void loadPreferences()
  }
}

async function startAllServices(): Promise<void> {
  const anyInstalled = state.value
    ? KINDS.some((kind) => state.value!.installed[kind].length > 0)
    : false
  if (!anyInstalled) {
    showToast('还没有安装任何服务', 'err')
    return
  }
  busyAll.value = true
  try {
    const result = await window.api.startAll()
    state.value = result.state
    if (result.failed.length) showToast(result.failed.join('；'), 'err')
    else showToast('全部服务已启动')
    void loadLog()
  } catch (error) {
    showToast(humanize(error), 'err')
    await refresh()
  } finally {
    busyAll.value = false
  }
}

let statusTimer: ReturnType<typeof setInterval> | undefined
let logTimer: ReturnType<typeof setInterval> | undefined

function startTimers(): void {
  clearInterval(statusTimer)
  clearInterval(logTimer)
  const runtime = appConfig.value?.runtime
  statusTimer = setInterval(() => void refresh(), runtime?.statusPollMs ?? 2500)
  logTimer = setInterval(() => {
    if (autoRefresh.value) void loadLog()
  }, runtime?.logRefreshMs ?? 2000)
}

async function loadConfig(): Promise<void> {
  try {
    appConfig.value = await window.api.config()
  } catch {
    // 读取失败时用默认间隔
  }
  startTimers()
  void loadLog()
}

function applyConfig(next: AppConfig): void {
  appConfig.value = next
  startTimers()
}

/** 参数面板里改基端口后，用返回的完整状态刷新界面 */
function applyState(next: AppState): void {
  state.value = next
}

function openPath(target: OpenTarget): void {
  void window.api.openPath(target)
}

function showLog(kind: ServiceKind): void {
  logKind.value = kind
  void loadLog()
}

function openServiceConfig(kind: ServiceKind, version = ''): void {
  if (kind === 'postgresql') {
    pgVersion.value = version
    pgConfigOpen.value = true
    return
  }
  configKind.value = kind
  configVersion.value = version
  configOpen.value = true
}

function askRemoveVersion(kind: ServiceKind, version: string): void {
  removeTarget.value = { kind, version }
  removeData.value = false
}

function closeRemoveVersion(): void {
  if (removing.value) return
  removeTarget.value = null
}

async function confirmRemoveVersion(): Promise<void> {
  const target = removeTarget.value
  if (!target) return
  removing.value = true
  try {
    state.value = await window.api.removeVersion(target.kind, target.version, {
      deleteData: (target.kind === 'mysql' || target.kind === 'redis') && removeData.value
    })
    showToast(`${label(target.kind)} ${target.version} 已删除`)
    removeTarget.value = null
    void loadLog()
  } catch (error) {
    showToast(humanize(error), 'err')
    await refresh()
  } finally {
    removing.value = false
  }
}

watch(logKind, () => void loadLog())

function logAtBottom(): boolean {
  const el = logBody.value
  if (!el) return true
  return el.scrollHeight - el.scrollTop - el.clientHeight < 48
}

/** 日志更新后，只有原本就在底部时才自动跟随，避免打断向上翻看 */
watch(logText, async () => {
  const stick = logAtBottom()
  await nextTick()
  const el = logBody.value
  if (stick && el) el.scrollTop = el.scrollHeight
})

function openUpdate(): void {
  if (update.value?.url) void window.api.openUrl(update.value.url)
}

onMounted(() => {
  void refresh()
  void loadConfig()
  void loadPreferences()
  void window.api
    .getInfo()
    .then((value) => {
      info.value = value
    })
    .catch(() => undefined)
  void window.api
    .checkUpdate()
    .then((value) => {
      if (value.hasUpdate) update.value = value
    })
    .catch(() => undefined)
  unsubscribe = window.api.onDownload((progress) => {
    downloads.value[progress.kind] = progress
  })
  unsubscribeConfirmation = window.api.onAiConfirmation((request) => {
    confirmation.value = request
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribeConfirmation?.()
  clearTimeout(toastTimer)
  clearInterval(statusTimer)
  clearInterval(logTimer)
})
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <div class="logo">D</div>
        <div class="brand-text">
          <h1>DevDock</h1>
          <span>本地 PHP / MySQL / Nginx / Redis 环境</span>
        </div>
      </div>
      <div class="top-actions">
        <button class="ghost version" @click="aboutOpen = true">v{{ info?.version ?? '—' }}</button>
        <button
          v-if="update"
          class="ghost update-badge"
          :title="`发现新版本 v${update.latest}，点击查看`"
          @click="openUpdate"
        >
          ↑ v{{ update.latest }}
        </button>
        <button :disabled="busyAll" @click="startAllServices">{{ busyAll ? '启动中…' : '启动全部' }}</button>
        <button @click="settingsOpen = true">设置</button>
        <button :class="{ 'agent-on': agentOpen }" @click="agentOpen = !agentOpen">AI 助手</button>
        <button @click="aiOpen = true">AI 接入</button>
        <button @click="apiOpen = true">接口调试</button>
        <button @click="siteOpen = true">站点管理</button>
        <button @click="globalTasksOpen = true">全局任务</button>
        <button @click="mysqlOpen = true">MySQL 管理</button>
        <button @click="nodeOpen = true">Node 管理</button>
        <button @click="mailpitOpen = true">本地邮件</button>
        <button @click="openPath('home')">根目录</button>
      </div>
    </header>

    <div class="workspace">
      <main>
        <div v-if="state" class="path-hint">
        <span>环境目录</span>
        <code>{{ state.homeDir }}</code>
      </div>

      <section class="service-list">
        <ServiceCard
          v-for="card in cards"
          :key="card.kind"
          :service="card.service"
          :installed="card.installed"
          :catalog="card.catalog"
          :ports="card.ports"
          :default-version="card.defaultVersion"
          :busy="Boolean(busy[card.kind])"
          :refreshing="Boolean(refreshing[card.kind])"
          :catalog-error="catalogErrors[card.kind] ?? ''"
          :catalog-fetched-at="state?.catalogFetchedAt[card.kind]"
          :progress="downloads[card.kind]"
          :auto-start="autoStartServices[card.kind]"
          @stop="stopService(card.kind)"
          @restart="restartService(card.kind)"
          @log="showLog(card.kind)"
          @activate="(version) => activateVersion(card.kind, version)"
          @start-version="(version) => startVersion(card.kind, version)"
          @stop-version="(version) => stopVersion(card.kind, version)"
          @manage="
            (version) =>
              card.kind === 'mongodb'
                ? manageMongo(version)
                : card.kind === 'postgresql'
                  ? managePostgres(version)
                  : manageMysql(version)
          "
          @settings="openServiceConfig(card.kind)"
          @settings-version="(version) => openServiceConfig(card.kind, version)"
          @remove-version="(version) => askRemoveVersion(card.kind, version)"
          @set-default="(version) => setDefaultVersion(card.kind, version)"
          @set-version-port="(version, port) => setVersionPort(card.kind, version, port)"
          @download="(version) => downloadVersion(card.kind, version)"
          @cancel="cancelDownload(card.kind)"
          @import="importZip(card.kind)"
          @refresh="refreshCatalog(card.kind)"
          @download-manual="(version) => downloadManual(card.kind, version)"
          @auto-start="(value) => toggleServiceAutoStart(card.kind, value)"
        />
      </section>

      <section class="logbox">
        <div class="log-head">
          <div class="tabs">
            <button
              v-for="kind in KINDS"
              :key="kind"
              :class="{ active: logKind === kind }"
              @click="showLog(kind)"
            >
              {{ label(kind) }}
            </button>
          </div>
          <div class="log-tools">
            <label class="switch">
              <input v-model="autoRefresh" type="checkbox" />
              自动刷新
            </label>
            <button class="ghost tiny" @click="loadLog">刷新</button>
            <button class="ghost tiny" @click="openPath('logs')">日志目录</button>
          </div>
        </div>
        <div ref="logBody" class="log-body">
          <div v-if="!logLines.length" class="log-empty">暂无日志</div>
          <div
            v-for="(line, index) in logLines"
            :key="index"
            class="log-line"
            :class="{ 'is-error': isErrorLine(line) }"
          >
            {{ line }}
          </div>
        </div>
      </section>
      </main>
      <AiAgentDrawer v-if="agentOpen" @close="agentOpen = false" />
    </div>

    <ServiceConfigPanel
      v-if="configOpen"
      :kind="configKind"
      :version="configVersion"
      :ports="basePorts"
      @close="configOpen = false"
      @toast="showToast"
      @config="applyConfig"
      @state="applyState"
    />
    <MySqlPanel v-if="mysqlOpen" @close="mysqlOpen = false" @toast="showToast" />
    <NodePanel v-if="nodeOpen" @close="nodeOpen = false" @toast="showToast" />
    <MailpitPanel v-if="mailpitOpen" @close="mailpitOpen = false" @toast="showToast" />
    <PgPanel v-if="pgOpen" :version="pgVersion" @close="pgOpen = false" @toast="showToast" />
    <PgConfigPanel
      v-if="pgConfigOpen"
      :version="pgVersion"
      :ports="basePorts"
      @close="pgConfigOpen = false"
      @toast="showToast"
      @state="applyState"
    />
    <MongoPanel v-if="mongoOpen" @close="mongoOpen = false" @toast="showToast" />
    <ConfirmDialog />
    <PortConflictDialog
      v-if="portConflict"
      :kind="portConflict.kind"
      :port="portConflict.port"
      :message="portConflict.message"
      @close="portConflict = null"
      @retry="retryPortConflict"
      @toast="showToast"
    />
    <SitePanel v-if="siteOpen" @close="siteOpen = false" @toast="showToast" />
    <GlobalTasksDialog v-if="globalTasksOpen" @close="globalTasksOpen = false" @toast="showToast" />
    <AiPanel v-if="aiOpen" @close="aiOpen = false" @toast="showToast" />
    <ApiPanel v-if="apiOpen" @close="apiOpen = false" @toast="showToast" />
    <SettingsPanel
      v-if="settingsOpen"
      @close="settingsOpen = false"
      @toast="showToast"
      @config="applyConfig"
    />

    <transition name="fade">
      <div v-if="removeTarget" class="modal-mask">
        <div class="confirm">
          <h2>删除 {{ label(removeTarget.kind) }} {{ removeTarget.version }}？</h2>
          <p>
            会先停止该版本，再删除运行时目录与生成的配置；端口映射、默认版本与运行记录会同步清理，不可撤销。
          </p>
          <label v-if="removeTarget.kind === 'mysql'" class="confirm-check">
            <input v-model="removeData" type="checkbox" />
            同时删除数据库数据（data/mysql/{{ removeTarget.version }}，不可恢复）
          </label>
          <label v-else-if="removeTarget.kind === 'redis'" class="confirm-check">
            <input v-model="removeData" type="checkbox" />
            同时删除 Redis 数据（data/redis/{{ removeTarget.version }}，不可恢复）
          </label>
          <label v-else-if="removeTarget.kind === 'mongodb'" class="confirm-check">
            <input v-model="removeData" type="checkbox" />
            同时删除 MongoDB 数据（data/mongodb/{{ removeTarget.version }}，不可恢复）
          </label>
          <p v-else class="confirm-note">站点文件与数据库数据不会删除。</p>
          <div class="confirm-foot">
            <button class="ghost" :disabled="removing" @click="closeRemoveVersion">取消</button>
            <button class="danger" :disabled="removing" @click="confirmRemoveVersion">
              {{ removing ? '删除中…' : '删除' }}
            </button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="confirmation" class="modal-mask confirm-mask">
        <div class="confirm">
          <h2>AI 请求执行危险操作</h2>
          <p>
            来自 token「<strong>{{ confirmation.tokenLabel }}</strong>」：命令
            <code>{{ confirmation.command }}</code>，目标
            <strong>{{ confirmation.target }}</strong>。请确认这是你期望的操作。
          </p>
          <pre class="confirm-args">{{ JSON.stringify(confirmation.args, null, 2) }}</pre>
          <p class="confirm-note">
            允许一次只放行本次；允许 30 分钟只会为 token「{{ confirmation.tokenLabel }}」开启信任，期间该 token 的危险操作不再弹窗。
          </p>
          <div class="confirm-foot">
            <button class="ghost" @click="respondConfirmation('deny')">拒绝</button>
            <button class="ghost" @click="respondConfirmation('trusted30')">允许 30 分钟</button>
            <button class="primary" @click="respondConfirmation('once')">允许一次</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="aboutOpen" class="modal-mask">
        <div class="about">
          <div class="about-head">
            <div class="logo big">D</div>
            <div>
              <h2>DevDock</h2>
              <p>本地 PHP / MySQL / Nginx / Redis 环境管理工具</p>
            </div>
          </div>
          <dl class="about-grid">
            <div><dt>版本</dt><dd>{{ info?.version ?? '—' }}</dd></div>
            <div><dt>Electron</dt><dd>{{ info?.electron ?? '—' }}</dd></div>
            <div><dt>Chromium</dt><dd>{{ info?.chrome ?? '—' }}</dd></div>
            <div><dt>Node.js</dt><dd>{{ info?.node ?? '—' }}</dd></div>
          </dl>

          <div class="about-path">
            <span>环境目录</span>
            <code>{{ state?.homeDir ?? '—' }}</code>
          </div>
          <div class="about-foot">
            <button class="ghost" @click="openPath('home')">打开目录</button>
            <button class="primary" @click="aboutOpen = false">关闭</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="fade">
      <div v-if="toast" class="toast" :class="toast.type">{{ toast.text }}</div>
    </transition>
  </div>
</template>

<style scoped>
.shell {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 22px;
  border-bottom: 1px solid var(--line);
  background: linear-gradient(180deg, var(--topbar-from), var(--topbar-to));
  flex: none;
}

.brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.logo {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  display: grid;
  place-items: center;
  font-weight: 800;
  color: #06281b;
  background: linear-gradient(135deg, #57f0ab, #22a06f);
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.brand-text h1 {
  margin: 0;
  font-size: 15px;
  letter-spacing: 0.6px;
}

.brand-text span {
  font-size: 11px;
  color: var(--muted);
}

.top-actions {
  display: flex;
  gap: 8px;
}

.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
}

main {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 22px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.top-actions button.agent-on {
  border-color: var(--accent-dim);
  color: var(--accent);
  background: var(--panel-2);
}

.path-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--muted);
}

.path-hint code {
  color: var(--code-text);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  user-select: text;
}

.service-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.logbox {
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  display: flex;
  flex-direction: column;
  height: 260px;
  flex: none;
  overflow: hidden;
}

.log-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
}

.tabs {
  display: flex;
  gap: 6px;
}

.tabs button {
  padding: 5px 12px;
  font-size: 12px;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}

.tabs button.active {
  color: var(--text);
  background: var(--panel-2);
  border-color: var(--line);
}

.log-tools {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--muted);
}

.switch {
  display: flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

button.tiny {
  padding: 4px 10px;
  font-size: 12px;
}

.log-body {
  flex: 1;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--code-text);
  user-select: text;
}

.log-line {
  white-space: pre-wrap;
  word-break: break-all;
}

.log-line.is-error {
  color: var(--error-line);
}

.log-empty {
  color: var(--muted);
}

.version {
  font-size: 11.5px;
  color: var(--muted);
  padding: 5px 9px;
  border-color: transparent;
}

.version:hover:not(:disabled) {
  color: var(--text);
}

.update-badge {
  font-size: 11.5px;
  color: var(--accent);
  padding: 5px 9px;
  border-color: rgba(61, 220, 151, 0.45);
  background: rgba(61, 220, 151, 0.08);
}

.update-badge:hover:not(:disabled) {
  color: var(--accent);
  border-color: rgba(61, 220, 151, 0.7);
  background: rgba(61, 220, 151, 0.16);
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 30;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.66);
}

/* 确认框要盖住所有面板与弹窗：面板最高 90（API 面板），toast 1150 仍在最上 */
.confirm-mask {
  z-index: 200;
}

.about {
  width: 400px;
  max-width: calc(100vw - 48px);
  padding: 22px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}

.about-head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.confirm {
  width: 440px;
  max-width: calc(100vw - 48px);
  padding: 20px 22px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}

.confirm h2 {
  margin: 0 0 10px;
  font-size: 16px;
}

.confirm p {
  margin: 0 0 10px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--muted);
}

.confirm .confirm-note {
  margin-bottom: 0;
}

.confirm-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 12px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--error-text);
  cursor: pointer;
}

.confirm-check input {
  margin-top: 1px;
}

.confirm-args {
  max-height: 220px;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
  font-family: Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--code-text);
  white-space: pre-wrap;
  word-break: break-all;
}

.confirm-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.logo.big {
  width: 46px;
  height: 46px;
  border-radius: 13px;
  font-size: 22px;
}

.about-head h2 {
  margin: 0;
  font-size: 17px;
}

.about-head p {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.about-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 14px;
  margin: 18px 0 14px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

.about-grid dt {
  font-size: 11px;
  color: var(--muted);
}

.about-grid dd {
  margin: 2px 0 0;
  font-size: 13px;
  user-select: text;
}

.about-path {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11px;
  color: var(--muted);
}

.about-path code {
  font-size: 11.5px;
  color: #a9b6c8;
  background: var(--panel-2);
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 6px 9px;
  user-select: text;
  word-break: break-all;
}

.about-foot {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 18px;
}

.toast {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 60;
  max-width: 460px;
  padding: 10px 16px;
  border-radius: 10px;
  font-size: 13px;
  background: #14301f;
  border: 1px solid #2b6b46;
  color: #b8ffdc;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
}

.toast.err {
  background: #38191d;
  border-color: #7a3037;
  color: #ffc5c8;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s, transform 0.2s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
</style>