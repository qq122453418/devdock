<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { PortOwnerInfo, ServiceKind } from '../../../shared/types'

const props = defineProps<{
  kind: ServiceKind
  port: number
  message: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'retry'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const LABEL: Record<ServiceKind, string> = {
  nginx: 'Nginx',
  php: 'PHP',
  mysql: 'MySQL',
  redis: 'Redis',
  mongodb: 'MongoDB',
  postgresql: 'PostgreSQL'
}

const info = ref<PortOwnerInfo | null>(null)
const loading = ref(true)
const killing = ref(false)
const killStep = ref(0)
const portText = ref(String(props.port + 1))
const applying = ref(false)
const error = ref('')
const copied = ref(false)

const title = computed(() => `${LABEL[props.kind]} 启动失败：端口 ${props.port} 被占用`)
const owner = computed(() => info.value?.owner ?? null)
const canChangePort = computed(() => props.kind !== 'nginx')

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    info.value = await window.api.inspectPort(props.port)
  } catch (err) {
    error.value = humanize(err)
  } finally {
    loading.value = false
  }
}

async function killOwner(): Promise<void> {
  if (!owner.value || info.value?.protected) return
  if (killStep.value === 0) {
    killStep.value = 1
    return
  }
  killing.value = true
  error.value = ''
  try {
    await window.api.killPortOwner(props.port, owner.value.pid)
    emit('toast', `已结束 ${owner.value.name || '进程'}（PID ${owner.value.pid}）`, 'ok')
    emit('retry')
  } catch (err) {
    error.value = humanize(err)
    killStep.value = 0
    await load()
  } finally {
    killing.value = false
  }
}

async function copyInfo(): Promise<void> {
  if (!owner.value) return
  const lines = [
    `端口 ${props.port} 被 ${owner.value.name || '未知进程'}（PID ${owner.value.pid}）占用`,
    info.value?.exePath ? `路径：${info.value.exePath}` : '',
    info.value?.reason ? `说明：${info.value.reason}` : ''
  ]
  try {
    await navigator.clipboard.writeText(lines.filter(Boolean).join('\n'))
    copied.value = true
    emit('toast', '占用信息已复制', 'ok')
  } catch {
    error.value = '复制失败，请手动选择文本复制'
  }
}

async function changePort(): Promise<void> {
  const next = Number(String(portText.value).trim())
  if (!Number.isInteger(next) || next < 1 || next > 65535) {
    error.value = '端口需为 1-65535 之间的整数'
    return
  }
  if (next === props.port) {
    error.value = '新端口与当前端口相同'
    return
  }
  applying.value = true
  error.value = ''
  try {
    const busy = await window.api.inspectPort(next)
    if (busy.owner) {
      error.value = `端口 ${next} 已被 ${busy.owner.name || '其他程序'}（PID ${busy.owner.pid}）占用`
      return
    }
    await window.api.setPort(props.kind, next)
    emit('toast', `${LABEL[props.kind]} 端口已改为 ${next}`, 'ok')
    emit('retry')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    applying.value = false
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close')
}

onMounted(() => {
  void load()
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <div class="conflict-mask">
    <div class="conflict-box" role="dialog" aria-modal="true">
      <h2>{{ title }}</h2>
      <p class="message">{{ message }}</p>

      <div v-if="loading" class="owner">正在查询占用进程…</div>
      <div v-else-if="owner" class="owner">
        <span class="owner-name">{{ owner.name || '未知进程' }}</span>
        <span class="owner-pid">PID {{ owner.pid }}</span>
        <span v-if="info?.exePath" class="owner-path">{{ info.exePath }}</span>
        <span v-if="info?.protected" class="owner-protected">{{ info.reason }}</span>
        <button class="ghost tiny copy" @click="copyInfo">{{ copied ? '已复制' : '复制占用信息' }}</button>
      </div>
      <div v-else class="owner free">端口当前已空闲，可直接重试启动。</div>

      <ul v-if="info?.hints.length" class="hints">
        <li v-for="(hint, index) in info.hints" :key="index">{{ hint }}</li>
      </ul>

      <p v-if="error" class="error">{{ error }}</p>

      <div v-if="canChangePort" class="port-row">
        <label for="conflict-port">改用端口</label>
        <input id="conflict-port" v-model="portText" :disabled="applying || killing" />
        <button class="ghost" :disabled="applying || killing" @click="changePort">
          {{ applying ? '应用中…' : '应用并启动' }}
        </button>
      </div>
      <p v-else class="hint">
        Nginx 固定监听 {{ port }} 端口（本地域名直连需要它），不能单独修改；请按上面的建议释放后点「重试启动」。
      </p>

      <div class="actions">
        <button class="ghost" @click="emit('close')">关闭</button>
        <button
          class="ghost"
          :disabled="loading || killing || applying"
          @click="emit('retry')"
        >
          重试启动
        </button>
        <button
          v-if="owner && !info?.protected"
          class="danger"
          :disabled="killing || applying"
          @click="killOwner"
        >
          {{ killing ? '正在结束…' : killStep ? `确认结束 ${owner.name || `PID ${owner.pid}`}？` : '结束占用进程' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.conflict-mask {
  position: fixed;
  inset: 0;
  z-index: 66;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.68);
}

.conflict-box {
  width: 460px;
  max-width: calc(100vw - 48px);
  padding: 20px 22px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}

h2 {
  margin: 0 0 10px;
  font-size: 15px;
}

.message {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
  word-break: break-word;
}

.owner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
  font-size: 12px;
}

.owner-name {
  color: var(--code-text);
  font-weight: 600;
}

.owner-pid {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.owner-path {
  flex-basis: 100%;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.5;
  word-break: break-all;
}

.owner .copy {
  margin-left: auto;
}

.hints {
  margin: 10px 0 0;
  padding-left: 18px;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.6;
}

.hints li + li {
  margin-top: 4px;
}

.owner-protected {
  flex-basis: 100%;
  color: var(--error-text);
  line-height: 1.5;
}

.owner.free {
  color: var(--accent);
}

.error {
  margin: 10px 0 0;
  padding: 7px 10px;
  border: 1px solid var(--error-border);
  border-radius: 8px;
  background: var(--error-bg);
  color: var(--error-text);
  font-size: 11.5px;
  line-height: 1.5;
}

.port-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  font-size: 12px;
  color: var(--muted);
}

.port-row input {
  width: 96px;
}

.hint {
  margin: 12px 0 0;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.5;
}

.actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 18px;
}
</style>
