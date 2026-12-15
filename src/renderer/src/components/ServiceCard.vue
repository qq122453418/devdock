<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { CatalogItem, DownloadProgress, ServiceStatus } from '../../../shared/types'

const props = defineProps<{
  service: ServiceStatus
  installed: string[]
  catalog: CatalogItem[]
  busy: boolean
  /** 正在抓取在线版本（与普通操作区分，按钮显示「获取中…」） */
  refreshing: boolean
  /** 上次获取在线版本失败的原因，空串表示没有错误 */
  catalogError: string
  /** 在线目录最近一次抓取时间（epoch ms） */
  catalogFetchedAt?: number
  progress?: DownloadProgress
  autoStart: boolean
  /** 版本 → 端口（PHP / MySQL / Redis / MongoDB 多实例） */
  ports: Record<string, number>
  defaultVersion: string
}>()

const emit = defineEmits<{
  (e: 'stop'): void
  (e: 'restart'): void
  (e: 'log'): void
  (e: 'activate', version: string): void
  (e: 'download', version: string): void
  (e: 'cancel'): void
  (e: 'import'): void
  (e: 'refresh'): void
  (e: 'download-manual', version: string): void
  (e: 'auto-start', value: boolean): void
  (e: 'start-version', version: string): void
  (e: 'stop-version', version: string): void
  (e: 'manage', version: string): void
  (e: 'settings'): void
  (e: 'settings-version', version: string): void
  (e: 'remove-version', version: string): void
  (e: 'set-default', version: string): void
  (e: 'set-version-port', version: string, port: number): void
}>()

const meta: Record<string, { title: string; sub: string }> = {
  nginx: { title: 'Nginx', sub: 'Web 服务器 · 反向代理' },
  php: { title: 'PHP', sub: 'PHP-CGI / FastCGI' },
  mysql: { title: 'MySQL', sub: '关系型数据库' },
  redis: { title: 'Redis', sub: '缓存 / 键值数据库（第三方 Windows 构建）' },
  mongodb: { title: 'MongoDB', sub: '文档数据库' },
  postgresql: { title: 'PostgreSQL', sub: '关系型数据库（EDB 官方 Windows 构建）' }
}

/** 官方下载页：在线目录只列最新几个，其余版本引导用户自行查找 */
const OFFICIAL_PAGES: Record<string, string> = {
  nginx: 'https://nginx.org/en/download.html',
  php: 'https://windows.php.net/downloads/releases/',
  mysql: 'https://dev.mysql.com/downloads/mysql/',
  redis: 'https://github.com/redis-windows/redis-windows/releases',
  mongodb: 'https://www.mongodb.com/try/download/community',
  postgresql: 'https://www.enterprisedb.com/download-postgresql-binaries'
}

const title = computed(() => meta[props.service.kind]?.title ?? props.service.kind)
const subtitle = computed(() => meta[props.service.kind]?.sub ?? '')
const isDownloading = computed(() => Boolean(props.progress && !props.progress.done))
const runningVersions = computed(
  () => new Set((props.service.instances ?? []).map((item) => item.version))
)
/** 当前生效版本：Nginx 取运行中 / 已激活版本，其余取默认版本 */
const currentVersion = computed(() =>
  props.service.kind === 'nginx'
    ? props.service.version || props.defaultVersion
    : props.defaultVersion
)

const manualVersion = ref('')
const installOpen = ref(false)

const manualPlaceholder = computed(() => {
  const kind = props.service.kind
  if (kind === 'mysql') return '输入版本号，如 8.4.13.1'
  if (kind === 'php') return '输入版本号，如 8.4.28'
  if (kind === 'nginx') return '输入版本号，如 1.30.8'
  if (kind === 'redis') return '输入版本号，如 8.12.0'
  if (kind === 'postgresql') return '输入版本号，如 17.6.0'
  return '输入版本号，如 8.2.12'
})

/** 列表行默认只显示服务摘要；已安装版本展开后显示。 */
const expanded = ref(false)
const showDetails = computed(() => expanded.value && props.installed.length > 0)

// 装好第一个版本后保持展开，避免刚安装完详情突然收起；版本删空时收起
watch(
  () => props.installed.length,
  (next, prev) => {
    if (prev === 0 && next > 0) expanded.value = true
    if (next === 0) expanded.value = false
  }
)

const fetchedLabel = computed(() => {
  const timestamp = props.catalogFetchedAt
  if (!timestamp) return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
})

function versionRunning(version: string): boolean {
  if (props.service.kind === 'nginx') {
    return props.service.running && version === props.service.version
  }
  return runningVersions.value.has(version)
}

