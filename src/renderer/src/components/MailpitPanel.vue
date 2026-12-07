<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { MailpitState } from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<MailpitState | null>(null)
const busy = ref(false)
const error = ref('')
const smtpText = ref('1025')
const uiText = ref('8025')

const statusLabel = computed(() => {
  if (!state.value?.installed) return '未安装'
  return state.value.running ? '运行中' : '已停止'
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

function apply(next: MailpitState): void {
  state.value = next
  smtpText.value = String(next.smtpPort)
  uiText.value = String(next.uiPort)
}

async function load(): Promise<void> {
  try {
    apply(await window.api.mailpitState())
  } catch (err) {
    error.value = humanize(err)
  }
}

async function run(task: () => Promise<MailpitState>, message: string): Promise<void> {
  error.value = ''
  busy.value = true
  try {
    apply(await task())
    emit('toast', message, 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await load()
  } finally {
    busy.value = false
  }
}

function install(): void {
  void run(() => window.api.mailpitInstall(), 'Mailpit 已安装')
}

function start(): void {
  void run(() => window.api.mailpitStart(), 'Mailpit 已启动')
}

function stop(): void {
  void run(() => window.api.mailpitStop(), 'Mailpit 已停止')
}

async function savePorts(): Promise<void> {
  const smtpPort = Number(smtpText.value.trim())
  const uiPort = Number(uiText.value.trim())
  await run(() => window.api.mailpitSetPorts(smtpPort, uiPort), '端口已保存')
}

function openWeb(): void {
  if (state.value) void window.api.openUrl(state.value.url)
}

onMounted(() => void load())
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="head">
        <div>
          <h2>本地邮件 Mailpit</h2>
          <p>SMTP 收信 + Web 查看界面，用于本地调试发信</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <p v-if="error" class="error">{{ error }}</p>

      <div class="row">
        <span class="label">状态</span>
        <span class="value" :class="{ on: state?.running }">{{ statusLabel }}</span>
        <span v-if="state?.pid" class="muted">PID {{ state.pid }}</span>
        <span v-if="state?.version" class="muted">{{ state.version }}</span>
      </div>

      <div class="row">
        <span class="label">Web 地址</span>
        <code class="url">{{ state?.url || '—' }}</code>
        <button class="ghost tiny" :disabled="!state?.running" @click="openWeb">打开</button>
      </div>

      <div class="row ports">
        <span class="label">端口</span>
        <label>SMTP <input v-model="smtpText" :disabled="busy || state?.running" /></label>
        <label>Web <input v-model="uiText" :disabled="busy || state?.running" /></label>
        <button class="ghost tiny" :disabled="busy || state?.running" @click="savePorts">保存</button>
      </div>

      <div class="actions">
        <button v-if="!state?.installed" :disabled="busy" @click="install">
          {{ busy ? '处理中…' : '下载安装 Mailpit' }}
        </button>
        <template v-else>
          <button v-if="!state.running" :disabled="busy" @click="start">
            {{ busy ? '处理中…' : '启动' }}
          </button>
          <button v-else class="danger" :disabled="busy" @click="stop">停止</button>
        </template>
      </div>

      <div class="hint">
        <p>PHP 项目把邮件服务器指向 <code>127.0.0.1:{{ state?.smtpPort ?? 1025 }}</code> 即可，无需认证与加密。</p>
        <p>Laravel：<code>MAIL_HOST=127.0.0.1</code>、<code>MAIL_PORT={{ state?.smtpPort ?? 1025 }}</code>；ThinkPHP 在邮件配置里填同样的地址。</p>
        <p>邮件只在内存中保留，Mailpit 退出后清空；日志见 <code>logs/mailpit.log</code>。</p>
      </div>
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

.row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 0;
  font-size: 12px;
  border-bottom: 1px dashed var(--line);
}

.label {
  min-width: 66px;
  color: var(--muted);
}

.value {
  color: var(--muted);
}

.value.on {
  color: var(--accent);
}

.muted {
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.url {
  font-size: 12px;
  color: var(--code-text);
}

.ports label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--muted);
}

.ports input {
  width: 74px;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}

.hint {
  margin-top: 12px;
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.6;
}

.hint p {
  margin: 4px 0;
}

code {
  color: var(--code-text);
}
</style>
