<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type {
  AppConfig,
  AppState,
  MysqlConfig,
  MysqlConfigState,
  NginxModulesState,
  PhpConfig,
  PhpConfigState,
  PhpExtensionsState,
  RedisConfig,
  RedisConfigState,
  ServiceKind
} from '../../../shared/types'
import RangeHint from './RangeHint.vue'

const props = defineProps<{
  kind: ServiceKind
  /** PHP 按版本进入时带上版本号；其他服务忽略 */
  version?: string
  /** 各服务的基端口（settings.ports），用于参数面板里修改 */
  ports: Record<ServiceKind, number>
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
  (e: 'config', config: AppConfig): void
  (e: 'state', state: AppState): void
}>()

const error = ref('')
const busy = ref(false)
const config = ref<AppConfig | null>(null)
const defaults = ref<AppConfig | null>(null)
const restartPhp = ref(true)
const restartMysql = ref(true)
const restartRedis = ref(true)
const restartNginx = ref(true)

const versions = ref<string[]>([])
const version = ref('')
const phpState = ref<PhpConfigState | null>(null)
const phpForm = ref<PhpConfig | null>(null)
const phpExts = ref<string[]>([])
const phpBusy = ref(false)
const completing = ref(false)
const phpExtState = ref<PhpExtensionsState | null>(null)
const phpExtBusy = ref('')

const mysqlVersions = ref<string[]>([])
const mysqlVersion = ref('')
const mysqlState = ref<MysqlConfigState | null>(null)
const mysqlForm = ref<MysqlConfig | null>(null)
const mysqlBusy = ref(false)
const mysqlCompleting = ref(false)

const redisVersions = ref<string[]>([])
const redisVersion = ref('')
const redisState = ref<RedisConfigState | null>(null)
const redisForm = ref<RedisConfig | null>(null)
const redisBusy = ref(false)

const nginxInfo = ref<NginxModulesState | null>(null)

const basePort = ref(props.ports[props.kind] ?? 0)
const basePortBusy = ref(false)

watch(
  () => props.ports[props.kind],
  (next) => {
    if (!basePortBusy.value) basePort.value = next
  }
)

/** 基端口只决定自动分配的起点；改完由主进程重排映射并按需重启 */
async function applyBasePort(): Promise<void> {
  const port = Number(basePort.value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    basePort.value = props.ports[props.kind]
    emit('toast', '端口需为 1-65535 之间的整数', 'err')
    return
  }
  if (port === props.ports[props.kind]) return
  error.value = ''
  basePortBusy.value = true
  try {
    const next = await window.api.setPort(props.kind, port)
    emit('state', next)
    emit('toast', `基端口已改为 ${port}，版本端口已从新起点重新分配`, 'ok')
  } catch (err) {
    basePort.value = props.ports[props.kind]
    error.value = humanize(err)
  } finally {
    basePortBusy.value = false
  }
}

