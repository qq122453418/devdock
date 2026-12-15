<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { AppState, PgConfig, PgConfigState, ServiceKind } from '../../../shared/types'
import RangeHint from './RangeHint.vue'

const props = defineProps<{
  version: string
  /** 各服务的基端口（settings.ports），用于在参数面板里修改 */
  ports: Record<ServiceKind, number>
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
  (e: 'state', state: AppState): void
}>()

const state = ref<PgConfigState | null>(null)
const form = ref<PgConfig | null>(null)
const error = ref('')
const busy = ref(false)
const restart = ref(true)

const basePort = ref(props.ports.postgresql ?? 0)
const basePortBusy = ref(false)

watch(
  () => props.ports.postgresql,
  (next) => {
    if (!basePortBusy.value) basePort.value = next
  }
)

/** 基端口是自动分配的起点；改完由主进程重排 PostgreSQL 端口并按需重启 */
async function applyBasePort(): Promise<void> {
  const port = Number(basePort.value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    basePort.value = props.ports.postgresql
    emit('toast', '端口需为 1-65535 之间的整数', 'err')
    return
  }
  if (port === props.ports.postgresql) return
  error.value = ''
  basePortBusy.value = true
  try {
    const next = await window.api.setPort('postgresql', port)
    emit('state', next)
    emit('toast', `PostgreSQL 基端口已改为 ${port}，版本端口已从新起点重新分配`, 'ok')
  } catch (err) {
    basePort.value = props.ports.postgresql
    error.value = humanize(err)
  } finally {
    basePortBusy.value = false
  }
}

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

async function load(): Promise<void> {
  error.value = ''
  try {
    const next = await window.api.pgConfig(props.version)
    state.value = next
    form.value = { ...next.config }
  } catch (err) {
    error.value = humanize(err)
  }
}

async function save(): Promise<void> {
  if (!form.value) return
  error.value = ''
  busy.value = true
  try {
    const next = await window.api.pgSaveConfig(props.version, { ...form.value })
    state.value = next
    form.value = { ...next.config }
    if (restart.value) {
      try {
        const result = await window.api.restartVersion('postgresql', props.version)
        emit(
          'toast',
          result.restarted
            ? `PostgreSQL ${props.version} 配置已保存并已重启`
            : `PostgreSQL ${props.version} 配置已保存（该版本未在运行，未重启）`,
          'ok'
        )
      } catch (err) {
        emit('toast', `PostgreSQL ${props.version} 配置已保存，重启失败：${humanize(err)}`, 'err')
      }
    } else {
      emit('toast', `PostgreSQL ${props.version} 配置已保存，重启该版本后生效`, 'ok')
    }
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

/** 保存只填表单，不写盘 */
function restoreDefaults(): void {
  if (!state.value) return
  form.value = { ...state.value.defaults }
  emit('toast', '已填入 PostgreSQL 默认参数，保存后生效', 'ok')
}

async function openConf(): Promise<void> {
  try {
    await window.api.pgOpenConf(props.version)
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  }
}

onMounted(() => void load())
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="head">
        <div>
          <h2>PostgreSQL {{ version }} 参数</h2>
          <p>写入数据目录的 postgresql.conf，DevDock 只维护下面几项，其他手改内容保留</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <p v-if="error" class="error">{{ error }}</p>
      <div v-if="!form" class="loading">加载中…</div>

      <template v-else>
        <div class="grid">
          <label class="field">
            <span>max_connections</span>
            <input v-model.number="form.maxConnections" type="number" min="10" max="1000" />
            <RangeHint :value="form.maxConnections" :min="10" :max="1000" />
          </label>
          <label class="field">
            <span>shared_buffers</span>
            <input v-model="form.sharedBuffers" placeholder="128MB" />
          </label>
          <label class="field">
            <span>work_mem</span>
            <input v-model="form.workMem" placeholder="4MB" />
          </label>
          <label class="field">
            <span>maintenance_work_mem</span>
            <input v-model="form.maintenanceWorkMem" placeholder="64MB" />
          </label>
          <label class="field">
            <span>effective_cache_size</span>
            <input v-model="form.effectiveCacheSize" placeholder="4GB" />
          </label>
        </div>

        <div class="grid">
          <label class="field">
            <span>基端口（自动分配起点）</span>
            <input v-model.number="basePort" type="number" min="1" max="65535" />
          </label>
          <div class="field">
            <button
              class="ghost"
              :disabled="basePortBusy || basePort === ports.postgresql"
              @click="applyBasePort"
            >
              {{ basePortBusy ? '应用中…' : '应用基端口' }}
            </button>
          </div>
        </div>
        <p class="hint">
          基端口只决定自动分配的起点：新装版本从它往上找空闲端口，已有版本尽量保留。点「应用基端口」会清空 PostgreSQL 的端口映射并按新起点重排，
          运行中的实例按需重启。只想调某个版本时，直接在版本列表里改那一行的端口。
        </p>

        <p v-if="!state?.fromFile" class="hint warn">
          数据目录还没初始化：先启动一次 PostgreSQL，保存的参数会在首次启动时写入 postgresql.conf。
        </p>
        <p v-else class="hint">
          配置文件：<code>{{ state?.confPath }}</code>
        </p>

        <div class="actions">
          <button v-if="state" class="ghost" @click="restoreDefaults">恢复默认值</button>
          <label class="check">
            <input v-model="restart" type="checkbox" />
            <span>保存后重启该版本</span>
          </label>
          <button class="ghost" @click="openConf">打开 postgresql.conf</button>
          <button :disabled="busy" @click="save">{{ busy ? '保存中…' : '保存' }}</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.7);
}

.panel {
  width: min(560px, 92vw);
  padding: 18px 20px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}

h2 {
  margin: 0 0 3px;
  font-size: 15px;
}

.head p {
  margin: 0;
  font-size: 11.5px;
  color: var(--muted);
}

.error {
  margin: 0 0 12px;
  padding: 7px 10px;
  border: 1px solid var(--error-border);
  border-radius: 8px;
  background: var(--error-bg);
  color: var(--error-text);
  font-size: 11.5px;
  line-height: 1.5;
  word-break: break-word;
}

.loading {
  font-size: 12px;
  color: var(--muted);
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px 14px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}

.field input {
  padding: 5px 9px;
  font-size: 12px;
}

.hint {
  margin: 12px 0 0;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.6;
  word-break: break-word;
}

.hint.warn {
  color: var(--error-text);
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
  margin-right: auto;
}
</style>