function portOf(version: string): string {
  return String(props.service.kind === 'nginx' ? props.service.port : (props.ports[version] ?? '—'))
}

/** 编辑中的端口草稿：界面每 2.5 秒轮询换新 AppState，直接绑 props 会把正在输入的内容重置回旧端口 */
const portDrafts = ref<Record<string, string>>({})

function portValue(version: string): string {
  return portDrafts.value[version] ?? String(props.ports[version] ?? '')
}

function onPortInput(version: string, event: Event): void {
  portDrafts.value[version] = (event.target as HTMLInputElement).value
}

function onPort(version: string, event: Event): void {
  const input = event.target as HTMLInputElement
  const raw = input.value.trim()
  const port = Number(raw)
  const current = props.ports[version]
  delete portDrafts.value[version]
  if (!raw || !Number.isInteger(port) || port < 1 || port > 65535) {
    input.value = String(current ?? '')
    return
  }
  if (port === current) {
    input.value = String(current ?? '')
    return
  }
  emit('set-version-port', version, port)
}

function toggleVersion(version: string): void {
  if (!versionRunning(version)) {
    emit('start-version', version)
    return
  }
  if (props.service.kind === 'nginx') emit('stop')
  else emit('stop-version', version)
}

function onCatalog(version: string): void {
  if (props.installed.includes(version)) {
    if (version !== props.service.version) emit('activate', version)
  } else {
    emit('download', version)
  }
}

function openOfficial(): void {
  const url = OFFICIAL_PAGES[props.service.kind]
  if (url) void window.api.openUrl(url)
}

function openWww(): void {
  void window.api.openPath('www')
}

function openDefaultSite(): void {
  void window.api.openUrl('http://localhost')
}

function submitManual(): void {
  const version = manualVersion.value.trim()
  if (version) emit('download-manual', version)
}

function onAutoStart(event: Event): void {
  emit('auto-start', (event.target as HTMLInputElement).checked)
}
</script>

