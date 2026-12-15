<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type {
  AppConfig,
  AppPreferences,
  CertState,
  GlobalCommandInfo,
  GlobalCommandKind,
  GlobalCommandsState,
  PreferencesState
} from '../../../shared/types'
import RangeHint from './RangeHint.vue'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
  (e: 'config', config: AppConfig): void
}>()

type Tab = 'general' | 'runtime' | 'env' | 'cert' | 'ui'

const TABS: { key: Tab; label: string }[] = [
  { key: 'general', label: '常规' },
  { key: 'runtime', label: '运行阈值' },
  { key: 'env', label: '全局命令' },
  { key: 'cert', label: 'HTTPS 证书' },
  { key: 'ui', label: '界面' }
]

const COMMAND_KINDS: GlobalCommandKind[] = ['php', 'mysql', 'composer']

const tab = ref<Tab>('general')
const config = ref<AppConfig | null>(null)
const defaults = ref<AppConfig | null>(null)
const pref = ref<PreferencesState | null>(null)
const envState = ref<GlobalCommandsState | null>(null)
const envBusy = ref<Partial<Record<GlobalCommandKind, boolean>>>({})
const composerBusy = ref(false)
const cert = ref<CertState | null>(null)
const certBusy = ref(false)
const error = ref('')
const busy = ref(false)

const ready = computed(() => Boolean(config.value && pref.value))

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function applyTheme(theme: 'dark' | 'light'): void {
  document.documentElement.dataset.theme = theme
}

async function load(): Promise<void> {
  error.value = ''
  try {
    const [loadedConfig, loadedPref, loadedDefaults] = await Promise.all([
      window.api.config(),
      window.api.preferences(),
      window.api.configDefaults()
    ])
    config.value = loadedConfig
    pref.value = loadedPref
    defaults.value = loadedDefaults
    applyTheme(loadedPref.theme)
  } catch (err) {
    error.value = humanize(err)
  }
  await loadEnv()
  await loadCert()
}

async function loadCert(): Promise<void> {
  try {
    cert.value = await window.api.certState()
  } catch (err) {
    cert.value = null
    error.value = humanize(err)
  }
}

const certLabel = computed(() => {
  if (!cert.value?.installed) return '未安装 mkcert'
  if (!cert.value.caReady) return '已安装，尚未生成根证书'
  return cert.value.trusted ? '根证书已信任' : '已安装，根证书未信任'
})