const title = computed(() =>
  props.kind === 'php'
    ? 'PHP 配置'
    : props.kind === 'nginx'
      ? 'Nginx 参数'
      : props.kind === 'redis'
        ? 'Redis 配置'
        : 'MySQL 配置'
)
const subtitle = computed(() =>
  props.kind === 'php'
    ? '每个版本一份 php-<version>.ini'
    : props.kind === 'nginx'
      ? 'worker 进程、请求体大小与全局附加配置'
      : props.kind === 'redis'
        ? '每个版本一份 redis-<version>.conf，保存后重启该版本生效'
        : '每个版本一份 my-<version>.ini，保存后重启该版本生效'
)
const saveLabel = computed(() =>
  props.kind === 'php' || props.kind === 'mysql' || props.kind === 'redis'
    ? '保存该版本配置'
    : props.kind === 'nginx'
      ? '保存并重建配置'
      : '保存参数'
)
const phpExtChoices = computed(() => {
  const available = phpState.value?.availableExtensions ?? []
  const selected = phpForm.value?.extensions ?? []
  return Array.from(new Set([...available, ...selected])).sort()
})
const saveDisabled = computed(() => {
  if (props.kind === 'php') return !phpForm.value || phpBusy.value
  if (props.kind === 'mysql') return !mysqlForm.value || mysqlBusy.value
  if (props.kind === 'redis') return !redisForm.value || redisBusy.value
  return !config.value || busy.value
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

/** 保存只填表单，不写盘 */
function restorePhpDefaults(): void {
  if (!defaults.value || !phpForm.value) return
  phpForm.value = { ...defaults.value.service.php, extensions: [...phpForm.value.extensions] }
  emit('toast', '已填入 PHP 默认参数，保存后生效', 'ok')
}

function restoreMysqlDefaults(): void {
  if (!defaults.value || !mysqlForm.value) return
  mysqlForm.value = { ...defaults.value.service.mysql }
  emit('toast', '已填入 MySQL 默认参数，保存后生效', 'ok')
}

function restoreRedisDefaults(): void {
  if (!defaults.value || !redisForm.value) return
  redisForm.value = { ...defaults.value.service.redis }
  emit('toast', '已填入 Redis 默认参数，保存后生效', 'ok')
}

function restoreNginxDefaults(): void {
  if (!defaults.value || !config.value) return
  config.value = {
    ...config.value,
    service: {
      ...config.value.service,
      nginxPort: defaults.value.service.nginxPort,
      sslPort: defaults.value.service.sslPort,
      nginx: { ...defaults.value.service.nginx }
    }
  }
  emit('toast', '已填入 Nginx 默认参数，保存后重建配置', 'ok')
}

/** 保存成功后按需重启该版本；未运行时不启动 */
async function restartNote(
  enabled: boolean,
  kind: ServiceKind,
  target: string
): Promise<{ note: string; type: 'ok' | 'err' }> {
  if (!enabled) return { note: '，重启该版本后生效', type: 'ok' }
  try {
    const result = await window.api.restartVersion(kind, target)
    return {
      note: result.restarted ? '并已重启' : '（该版本未在运行，未重启）',
      type: 'ok'
    }
  } catch (err) {
    return { note: `，重启失败：${humanize(err)}`, type: 'err' }
  }
}

function openCustomDir(): void {
  void window.api.openPath('nginx-custom')
}

async function loadPhp(next: string): Promise<void> {
  if (!next) {
    phpState.value = null
    phpForm.value = null
    phpExts.value = []
    return
  }
  try {
    const state = await window.api.phpConfig(next)
    phpState.value = state
    phpForm.value = { ...state.config, extensions: [...state.config.extensions] }
    phpExts.value = [...state.config.extensions]
    phpExtState.value = state.installed ? await window.api.phpExtensions(next) : null
  } catch (err) {
    error.value = humanize(err)
  }
}

async function installPhpExtension(name: string): Promise<void> {
  error.value = ''
  phpExtBusy.value = name
  try {
    phpExtState.value = await window.api.phpInstallExtension(version.value, name)
    const state = await window.api.phpConfig(version.value)
    phpState.value = state
    phpForm.value = { ...state.config, extensions: [...state.config.extensions] }
    phpExts.value = [...state.config.extensions]
    emit('toast', `${name} 已安装并启用，重启该 PHP 版本后生效`, 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  } finally {
    phpExtBusy.value = ''
  }
}

async function removePhpExtension(name: string): Promise<void> {
  error.value = ''
  phpExtBusy.value = name
  try {
    phpExtState.value = await window.api.phpRemoveExtension(version.value, name)
    const state = await window.api.phpConfig(version.value)
    phpState.value = state
    phpForm.value = { ...state.config, extensions: [...state.config.extensions] }
    phpExts.value = [...state.config.extensions]
    emit('toast', `${name} 已移除，重启该 PHP 版本后生效`, 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  } finally {
    phpExtBusy.value = ''
  }
}

async function loadMysql(next: string): Promise<void> {
  if (!next) {
    mysqlState.value = null
    mysqlForm.value = null
    return
  }
  try {
    const state = await window.api.mysqlConfig(next)
    mysqlState.value = state
    mysqlForm.value = { ...state.config }
  } catch (err) {
    error.value = humanize(err)
  }
}

async function loadRedis(next: string): Promise<void> {
  if (!next) {
    redisState.value = null
    redisForm.value = null
    return
  }
  try {
    const state = await window.api.redisConfig(next)
    redisState.value = state
    redisForm.value = { ...state.config }
  } catch (err) {
    error.value = humanize(err)
  }
}

async function loadNginxModules(): Promise<void> {
  try {
    nginxInfo.value = await window.api.nginxModules()
  } catch (err) {
    error.value = humanize(err)
  }
}

async function load(): Promise<void> {
  error.value = ''
  try {
    defaults.value = await window.api.configDefaults()
    if (props.kind === 'php') {
      const snapshot = await window.api.getState()
      versions.value = snapshot.installed.php
      const preferred = props.version && versions.value.includes(props.version)
        ? props.version
        : snapshot.active.php || versions.value[0] || ''
      version.value = versions.value.includes(preferred) ? preferred : (versions.value[0] ?? '')
      await loadPhp(version.value)
    } else if (props.kind === 'mysql') {
      const snapshot = await window.api.getState()
      mysqlVersions.value = snapshot.installed.mysql
      const preferred = props.version && mysqlVersions.value.includes(props.version)
        ? props.version
        : snapshot.active.mysql || mysqlVersions.value[0] || ''
      mysqlVersion.value = mysqlVersions.value.includes(preferred)
        ? preferred
        : (mysqlVersions.value[0] ?? '')
      await loadMysql(mysqlVersion.value)
    } else if (props.kind === 'redis') {
      const snapshot = await window.api.getState()
      redisVersions.value = snapshot.installed.redis
      const preferred = props.version && redisVersions.value.includes(props.version)
        ? props.version
        : snapshot.active.redis || redisVersions.value[0] || ''
      redisVersion.value = redisVersions.value.includes(preferred)
        ? preferred
        : (redisVersions.value[0] ?? '')
      await loadRedis(redisVersion.value)
    } else {
      config.value = await window.api.config()
      void loadNginxModules()
    }
  } catch (err) {
    error.value = humanize(err)
  }
}

async function onVersionChange(): Promise<void> {
  await loadPhp(version.value)
}

async function onMysqlVersionChange(): Promise<void> {
  await loadMysql(mysqlVersion.value)
}

async function onRedisVersionChange(): Promise<void> {
  await loadRedis(redisVersion.value)
}

function togglePhpExt(name: string, event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  const next = new Set(phpExts.value)
  if (checked) next.add(name)
  else next.delete(name)
  phpExts.value = Array.from(next)
}

async function savePhp(): Promise<void> {
  if (!phpForm.value || !version.value) return
  error.value = ''
  phpBusy.value = true
  try {
    const state = await window.api.phpSaveConfig(version.value, {
      ...phpForm.value,
      extensions: [...phpExts.value]
    })
    phpState.value = state
    phpForm.value = { ...state.config, extensions: [...state.config.extensions] }
    phpExts.value = [...state.config.extensions]
    const note = await restartNote(restartPhp.value, 'php', version.value)
    emit('toast', `PHP ${version.value} 配置已保存${note.note}`, note.type)
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    phpBusy.value = false
  }
}

async function saveMysql(): Promise<void> {
  if (!mysqlForm.value || !mysqlVersion.value) return
  error.value = ''
  mysqlBusy.value = true
  try {
    const state = await window.api.mysqlSaveConfig(mysqlVersion.value, { ...mysqlForm.value })
    mysqlState.value = state
    mysqlForm.value = { ...state.config }
    const note = await restartNote(restartMysql.value, 'mysql', mysqlVersion.value)
    emit('toast', `MySQL ${mysqlVersion.value} 配置已保存${note.note}`, note.type)
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    mysqlBusy.value = false
  }
}

async function saveRedis(): Promise<void> {
  if (!redisForm.value || !redisVersion.value) return
  error.value = ''
  redisBusy.value = true
  try {
    const state = await window.api.redisSaveConfig(redisVersion.value, { ...redisForm.value })
    redisState.value = state
    redisForm.value = { ...state.config }
    const note = await restartNote(restartRedis.value, 'redis', redisVersion.value)
    emit('toast', `Redis ${redisVersion.value} 配置已保存${note.note}`, note.type)
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    redisBusy.value = false
  }
}

async function save(): Promise<void> {
  if (props.kind === 'php') {
    await savePhp()
    return
  }
  if (props.kind === 'mysql') {
    await saveMysql()
    return
  }
  if (props.kind === 'redis') {
    await saveRedis()
    return
  }
  if (!config.value) return
  error.value = ''
  busy.value = true
  try {
    const saved = await window.api.saveConfig(JSON.parse(JSON.stringify(config.value)))
    config.value = saved
    emit('config', saved)
    const isNginx = props.kind === 'nginx'
    if (isNginx && restartNginx.value) {
      try {
        await window.api.restart('nginx')
        emit('toast', 'Nginx 参数已保存并已重启', 'ok')
      } catch (err) {
        emit('toast', `Nginx 参数已保存，重启失败：${humanize(err)}`, 'err')
      }
    } else {
      emit('toast', isNginx ? 'Nginx 参数已保存，配置已重新生成' : '参数已保存', 'ok')
    }
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

async function openPhpIni(): Promise<void> {
  if (!version.value) return
  error.value = ''
  try {
    await window.api.phpOpenIni(version.value)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function completePhpIni(): Promise<void> {
  if (!version.value) return
  error.value = ''
  completing.value = true
  try {
    const result = await window.api.phpCompleteIni(version.value)
    if (result.added === 0) {
      emit('toast', `php-${version.value}.ini 已包含模板里的全部配置项`, 'ok')
    } else {
      const backup = result.backup ? `，原文件备份为 ${result.backup.split(/[\\/]/).pop()}` : ''
      emit('toast', `已补全 ${result.added} 项默认配置${backup}`, 'ok')
    }
    await loadPhp(version.value)
  } catch (err) {
    error.value = humanize(err)
  } finally {
    completing.value = false
  }
}

async function openMysqlIni(): Promise<void> {
  if (!mysqlVersion.value) return
  error.value = ''
  try {
    await window.api.mysqlOpenIni(mysqlVersion.value)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function openRedisConf(): Promise<void> {
  if (!redisVersion.value) return
  error.value = ''
  try {
    await window.api.redisOpenConf(redisVersion.value)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function openRedisData(): Promise<void> {
  if (!redisVersion.value) return
  error.value = ''
  try {
    await window.api.redisOpenData(redisVersion.value)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function completeMysqlIni(): Promise<void> {
  if (!mysqlVersion.value) return
  error.value = ''
  mysqlCompleting.value = true
  try {
    const result = await window.api.mysqlCompleteIni(mysqlVersion.value)
    if (result.added === 0) {
      emit('toast', `my-${mysqlVersion.value}.ini 已包含模板里的全部配置项`, 'ok')
    } else {
      const backup = result.backup ? `，原文件备份为 ${result.backup.split(/[\\/]/).pop()}` : ''
      emit('toast', `已补全 ${result.added} 项默认配置${backup}`, 'ok')
    }
    await loadMysql(mysqlVersion.value)
  } catch (err) {
    error.value = humanize(err)
  } finally {
    mysqlCompleting.value = false
  }
}

onMounted(() => void load())
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="panel-head">
        <div>
          <h2>{{ title }}</h2>
          <p>{{ subtitle }}</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <div v-if="error" class="error">{{ error }}</div>

      <div class="body">
        <section v-if="kind !== 'nginx'" class="group">
          <h3>服务端口</h3>
          <div class="grid">
            <label class="field">
              <span>基端口（自动分配起点）</span>
              <input v-model.number="basePort" type="number" min="1" max="65535" />
            </label>
            <div class="field">
              <button
                class="ghost"
                :disabled="basePortBusy || basePort === ports[kind]"
                @click="applyBasePort"
              >
                {{ basePortBusy ? '应用中…' : '应用基端口' }}
              </button>
            </div>
          </div>
          <p class="hint">
            基端口只决定自动分配的起点：新装版本从它往上找空闲端口，已有版本尽量保留。点「应用基端口」会清空该服务的端口映射并按新起点重排，
            运行中的实例按需重启（PHP 还会重建 nginx.conf 并重启 Nginx）。只想调某个版本时，直接在版本列表里改那一行的端口。
          </p>
        </section>

        <template v-if="kind === 'php'">
          <p v-if="!versions.length" class="hint">还没有安装 PHP 版本，安装后即可逐版本配置。</p>
          <template v-else>
            <div class="grid">
              <label class="field">
                <span>PHP 版本</span>
                <select v-model="version" @change="onVersionChange">
                  <option v-for="item in versions" :key="item" :value="item">{{ item }}</option>
                </select>
              </label>
              <label class="field">
                <span>配置来源</span>
                <span class="source">
                  {{ phpState?.fromFile ? 'php.ini 文件' : phpState?.effectiveFrom === 'version' ? '该版本单独配置' : '默认模板（保存后独立）' }}
                </span>
              </label>
            </div>

            <template v-if="phpForm">
              <div class="grid">
                <label class="field">
                  <span>时区</span>
                  <input v-model="phpForm.timezone" placeholder="Asia/Shanghai" />
                </label>
                <label class="field">
                  <span>memory_limit</span>
                  <input v-model="phpForm.memoryLimit" placeholder="512M" />
                </label>
                <label class="field">
                  <span>upload_max_filesize</span>
                  <input v-model="phpForm.uploadMaxFilesize" placeholder="128M" />
                </label>
                <label class="field">
                  <span>post_max_size</span>
                  <input v-model="phpForm.postMaxSize" placeholder="128M" />
                </label>
                <label class="field">
                  <span>max_execution_time（秒）</span>
                  <input v-model.number="phpForm.maxExecutionTime" type="number" min="0" max="86400" />
                  <RangeHint :value="phpForm.maxExecutionTime" :min="0" :max="86400" unit="秒" />
                </label>
                <label class="field">
                  <span>max_input_time（秒，-1 不限）</span>
                  <input v-model.number="phpForm.maxInputTime" type="number" min="-1" max="86400" />
                  <RangeHint :value="phpForm.maxInputTime" :min="-1" :max="86400" unit="秒" />
                </label>
              </div>
              <label class="row">
                <span>启用 opcache</span>
                <input v-model="phpForm.opcache" type="checkbox" />
              </label>
              <div class="field">
                <span>扩展（勾选 ext/ 下实际存在的 dll）</span>
                <div class="ext-grid">
                  <label v-for="name in phpExtChoices" :key="name" class="ext-item">
                    <input type="checkbox" :checked="phpExts.includes(name)" @change="togglePhpExt(name, $event)" />
                    {{ name }}
                  </label>
                </div>
              </div>
              <div v-if="phpExtState" class="field">
                <span>一键安装（PECL / PHP {{ phpExtState.phpMinor }} · {{ phpExtState.build }} nts x64）</span>
                <div class="pecl-list">
                  <div v-for="item in phpExtState.entries" :key="item.name" class="pecl-row">
                    <div class="pecl-info">
                      <strong>{{ item.title }}</strong>
                      <span>{{ item.note }}</span>
                    </div>
                    <span class="pecl-state">
                      {{ item.enabled ? '已启用' : item.installed ? '已下载未启用' : '未安装' }}
                    </span>
                    <button
                      v-if="!item.installed"
                      class="ghost tiny"
                      :disabled="Boolean(phpExtBusy)"
                      @click="installPhpExtension(item.name)"
                    >
                      {{ phpExtBusy === item.name ? '安装中…' : '安装' }}
                    </button>
                    <button
                      v-else
                      class="ghost tiny"
                      :disabled="Boolean(phpExtBusy)"
                      @click="removePhpExtension(item.name)"
                    >
                      卸载
                    </button>
                  </div>
                </div>
              </div>
              <p class="hint">
                保存只回写 gen/php-{{ version }}.ini 里界面管理的参数与扩展，其他手改内容和注释保留；保存后用 php-cgi -v
                校验，失败自动回滚。启动不会覆盖已存在的 ini，「打开 php.ini」可直接改文件；旧版精简 ini 可点「补全默认配置」把官方模板里缺少的项以注释追加进来。
              </p>
            </template>
          </template>
        </template>

        <template v-else-if="kind === 'nginx' && config">
          <section class="group">
            <h3>HTTP 访问</h3>
            <label class="row">
              <span>HTTP 监听端口</span>
              <input v-model.number="config.service.nginxPort" type="number" min="1" max="65535" />
            </label>
            <RangeHint :value="config.service.nginxPort" :min="1" :max="65535" />
            <p class="hint">
              默认 80。改成其他端口后，站点要用「域名:端口」访问，新建站点的默认端口也会跟随；不能与下面的 HTTPS 端口相同。
            </p>
          </section>

          <section class="group">
            <h3>站点 HTTPS</h3>
            <label class="row">
              <span>HTTPS 监听端口</span>
              <input v-model.number="config.service.sslPort" type="number" min="1" max="65535" />
            </label>
            <RangeHint :value="config.service.sslPort" :min="1" :max="65535" />
          </section>

          <section class="group">
            <h3>nginx.conf</h3>
            <div class="grid">
              <label class="field">
                <span>worker_processes</span>
                <input v-model.number="config.service.nginx.workerProcesses" type="number" min="1" max="64" />
                <RangeHint :value="config.service.nginx.workerProcesses" :min="1" :max="64" />
              </label>
              <label class="field">
                <span>client_max_body_size</span>
                <input v-model="config.service.nginx.clientMaxBodySize" placeholder="128m" />
              </label>
            </div>
            <label class="field">
              <span>全局附加配置（写入 http {} 内，可留空）</span>
              <textarea
                v-model="config.service.nginx.extraConfig"
                rows="4"
                spellcheck="false"
                placeholder="gzip on; gzip_types text/css application/javascript;"
              />
            </label>
          </section>

          <section class="group">
            <h3>已编译模块</h3>
            <template v-if="nginxInfo">
              <p v-if="!nginxInfo.installed" class="hint">尚未安装 Nginx，无法读取模块。</p>
              <template v-else>
                <p class="hint">
                  {{ nginxInfo.version ? `Nginx ${nginxInfo.version}（读取自 nginx -V）` : '未能读取版本号' }}
                </p>
                <div v-if="nginxInfo.modules.length" class="module-list">
                  <span v-for="name in nginxInfo.modules" :key="name" class="module-chip">--with-{{ name }}</span>
                </div>
                <p v-else class="hint">编译参数里没有 --with-*_module。</p>
                <p class="hint">
                  第三方模块：{{ nginxInfo.thirdParty.length ? nginxInfo.thirdParty.join('、') : '无' }}
                </p>
                <details class="args">
                  <summary>编译参数</summary>
                  <code>{{ nginxInfo.args.length ? nginxInfo.args.join(' ') : (nginxInfo.output || 'nginx -V 无输出') }}</code>
                </details>
                <p class="hint">
                  官方 Windows 版为静态编译，模块只能随构建提供；这里只列出编译时启用的模块，基础内置模块不显示。
                </p>
              </template>
            </template>
            <p v-else class="hint">读取中…</p>
          </section>

          <p class="hint">
            更完整的自定义可写入 <code>config/gen/custom/*.conf</code>（DevDock 不会覆盖）；保存前会执行 nginx -t
            校验，写错会回滚并提示错误行。
          </p>
        </template>

        <template v-else-if="kind === 'mysql'">
          <p v-if="!mysqlVersions.length" class="hint">还没有安装 MySQL 版本，安装后即可逐版本配置。</p>
          <template v-else>
            <div class="grid">
              <label class="field">
                <span>MySQL 版本</span>
                <select v-model="mysqlVersion" @change="onMysqlVersionChange">
                  <option v-for="item in mysqlVersions" :key="item" :value="item">{{ item }}</option>
                </select>
              </label>
              <label class="field">
                <span>配置来源</span>
                <span class="source">
                  {{ mysqlState?.fromFile ? 'my.ini 文件' : mysqlState?.effectiveFrom === 'version' ? '该版本单独配置' : '默认模板（保存后独立）' }}
                </span>
              </label>
            </div>

            <template v-if="mysqlForm">
              <div class="grid">
                <label class="field">
                  <span>max_connections</span>
                  <input v-model.number="mysqlForm.maxConnections" type="number" min="1" max="100000" />
                  <RangeHint :value="mysqlForm.maxConnections" :min="1" :max="100000" />
                </label>
                <label class="field">
                  <span>long_query_time（秒）</span>
                  <input v-model.number="mysqlForm.longQueryTime" type="number" min="0" max="3600" />
                  <RangeHint :value="mysqlForm.longQueryTime" :min="0" :max="3600" unit="秒" />
                </label>
                <label class="field">
                  <span>max_allowed_packet</span>
                  <input v-model="mysqlForm.maxAllowedPacket" placeholder="64M" />
                </label>
                <label class="field">
                  <span>innodb_buffer_pool_size</span>
                  <input v-model="mysqlForm.innodbBufferPoolSize" placeholder="128M" />
                </label>
                <label class="field">
                  <span>character-set-server</span>
                  <input v-model="mysqlForm.characterSet" placeholder="utf8mb4" />
                </label>
                <label class="field">
                  <span>collation-server</span>
                  <input v-model="mysqlForm.collation" placeholder="utf8mb4_general_ci" />
                </label>
              </div>
              <label class="field">
                <span>sql_mode</span>
                <input v-model="mysqlForm.sqlMode" placeholder="NO_ENGINE_SUBSTITUTION" />
              </label>
              <label class="row">
                <span>启用慢查询日志</span>
                <input v-model="mysqlForm.slowQueryLog" type="checkbox" />
              </label>
              <p class="hint">
                保存只回写 gen/my-{{ mysqlVersion }}.ini 里的受管项（端口、目录、字符集、连接数、缓冲池、慢查询、日志），其他手改内容保留；用
                mysqld --validate-config 校验，失败自动回滚。启动时只同步受管项，不覆盖手改配置；重启该版本后生效。
              </p>
            </template>
          </template>
        </template>

        <template v-else-if="kind === 'redis'">
          <p v-if="!redisVersions.length" class="hint">还没有安装 Redis 版本，安装后即可逐版本配置。</p>
          <template v-else>
            <div class="grid">
              <label class="field">
                <span>Redis 版本</span>
                <select v-model="redisVersion" @change="onRedisVersionChange">
                  <option v-for="item in redisVersions" :key="item" :value="item">{{ item }}</option>
                </select>
              </label>
              <label class="field">
                <span>配置来源</span>
                <span class="source">
                  {{ redisState?.effectiveFrom === 'version' ? '该版本单独配置' : '默认模板（保存后独立）' }}
                </span>
              </label>
            </div>

            <template v-if="redisForm">
              <div class="grid">
                <label class="field">
                  <span>端口（自动分配）</span>
                  <span class="source">{{ redisState?.port ?? '—' }}</span>
                </label>
                <label class="field">
                  <span>maxmemory</span>
                  <input v-model="redisForm.maxmemory" placeholder="0 表示不限，如 512M" />
                </label>
                <label class="field">
                  <span>maxclients</span>
                  <input v-model.number="redisForm.maxclients" type="number" min="1" max="100000" />
                  <RangeHint :value="redisForm.maxclients" :min="1" :max="100000" />
                </label>
                <label class="field">
                  <span>requirepass（留空表示不设密码）</span>
                  <input v-model="redisForm.requirepass" placeholder="留空则无密码" />
                </label>
              </div>
              <label class="row">
                <span>允许局域网访问（bind 0.0.0.0；无密码时不建议开启）</span>
                <input v-model="redisForm.lan" type="checkbox" />
              </label>
              <p class="hint">
                每次启动都会按这里的受管项重写 gen/redis-{{ redisVersion }}.conf，手改文件会在下次启动被覆盖；数据目录为
                data/redis/{{ redisVersion }}，使用 RDB 持久化（优雅停止时写入 dump.rdb）。保存后重启该版本生效。
              </p>
            </template>
          </template>
        </template>

        <div v-else class="loading">加载中…</div>
      </div>

      <footer class="panel-foot">
        <div class="foot-actions">
          <button
            v-if="kind === 'php' && phpForm && defaults"
            class="ghost"
            :disabled="phpBusy"
            @click="restorePhpDefaults"
          >
            恢复默认值
          </button>
          <button v-if="kind === 'php' && phpForm" class="ghost" :disabled="phpBusy" @click="openPhpIni">
            打开 php.ini
          </button>
          <button
            v-if="kind === 'php' && phpForm"
            class="ghost"
            :disabled="completing"
            @click="completePhpIni"
          >
            {{ completing ? '补全中…' : '补全默认配置' }}
          </button>
          <button
            v-if="kind === 'mysql' && mysqlForm && defaults"
            class="ghost"
            :disabled="mysqlBusy"
            @click="restoreMysqlDefaults"
          >
            恢复默认值
          </button>
          <button v-if="kind === 'mysql' && mysqlForm" class="ghost" :disabled="mysqlBusy" @click="openMysqlIni">
            打开 my.ini
          </button>
          <button
            v-if="kind === 'mysql' && mysqlForm"
            class="ghost"
            :disabled="mysqlCompleting"
            @click="completeMysqlIni"
          >
            {{ mysqlCompleting ? '补全中…' : '补全默认配置' }}
          </button>
          <button
            v-if="kind === 'redis' && redisForm && defaults"
            class="ghost"
            :disabled="redisBusy"
            @click="restoreRedisDefaults"
          >
            恢复默认值
          </button>
          <button v-if="kind === 'redis' && redisForm" class="ghost" :disabled="redisBusy" @click="openRedisConf">
            打开 redis.conf
          </button>
          <button v-if="kind === 'redis' && redisForm" class="ghost" @click="openRedisData">数据目录</button>
          <button v-if="kind === 'nginx' && config && defaults" class="ghost" @click="restoreNginxDefaults">
            恢复默认值
          </button>
          <button v-if="kind === 'nginx'" class="ghost" @click="openCustomDir">custom 目录</button>
        </div>
        <div class="foot-actions">
          <label v-if="kind === 'php' && phpForm" class="foot-check">
            <input v-model="restartPhp" type="checkbox" />
            <span>保存后重启该版本</span>
          </label>
          <label v-if="kind === 'mysql' && mysqlForm" class="foot-check">
            <input v-model="restartMysql" type="checkbox" />
            <span>保存后重启该版本</span>
          </label>
          <label v-if="kind === 'redis' && redisForm" class="foot-check">
            <input v-model="restartRedis" type="checkbox" />
            <span>保存后重启该版本</span>
          </label>
          <label v-if="kind === 'nginx'" class="foot-check">
            <input v-model="restartNginx" type="checkbox" />
            <span>保存后重启 Nginx</span>
          </label>
          <button class="ghost" @click="emit('close')">取消</button>
          <button class="primary" :disabled="saveDisabled" @click="save">{{ saveLabel }}</button>
        </div>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 30;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.66);
}

.panel {
  width: 640px;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 64px);
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: 18px 20px 12px;
  border-bottom: 1px solid var(--line);
}

.panel-head h2 {
  margin: 0;
  font-size: 17px;
}

.panel-head p {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.group {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

.group h3 {
  margin: 0;
  font-size: 12.5px;
  color: var(--muted);
  font-weight: 600;
}

.grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 14px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
  color: var(--text);
  cursor: pointer;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--muted);
}

.field input,
.field select,
.field textarea {
  font-family: inherit;
  font-size: 12.5px;
  color: var(--text);
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 6px 9px;
  outline: none;
  resize: vertical;
}

.field input:focus,
.field select:focus,
.field textarea:focus {
  border-color: var(--accent-dim);
}

.source {
  font-size: 12.5px;
  color: var(--text);
}

.ext-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
  gap: 4px 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--code-bg);
}

.ext-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
  cursor: pointer;
}

.pecl-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--code-bg);
}

.pecl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.pecl-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.pecl-info strong {
  color: var(--text);
  font-weight: 600;
}

.pecl-info span {
  color: var(--muted);
  font-size: 11px;
}

.pecl-state {
  flex: none;
  font-size: 11px;
  color: var(--muted);
}

.pecl-row .tiny {
  flex: none;
  padding: 2px 8px;
  font-size: 11px;
}

.hint {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}

.module-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.module-chip {
  padding: 2px 7px;
  font-size: 10.5px;
  color: var(--text);
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 999px;
}

.args summary {
  font-size: 11px;
  color: var(--muted);
  cursor: pointer;
}

.args code {
  display: block;
  margin-top: 6px;
  max-height: 120px;
  overflow: auto;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--code-bg);
  font-size: 10.5px;
  white-space: pre-wrap;
  word-break: break-all;
}

.hint code {
  font-size: 10.5px;
}

.error {
  margin: 0 20px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  background: var(--error-bg);
  border: 1px solid var(--error-border);
  color: var(--error-text);
  white-space: pre-wrap;
}

.loading {
  padding: 24px 0;
  color: var(--muted);
  font-size: 12.5px;
}

.panel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px 16px;
  border-top: 1px solid var(--line);
}

.foot-actions {
  display: flex;
  gap: 8px;
}

.foot-check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}
</style>