<template>
  <article class="card" :class="{ running: service.running }">
    <div class="card-head">
      <span class="dot" />
      <div class="titles">
        <h2>{{ title }}</h2>
        <span class="sub">{{ subtitle }}</span>
      </div>
      <span class="meta">
        <template v-if="installed.length">{{ currentVersion || '—' }} · {{ portOf(currentVersion) }}</template>
        <template v-else>未安装</template>
      </span>
      <span class="state">{{ service.running ? '运行中' : '已停止' }}</span>
      <label class="head-auto" title="随 DevDock 启动：下次启动时恢复该服务上次运行的版本">
        <input type="checkbox" :checked="autoStart" :disabled="busy" @change="onAutoStart" />
        随 DevDock 启动
      </label>
      <div class="head-actions">
        <button class="ghost tiny" title="安装、下载或导入版本" @click="installOpen = true">
          安装
        </button>
        <button
          v-if="service.kind === 'nginx'"
          class="ghost tiny"
          :disabled="busy"
          title="服务参数"
          @click="emit('settings')"
        >
          参数
        </button>
        <button
          v-if="service.running"
          class="danger tiny"
          :disabled="busy"
          :title="service.kind === 'nginx' ? '停止 Nginx' : '停止该服务全部版本'"
          @click="emit('stop')"
        >
          {{ service.kind === 'nginx' ? '停止' : '停止全部' }}
        </button>
        <button class="tiny" :disabled="busy || !service.running" @click="emit('restart')">重启</button>
        <button class="ghost tiny" @click="emit('log')">日志</button>
        <button
          v-if="installed.length"
          class="ghost tiny expand-btn"
          :aria-expanded="showDetails"
          :disabled="isDownloading"
          :title="
            isDownloading
              ? '下载中，完成后可收起'
              : showDetails
                ? '收起已安装版本与更多版本'
                : '展开已安装版本与更多版本'
          "
          @click="expanded = !expanded"
        >
          {{ showDetails ? '收起' : `展开（${installed.length}）` }}
          <svg
            class="expand-btn__icon"
            :class="{ 'expand-btn__icon--open': showDetails }"
            viewBox="0 0 12 12"
            width="10"
            height="10"
            aria-hidden="true"
          >
            <path
              d="M2.5 4.5L6 8l3.5-3.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      </div>
    </div>

    <div v-show="showDetails" class="details">
    <div class="version-list">
      <div class="version-row head">
        <span>版本</span>
        <span>端口</span>
        <span>状态</span>
        <span />
      </div>
      <div
        v-for="version in installed"
        :key="version"
        class="version-row"
        :class="{ running: versionRunning(version) }"
      >
        <span class="ver">
          {{ version }}
          <em
            v-if="version === currentVersion"
            class="badge"
          >
            {{ service.kind === 'nginx' ? '当前' : '默认' }}
          </em>
        </span>
        <span class="num">
          <input
            v-if="service.kind !== 'nginx'"
            class="port-input"
            type="number"
            min="1"
            max="65535"
            :value="portValue(version)"
            :disabled="busy"
            title="修改该版本端口（回车或失焦生效，运行中的实例会重启）"
            @input="onPortInput(version, $event)"
            @change="onPort(version, $event)"
          />
          <template v-else>{{ portOf(version) }}</template>
        </span>
        <span class="state-cell">
          <span class="mini-state" :class="{ on: versionRunning(version) }">
            {{ versionRunning(version) ? '已启动' : '未启动' }}
          </span>
          <button
            class="ghost tiny state-btn"
            :class="{ running: versionRunning(version) }"
            :disabled="busy"
            :title="versionRunning(version) ? `停止 ${version}` : `启动 ${version}`"
            :aria-label="versionRunning(version) ? `停止 ${version}` : `启动 ${version}`"
            @click="toggleVersion(version)"
          >
            <svg v-if="versionRunning(version)" viewBox="0 0 12 12" width="13" height="13" aria-hidden="true">
              <rect x="2.5" y="2.5" width="7" height="7" rx="1.2" fill="currentColor" />
            </svg>
            <svg v-else viewBox="0 0 12 12" width="13" height="13" aria-hidden="true">
              <path d="M3.5 2.2l6 3.8-6 3.8z" fill="currentColor" />
            </svg>
          </button>
        </span>
        <span class="row-actions">
          <button
            v-if="service.kind === 'php' && version !== defaultVersion"
            class="ghost tiny"
            :disabled="busy"
            @click="emit('set-default', version)"
          >
            设置默认
          </button>
          <button
            v-if="(service.kind === 'mysql' || service.kind === 'redis' || service.kind === 'mongodb') && version !== defaultVersion"
            class="ghost tiny icon-btn"
            :disabled="busy"
            :title="`设为默认版本 ${version}`"
            :aria-label="`设为默认版本 ${version}`"
            @click="emit('set-default', version)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M12 3.2l2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.9-5.4 2.9 1-6-4.4-4.3 6.1-.9z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linejoin="round"
              />
            </svg>
          </button>
          <button
            v-if="service.kind === 'mysql' || service.kind === 'mongodb' || service.kind === 'postgresql'"
            class="ghost tiny"
            :disabled="busy"
            @click="emit('manage', version)"
          >
            管理
          </button>
          <button
            v-if="
              service.kind === 'php' ||
              service.kind === 'mysql' ||
              service.kind === 'redis' ||
              service.kind === 'postgresql'
            "
            class="ghost tiny icon-btn"
            :disabled="busy"
            title="配置该版本"
            aria-label="配置该版本"
            @click="emit('settings-version', version)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39 1a7.31 7.31 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.42H9.11a.5.5 0 0 0-.5.42l-.36 2.54a7.31 7.31 0 0 0-1.62.94l-2.39-1a.5.5 0 0 0-.61.22L1.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .61.22l2.39-1a7.31 7.31 0 0 0 1.62.94l.36 2.54a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.54a7.31 7.31 0 0 0 1.62-.94l2.39 1a.5.5 0 0 0 .61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 15.5 12 3.5 3.5 0 0 1 12 15.5Z"
                fill="currentColor"
              />
            </svg>
          </button>
          <button
            class="ghost tiny icon-btn danger-icon"
            :disabled="busy"
            :title="`删除 ${version}`"
            :aria-label="`删除 ${version}`"
            @click="emit('remove-version', version)"
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
              <path
                d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-3 6h12l-1 12H7L6 9Zm4 2v8h2v-8h-2Zm4 0v8h2v-8h-2Z"
                fill="currentColor"
              />
            </svg>
          </button>
        </span>
      </div>
    </div>
    <span v-if="service.kind === 'nginx' && service.pid" class="pid">PID {{ service.pid }}</span>

    <div v-if="service.kind === 'nginx'" class="default-site">
      <span>默认站（www）</span>
      <div class="default-site-actions">
        <button class="ghost tiny" title="在浏览器打开 http://localhost" @click="openDefaultSite">
          打开网站
        </button>
        <button class="ghost tiny" title="打开 www 目录" @click="openWww">目录</button>
      </div>
    </div>
    </div>

    <Teleport to="body">
      <div v-if="installOpen" class="install-mask">
        <section class="install-panel">
          <header class="install-head">
            <div>
              <h3>安装 {{ title }}</h3>
              <p class="install-sub">选择在线版本、输入版本号，或导入本地 zip</p>
            </div>
            <button class="ghost tiny" @click="installOpen = false">关闭</button>
          </header>
          <div class="catalog install-body">
            <div class="catalog-head">
              <span>更多版本</span>
              <div class="catalog-tools">
                <button
                  class="ghost tiny"
                  :disabled="busy || isDownloading || refreshing"
                  @click="emit('refresh')"
                >
                  {{ refreshing ? '获取中…' : '获取在线版本' }}
                </button>
                <button class="ghost tiny" :disabled="busy || isDownloading" @click="emit('import')">
                  导入本地 zip
                </button>
              </div>
            </div>
            <div v-if="catalog.length" class="chips">
              <button
                v-for="item in catalog"
                :key="item.version"
                class="chip"
                :disabled="busy || isDownloading"
                @click="onCatalog(item.version)"
              >
                <template v-if="installed.includes(item.version)">✓ {{ item.version }}</template>
                <template v-else>{{ item.version }}<em v-if="item.sizeMB">{{ item.sizeMB }}MB</em></template>
              </button>
            </div>
            <p v-else class="catalog-empty">尚未获取在线版本（获取一次后会保存，重启不用重新获取）</p>
            <p v-if="fetchedLabel" class="catalog-time">上次获取 {{ fetchedLabel }}</p>
            <p v-if="catalogError" class="catalog-error">
              {{ catalogError }}
              <span>可稍后重试，或直接输入版本号下载、用「导入本地 zip」离线安装。</span>
            </p>
            <div class="manual">
              <input
                v-model="manualVersion"
                placeholder="输入版本号"
                :disabled="busy || isDownloading"
                @keyup.enter="submitManual"
              />
              <button
                class="ghost tiny"
                :disabled="busy || isDownloading || !manualVersion.trim()"
                @click="submitManual"
              >
                下载
              </button>
            </div>
            <button class="official" @click="openOfficial">想装其他版本？去官方下载页找 →</button>
            <div v-if="progress" class="progress">
              <div class="bar"><span :style="{ width: progress.percent + '%' }" /></div>
              <span class="progress-text">
                {{ progress.error ? progress.error : progress.done ? '解压安装中…' : progress.percent + '%' }}
              </span>
              <button v-if="isDownloading" class="ghost tiny" @click="emit('cancel')">取消</button>
            </div>
          </div>
        </section>
      </div>
    </Teleport>
  </article>