async function installCert(): Promise<void> {
  error.value = ''
  certBusy.value = true
  try {
    cert.value = await window.api.certInstall()
    emit('toast', 'mkcert 已安装', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await loadCert()
  } finally {
    certBusy.value = false
  }
}

async function trustCert(): Promise<void> {
  error.value = ''
  certBusy.value = true
  try {
    cert.value = await window.api.certTrust()
    emit('toast', '根证书已写入系统信任存储', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await loadCert()
  } finally {
    certBusy.value = false
  }
}

async function reissueCert(): Promise<void> {
  error.value = ''
  certBusy.value = true
  try {
    const results = await window.api.certReissue()
    const failed = results.filter((item) => !item.ok)
    if (failed.length) {
      const detail = failed.map((item) => `${item.name}：${item.error || '签发失败'}`).join('\n')
      error.value = detail
      emit('toast', `${failed.length} 个站点证书签发失败`, 'err')
    } else {
      emit('toast', results.length ? `已重新签发 ${results.length} 个站点证书` : '没有启用 HTTPS 的站点', 'ok')
    }
    await loadCert()
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  } finally {
    certBusy.value = false
  }
}

async function loadEnv(): Promise<void> {
  try {
    envState.value = await window.api.globalCommands()
  } catch (err) {
    envState.value = null
    error.value = humanize(err)
  }
}

function commandOf(kind: GlobalCommandKind): GlobalCommandInfo | undefined {
  return envState.value?.commands.find((item) => item.kind === kind)
}

async function toggleCommand(kind: GlobalCommandKind, event: Event): Promise<void> {
  const enabled = (event.target as HTMLInputElement).checked
  error.value = ''
  envBusy.value[kind] = true
  try {
    envState.value = await window.api.setGlobalCommand(kind, enabled)
    const info = commandOf(kind)
    const name = info?.label ?? kind
    if (enabled) {
      const conflict = info?.conflicts.length
        ? `；检测到已有 ${name} 命令：${info.conflicts.join('、')}，DevDock 的入口已置顶`
        : ''
      emit('toast', `${name} 已加入当前用户 PATH${conflict}`, 'ok')
    } else {
      emit('toast', `${name} 已移出当前用户 PATH`, 'ok')
    }
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await loadEnv()
  } finally {
    envBusy.value[kind] = false
  }
}

async function installComposer(): Promise<void> {
  error.value = ''
  const hadComposer = Boolean(commandOf('composer')?.installed)
  composerBusy.value = true
  try {
    envState.value = await window.api.installComposer()
    emit('toast', hadComposer ? 'Composer 已更新' : 'Composer 已安装', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await loadEnv()
  } finally {
    composerBusy.value = false
  }
}

async function uninstallComposer(): Promise<void> {
  error.value = ''
  composerBusy.value = true
  try {
    envState.value = await window.api.uninstallComposer()
    emit('toast', 'Composer 已卸载', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await loadEnv()
  } finally {
    composerBusy.value = false
  }
}

async function savePref(patch: Partial<AppPreferences>): Promise<void> {
  error.value = ''
  try {
    pref.value = await window.api.updatePreferences(patch)
    applyTheme(pref.value.theme)
    emit('toast', '设置已保存', 'ok')
  } catch (err) {
    error.value = humanize(err)
    void load()
  }
}

function togglePref(key: 'closeToTray' | 'autoStart', event: Event): void {
  const checked = (event.target as HTMLInputElement).checked
  void savePref({ [key]: checked } as Partial<AppPreferences>)
}

async function save(): Promise<void> {
  if (!config.value) return
  error.value = ''
  busy.value = true
  try {
    const saved = await window.api.saveConfig(JSON.parse(JSON.stringify(config.value)))
    config.value = saved
    emit('config', saved)
    emit('toast', '运行参数已保存', 'ok')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

/** 只填表单，保存后生效 */
function restoreRuntimeDefaults(): void {
  if (!defaults.value || !config.value) return
  config.value = {
    ...config.value,
    runtime: JSON.parse(JSON.stringify(defaults.value.runtime)) as AppConfig['runtime']
  }
  emit('toast', '已填入默认运行参数，保存后生效', 'ok')
}

onMounted(() => void load())
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="panel-head">
        <div>
          <h2>设置</h2>
          <p>运行阈值、全局命令与桌面偏好；服务参数在各自服务行上打开</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <div class="tabs">
        <button
          v-for="item in TABS"
          :key="item.key"
          :class="{ active: tab === item.key }"
          @click="tab = item.key"
        >
          {{ item.label }}
        </button>
      </div>

      <div v-if="error" class="error">{{ error }}</div>

      <div v-if="!ready" class="loading">加载中…</div>

      <div v-else class="body">
        <template v-if="tab === 'general'">
          <label class="row">
            <span>主题</span>
            <div class="segmented">
              <button :class="{ active: pref?.theme === 'dark' }" @click="savePref({ theme: 'dark' })">深色</button>
              <button :class="{ active: pref?.theme === 'light' }" @click="savePref({ theme: 'light' })">浅色</button>
            </div>
          </label>
          <label class="row check-row">
            <input
              type="checkbox"
              :checked="pref?.closeToTray"
              @change="togglePref('closeToTray', $event)"
            />
            <span>关闭窗口时最小化到托盘</span>
          </label>
          <label class="row check-row">
            <input type="checkbox" :checked="pref?.autoStart" @change="togglePref('autoStart', $event)" />
            <span>开机自启</span>
          </label>
          <p class="hint">
            开机自启用「登录时运行」计划任务，以最高权限静默启动（不弹 UAC）；portable 版指向启动器路径。计划任务实际状态：{{
              pref?.autoStartRegistered ? '已注册' : '未注册'
            }}
          </p>
          <p class="hint">窗口尺寸会自动记忆，下次启动恢复上次大小。</p>
        </template>

        <template v-else-if="tab === 'runtime' && config">
          <section class="group">
            <h3>下载</h3>
            <div class="grid">
              <label class="field">
                <span>单次请求超时（秒）</span>
                <input v-model.number="config.runtime.downloadTimeoutSec" type="number" min="5" max="3600" />
                <RangeHint :value="config.runtime.downloadTimeoutSec" :min="5" :max="3600" unit="秒" />
              </label>
              <label class="field">
                <span>最大尝试次数</span>
                <input v-model.number="config.runtime.downloadMaxAttempts" type="number" min="1" max="10000" />
                <RangeHint :value="config.runtime.downloadMaxAttempts" :min="1" :max="10000" unit="次" />
              </label>
              <label class="field">
                <span>连续无进展上限（次）</span>
                <input v-model.number="config.runtime.downloadMaxStalled" type="number" min="1" max="100" />
                <RangeHint :value="config.runtime.downloadMaxStalled" :min="1" :max="100" unit="次" />
              </label>
            </div>
          </section>

          <section class="group">
            <h3>MySQL 管理</h3>
            <div class="grid">
              <label class="field">
                <span>查询超时（秒）</span>
                <input v-model.number="config.runtime.queryTimeoutSec" type="number" min="5" max="3600" />
                <RangeHint :value="config.runtime.queryTimeoutSec" :min="5" :max="3600" unit="秒" />
              </label>
              <label class="field">
                <span>导入 / 导出超时（分钟）</span>
                <input v-model.number="config.runtime.dumpTimeoutMin" type="number" min="1" max="1440" />
                <RangeHint :value="config.runtime.dumpTimeoutMin" :min="1" :max="1440" unit="分钟" />
              </label>
              <label class="field">
                <span>结果最大行数</span>
                <input v-model.number="config.runtime.maxRows" type="number" min="10" max="10000" />
                <RangeHint :value="config.runtime.maxRows" :min="10" :max="10000" unit="行" />
              </label>
              <label class="field">
                <span>表数据预览行数</span>
                <input v-model.number="config.runtime.tablePreviewRows" type="number" min="1" max="1000" />
                <RangeHint :value="config.runtime.tablePreviewRows" :min="1" :max="1000" unit="行" />
              </label>
            </div>
          </section>

          <section class="group">
            <h3>启动与停止</h3>
            <div class="grid">
              <label class="field">
                <span>Nginx 就绪等待（秒）</span>
                <input v-model.number="config.runtime.readyTimeoutSec.nginx" type="number" min="5" max="600" />
                <RangeHint :value="config.runtime.readyTimeoutSec.nginx" :min="5" :max="600" unit="秒" />
              </label>
              <label class="field">
                <span>PHP 就绪等待（秒）</span>
                <input v-model.number="config.runtime.readyTimeoutSec.php" type="number" min="5" max="600" />
                <RangeHint :value="config.runtime.readyTimeoutSec.php" :min="5" :max="600" unit="秒" />
              </label>
              <label class="field">
                <span>MySQL 就绪等待（秒）</span>
                <input v-model.number="config.runtime.readyTimeoutSec.mysql" type="number" min="5" max="1800" />
                <RangeHint :value="config.runtime.readyTimeoutSec.mysql" :min="5" :max="1800" unit="秒" />
              </label>
              <label class="field">
                <span>Redis 就绪等待（秒）</span>
                <input v-model.number="config.runtime.readyTimeoutSec.redis" type="number" min="5" max="600" />
                <RangeHint :value="config.runtime.readyTimeoutSec.redis" :min="5" :max="600" unit="秒" />
              </label>
              <label class="field">
                <span>MongoDB 就绪等待（秒）</span>
                <input v-model.number="config.runtime.readyTimeoutSec.mongodb" type="number" min="5" max="600" />
                <RangeHint :value="config.runtime.readyTimeoutSec.mongodb" :min="5" :max="600" unit="秒" />
              </label>
              <label class="field">
                <span>PostgreSQL 就绪等待（秒）</span>
                <input
                  v-model.number="config.runtime.readyTimeoutSec.postgresql"
                  type="number"
                  min="5"
                  max="600"
                />
                <RangeHint :value="config.runtime.readyTimeoutSec.postgresql" :min="5" :max="600" unit="秒" />
              </label>
              <label class="field">
                <span>停止时等待端口释放（秒）</span>
                <input v-model.number="config.runtime.stopWaitSec" type="number" min="1" max="120" />
                <RangeHint :value="config.runtime.stopWaitSec" :min="1" :max="120" unit="秒" />
              </label>
              <label class="field">
                <span>自签证书有效期（天）</span>
                <input v-model.number="config.runtime.certDays" type="number" min="1" max="3650" />
                <RangeHint :value="config.runtime.certDays" :min="1" :max="3650" unit="天" />
              </label>
            </div>
          </section>
        </template>

        <template v-else-if="tab === 'env'">
          <p class="hint">
            把 PHP / MySQL / Composer 的稳定入口加入<strong>当前用户 PATH</strong>（不是系统 PATH），只新增下面几条；
            切换默认版本时入口自动跟随，新开的终端即可使用。修改前会把原 PATH 备份到 config 目录。
          </p>
          <p v-if="envState?.error" class="hint warn">读取用户 PATH 失败：{{ envState.error }}</p>

          <section v-for="kind in COMMAND_KINDS" :key="kind" class="group">
            <label class="row check-row">
              <input
                type="checkbox"
                :checked="commandOf(kind)?.enabled ?? false"
                :disabled="
                  (!commandOf(kind)?.available && !commandOf(kind)?.enabled) ||
                  Boolean(envBusy[kind]) ||
                  (kind === 'composer' && composerBusy)
                "
                @change="toggleCommand(kind, $event)"
              />
              <span>{{ commandOf(kind)?.label ?? kind }}：加入全局命令（{{ kind }}）</span>
            </label>
            <div v-if="kind === 'composer'" class="env-install">
              <button
                v-if="!commandOf(kind)?.installed"
                class="ghost"
                :disabled="composerBusy"
                @click="installComposer"
              >
                {{ composerBusy ? '正在下载…' : '安装 Composer' }}
              </button>
              <template v-else>
                <button class="ghost" :disabled="composerBusy" @click="installComposer">
                  {{ composerBusy ? '正在下载…' : '升级 / 重新安装' }}
                </button>
                <button class="ghost" :disabled="composerBusy" @click="uninstallComposer">卸载</button>
              </template>
              <span class="hint">
                {{
                  commandOf(kind)?.installed
                    ? '升级会重新下载最新稳定版 phar，保留 data/composer 缓存'
                    : '下载 composer.phar（约 3MB），需要先安装 PHP'
                }}
              </span>
            </div>
            <p class="hint">当前版本：{{ commandOf(kind)?.version || '尚未安装' }}</p>
            <p class="hint">PATH 入口：<code>{{ commandOf(kind)?.entry || '—' }}</code></p>
            <p class="hint">实际指向：<code>{{ commandOf(kind)?.target || '—' }}</code></p>
            <p v-if="commandOf(kind)?.conflicts.length" class="hint warn">
              检测到已有命令：{{ commandOf(kind)?.conflicts.join('、') }}；开启后 DevDock 的入口会排在最前面。
            </p>
            <p v-if="kind === 'composer' && !commandOf(kind)?.installed" class="hint warn">
              还没有安装 Composer，先点击上方按钮下载安装。
            </p>
            <p
              v-else-if="kind === 'composer' && !commandOf(kind)?.available"
              class="hint warn"
            >
              Composer 需要 PHP，请先安装并设置默认 PHP 版本。
            </p>
            <p v-else-if="!commandOf(kind)?.available" class="hint warn">还没有可用版本，安装后才能开启。</p>
          </section>

          <p class="hint">
            PHP 会把配置同步到版本目录的 php.ini，命令行与站点使用同一套扩展；MySQL 多版本端口不是 3306 时，
            连接需加 <code>-P 端口</code>（例如 <code>mysql -h 127.0.0.1 -P 3307 -u root -p</code>）。
            Composer 优先使用终端 PATH 中的 <code>php</code>（便于项目指定版本），找不到时回退到默认 PHP；
            也可设置环境变量 <code>COMPOSER_PHP</code> 指定解释器。全局缓存放在 <code>data\composer</code>。
          </p>
          <p v-if="envState?.portable" class="hint warn">
            U 盘 / 便携版：入口指向 <code>DevDock-Data\bin</code>。换电脑或盘符变化后需要在新机器上重新开启一次；
            拔盘后全局命令会失效。
          </p>
        </template>

        <template v-else-if="tab === 'cert'">
          <p class="hint">
            站点 HTTPS 默认使用 openssl 自签证书，浏览器会提示不安全。安装 mkcert 并信任其根证书后，
            新建的 HTTPS 站点会自动用 mkcert 签发，本机浏览器不再报警。
          </p>
          <section class="group">
            <h3>mkcert 根证书</h3>
            <p class="hint">状态：{{ certLabel }}</p>
            <p class="hint">版本：{{ cert?.version || '尚未安装' }}</p>
            <p class="hint">根证书目录：<code>{{ cert?.caRoot || '—' }}</code></p>
            <div class="env-install">
              <button class="ghost" :disabled="certBusy" @click="installCert">
                {{
                  certBusy
                    ? '处理中…'
                    : cert?.installed
                      ? '重新下载 mkcert'
                      : '安装 mkcert（约 5MB）'
                }}
              </button>
              <button
                v-if="cert?.installed && !cert?.trusted"
                class="ghost"
                :disabled="certBusy"
                @click="trustCert"
              >
                信任根证书（UAC）
              </button>
              <button
                v-if="cert?.trusted"
                class="ghost"
                :disabled="certBusy"
                @click="reissueCert"
              >
                重新签发站点证书
              </button>
            </div>
            <p v-if="cert?.installed && !cert?.trusted" class="hint warn">
              信任根证书会把 mkcert 的 CA 写入 Windows 受信任根证书存储，需要管理员权限并在 UAC 中确认；
              只对当前电脑生效，删除 CA 后已签发的证书会重新提示不安全。
            </p>
            <p v-else-if="cert?.trusted" class="hint">
              已信任。新建 HTTPS 站点会自动用 mkcert 签发；已有站点需要点「重新签发站点证书」。
            </p>
          </section>
          <p class="hint">
            没有 mkcert 时仍会尝试 openssl 自签（需要 Git for Windows 或 PATH 中的 openssl），
            证书可用但浏览器会提示不安全。
          </p>
        </template>

        <template v-else-if="tab === 'ui' && config">
          <section class="group">
            <h3>日志面板</h3>
            <div class="grid">
              <label class="field">
                <span>读取行数</span>
                <input v-model.number="config.runtime.logLines" type="number" min="50" max="5000" />
                <RangeHint :value="config.runtime.logLines" :min="50" :max="5000" unit="行" />
              </label>
              <label class="field">
                <span>日志自动刷新间隔（毫秒）</span>
                <input v-model.number="config.runtime.logRefreshMs" type="number" min="500" max="60000" step="500" />
                <RangeHint :value="config.runtime.logRefreshMs" :min="500" :max="60000" unit="毫秒" />
              </label>
            </div>
          </section>
          <section class="group">
            <h3>状态刷新</h3>
            <label class="field">
              <span>服务状态轮询间隔（毫秒）</span>
              <input v-model.number="config.runtime.statusPollMs" type="number" min="500" max="60000" step="500" />
              <RangeHint :value="config.runtime.statusPollMs" :min="500" :max="60000" unit="毫秒" />
            </label>
            <p class="hint">界面参数保存后立即生效；窗口尺寸拖动后自动记忆。</p>
          </section>
        </template>
      </div>

      <footer class="panel-foot">
        <span class="foot-hint">
          {{ tab === 'env' ? '全局命令开关即时生效，无需保存' : '数值超出范围时会自动夹到合法区间' }}
        </span>
        <div class="foot-actions">
          <button v-if="tab === 'runtime' && defaults" class="ghost" @click="restoreRuntimeDefaults">
            恢复默认值
          </button>
          <button class="ghost" @click="emit('close')">{{ tab === 'env' ? '关闭' : '取消' }}</button>
          <button v-if="tab !== 'env'" class="primary" :disabled="!config || busy" @click="save">
            保存运行参数
          </button>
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
  width: 720px;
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

.tabs {
  display: flex;
  gap: 6px;
  padding: 0 20px 10px;
  border-bottom: 1px solid var(--line);
}

.tabs button {
  padding: 5px 12px;
  font-size: 12.5px;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}

.tabs button.active {
  color: var(--text);
  background: var(--panel-2);
  border-color: var(--line);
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

.row.check-row {
  justify-content: flex-start;
  gap: 8px;
}

.row.check-row input[type='checkbox'] {
  margin: 0;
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

.hint {
  margin: 0;
  font-size: 11px;
  color: var(--muted);
}

.hint.warn {
  color: var(--error-text);
}

.env-install {
  display: flex;
  align-items: center;
  gap: 10px;
}

.env-install button {
  font-size: 12px;
  padding: 4px 10px;
}

.hint code {
  font-size: 10.5px;
  color: var(--code-text);
  word-break: break-all;
}

.error {
  margin: 0 20px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  background: var(--error-bg);
  border: 1px solid var(--error-border);
  color: var(--error-text);
}

.loading {
  padding: 24px 20px;
  color: var(--muted);
  font-size: 12.5px;
}

.segmented {
  display: flex;
  gap: 4px;
}

.segmented button {
  padding: 3px 10px;
  font-size: 11.5px;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}

.segmented button.active {
  color: var(--text);
  background: var(--panel);
  border-color: var(--line);
}

.panel-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px 16px;
  border-top: 1px solid var(--line);
}

.foot-hint {
  font-size: 11px;
  color: var(--muted);
}

.foot-actions {
  display: flex;
  gap: 8px;
}
</style>
