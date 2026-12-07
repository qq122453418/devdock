<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { PgConfig, PgConfigState } from '../../../shared/types'

const props = defineProps<{ version: string }>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<PgConfigState | null>(null)
const form = ref<PgConfig | null>(null)
const error = ref('')
const busy = ref(false)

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
    emit('toast', `PostgreSQL ${props.version} 配置已保存，重启该版本后生效`, 'ok')
    emit('close')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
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

        <p v-if="!state?.fromFile" class="hint warn">
          数据目录还没初始化：先启动一次 PostgreSQL，保存的参数会在首次启动时写入 postgresql.conf。
        </p>
        <p v-else class="hint">
          配置文件：<code>{{ state?.confPath }}</code>
        </p>

        <div class="actions">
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
</style>