</template>

<style scoped>
.card {
  background: var(--panel);
  border: 1px solid var(--line);
  border-left: 3px solid transparent;
  border-radius: 12px;
  overflow: hidden;
  transition: border-color 0.2s;
}

.card.running {
  border-color: rgba(61, 220, 151, 0.35);
  border-left-color: var(--accent);
  box-shadow: 0 0 0 1px rgba(61, 220, 151, 0.08) inset;
}

.card-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 10px;
  padding: 12px 14px;
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: var(--subtle);
  flex: none;
}

.running .dot {
  background: var(--accent);
  box-shadow: 0 0 10px rgba(61, 220, 151, 0.7);
}

.titles {
  flex: 1;
  min-width: 150px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 650;
  letter-spacing: 0.2px;
}

.sub {
  font-size: 11.5px;
  color: var(--muted);
}

.meta {
  flex: none;
  min-width: 104px;
  font-size: 11.5px;
  color: var(--code-text);
  font-variant-numeric: tabular-nums;
  text-align: right;
}

.state {
  flex: none;
  min-width: 56px;
  font-size: 11.5px;
  color: var(--muted);
  border: 1px solid var(--line);
  border-radius: 999px;
  padding: 2px 8px;
  text-align: center;
}

.running .state {
  color: var(--accent);
  border-color: rgba(61, 220, 151, 0.4);
}

.head-auto {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  cursor: pointer;
}

.head-auto input {
  margin: 0;
}

.head-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  min-width: 238px;
  gap: 6px;
}

.head-actions .tiny {
  padding: 3px 9px;
  font-size: 11.5px;
}

.expand-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.expand-btn__icon {
  transition: transform 0.15s;
}

.expand-btn__icon--open {
  transform: rotate(180deg);
}

.details {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin: 0 14px 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--line);
}

.field {
  display: flex;
  align-items: center;
  gap: 10px;
}

.field label {
  width: 34px;
  color: var(--muted);
  font-size: 12px;
  flex: none;
}

.field input {
  width: 96px;
}

.field select {
  flex: 1;
  min-width: 0;
}

.pid {
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.version-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 6px 8px;
  background: var(--panel-2);
}

.version-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 76px 64px 116px;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--code-text);
  padding: 3px 0;
}

.version-row.running .ver {
  color: var(--accent);
}

.version-row.head {
  color: var(--muted);
  font-size: 11px;
  border-bottom: 1px solid var(--line);
  padding-bottom: 5px;
}

.version-row .ver {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  font-variant-numeric: tabular-nums;
}

.badge {
  flex: none;
  font-style: normal;
  font-size: 10px;
  color: var(--accent);
  border: 1px solid rgba(61, 220, 151, 0.4);
  border-radius: 999px;
  padding: 0 5px;
}

.num {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.port-input {
  width: 68px;
  padding: 1px 4px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--code-text);
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 6px;
}

.port-input:focus {
  outline: none;
  border-color: var(--accent);
}

.state-cell {
  display: flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.mini-state {
  font-size: 10.5px;
  color: var(--muted);
}

.mini-state.on {
  color: var(--accent);
}

.version-list .state-btn {
  flex: none;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  color: var(--accent);
  background: transparent;
  border-color: transparent;
}

.version-list .state-btn:hover:not(:disabled) {
  background: rgba(61, 220, 151, 0.12);
  border-color: transparent;
}

.version-list .state-btn.running {
  color: var(--danger);
}

.version-list .state-btn.running:hover:not(:disabled) {
  background: rgba(255, 95, 104, 0.12);
}

.row-actions {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  justify-content: flex-end;
}

.row-actions > button {
  white-space: nowrap;
  flex: none;
}

.version-list .tiny {
  padding: 2px 6px;
  font-size: 10.5px;
}

.version-list .icon-btn {
  width: 22px;
  height: 22px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  background: transparent;
  border-color: transparent;
  border-radius: 6px;
}

.version-list .icon-btn:hover:not(:disabled) {
  background: var(--panel-2);
  border-color: transparent;
}

.version-list .icon-btn.danger-icon:hover:not(:disabled) {
  color: var(--error-text);
}

.catalog-empty {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.default-site {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  color: var(--muted);
}

.default-site-actions {
  display: flex;
  gap: 6px;
}

.catalog {
  border-top: 1px dashed var(--line);
  padding-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.catalog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}

.catalog-time {
  margin: -4px 0 0;
  font-size: 10.5px;
  color: var(--muted);
  opacity: 0.85;
}

.catalog-tools {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.official {
  align-self: flex-start;
  margin-top: -4px;
  padding: 0;
  font-size: 11.5px;
  color: var(--muted);
  background: transparent;
  border-color: transparent;
}

.catalog-error {
  margin: 0;
  padding: 7px 10px;
  border: 1px solid var(--error-border);
  border-radius: 8px;
  background: var(--error-bg);
  color: var(--error-text);
  font-size: 11.5px;
  line-height: 1.5;
  word-break: break-word;
}

.catalog-error span {
  display: block;
  margin-top: 2px;
  color: var(--muted);
}

.manual {
  display: flex;
  align-items: center;
  gap: 6px;
}

.manual input {
  flex: 1;
  min-width: 0;
  padding: 5px 9px;
  font-size: 12px;
}

.official:hover:not(:disabled) {
  color: var(--accent);
  background: transparent;
  border-color: transparent;
}

button.tiny {
  padding: 4px 10px;
  font-size: 12px;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.chip {
  padding: 5px 10px;
  font-size: 12px;
  border-radius: 999px;
  display: inline-flex;
  gap: 6px;
  align-items: center;
}

.chip em {
  font-style: normal;
  color: var(--muted);
  font-size: 11px;
}

.progress {
  display: flex;
  align-items: center;
  gap: 10px;
}

.bar {
  flex: 1;
  height: 6px;
  border-radius: 99px;
  background: var(--code-bg);
  overflow: hidden;
}

.bar span {
  display: block;
  height: 100%;
  background: var(--accent-dim);
  transition: width 0.2s;
}

.progress-text {
  font-size: 11px;
  color: var(--muted);
  max-width: 46%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.install-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.72);
}

.install-panel {
  width: min(560px, 92vw);
  max-height: 82vh;
  overflow: auto;
  padding: 16px 18px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}

.install-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}

.install-head h3 {
  margin: 0 0 3px;
  font-size: 15px;
}

.install-sub {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.install-body {
  border-top: 0;
  padding-top: 0;
}
</style>