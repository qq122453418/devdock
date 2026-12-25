<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { renderChatMarkdown } from '../utils/markdown'
import type {
  AgentChatItem,
  AgentEvent,
  AgentToolView,
  AiAgentConfigPatch,
  AiAgentConfigState
} from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
}>()

interface ProviderPreset {
  key: string
  label: string
  baseUrl: string
  model: string
}

const PRESETS: ProviderPreset[] = [
  {
    key: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  {
    key: 'qwen',
    label: '通义千问（阿里云百炼）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus'
  },
  {
    key: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash'
  },
  {
    key: 'ollama',
    label: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b'
  },
  { key: 'custom', label: '自定义', baseUrl: '', model: '' }
]

const items = ref<AgentChatItem[]>([])
const busy = ref(false)
const loading = ref(true)
const loadError = ref('')
const sendError = ref('')
const input = ref('')
const sending = ref(false)
const settingsOpen = ref(false)
const config = ref<AiAgentConfigState>({ baseUrl: '', model: '', hasApiKey: false })
const presetKey = ref('deepseek')
const formBaseUrl = ref('')
const formModel = ref('')
const formApiKey = ref('')
const saving = ref(false)
const settingsError = ref('')
const body = ref<HTMLElement | null>(null)

let unsubscribe: (() => void) | undefined
let stickBottom = true

const configured = computed(() => Boolean(config.value.baseUrl && config.value.model))

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

function toolStatus(tool: AgentToolView): string {
  if (tool.status === 'running') return '执行中…'
  const timing = tool.durationMs !== undefined ? ` · ${formatMs(tool.durationMs)}` : ''
  if (tool.status === 'ok') return `完成${timing}`
  return `${tool.message}${timing}`
}

function stringifyArgs(args: unknown): string {
  try {
    const text = JSON.stringify(args ?? {}, null, 2)
    return text.length > 1200 ? `${text.slice(0, 1200)}…` : text
  } catch {
    return String(args)
  }
}

function upsertTool(item: AgentChatItem, tool: AgentToolView): void {
  const index = item.tools.findIndex((entry) => entry.id === tool.id)
  if (index >= 0) item.tools[index] = { ...tool }
  else item.tools.push({ ...tool })
}

function onScroll(): void {
  const el = body.value
  if (!el) return
  stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
}

function scrollToBottom(force = false): void {
  if (force) stickBottom = true
  if (!stickBottom) return
  void nextTick(() => {
    const el = body.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

function handleEvent(event: AgentEvent): void {
  if (event.type === 'delta') {
    const item = items.value.find((entry) => entry.id === event.itemId)
    if (item) item.text += event.text
    scrollToBottom()
    return
  }
  if (event.type === 'tool-start' || event.type === 'tool-end') {
    const item = items.value.find((entry) => entry.id === event.itemId)
    if (item) upsertTool(item, event.tool)
    scrollToBottom()
    return
  }
  const index = items.value.findIndex((entry) => entry.id === event.item.id)
  if (index >= 0) items.value[index] = event.item
  busy.value = false
  sending.value = false
  scrollToBottom()
}

function syncForm(): void {
  formBaseUrl.value = config.value.baseUrl
  formModel.value = config.value.model
  formApiKey.value = ''
  const matched = PRESETS.find(
    (preset) => preset.key !== 'custom' && preset.baseUrl === config.value.baseUrl
  )
  presetKey.value = matched ? matched.key : config.value.baseUrl ? 'custom' : 'deepseek'
}

function applyPreset(): void {
  const preset = PRESETS.find((entry) => entry.key === presetKey.value)
  if (preset && preset.key !== 'custom') {
    formBaseUrl.value = preset.baseUrl
    formModel.value = preset.model
  }
}

async function saveConfig(): Promise<void> {
  settingsError.value = ''
  if (!formBaseUrl.value.trim() || !formModel.value.trim()) {
    settingsError.value = 'Base URL 与模型不能为空'
    return
  }
  saving.value = true
  try {
    const patch: AiAgentConfigPatch = {
      baseUrl: formBaseUrl.value.trim(),
      model: formModel.value.trim()
    }
    if (formApiKey.value.trim()) patch.apiKey = formApiKey.value.trim()
    config.value = await window.api.aiAgentSetConfig(patch)
    formApiKey.value = ''
    settingsOpen.value = false
    syncForm()
  } catch (err) {
    settingsError.value = humanize(err)
  } finally {
    saving.value = false
  }
}

async function clearKey(): Promise<void> {
  settingsError.value = ''
  try {
    config.value = await window.api.aiAgentSetConfig({ clearApiKey: true })
  } catch (err) {
    settingsError.value = humanize(err)
  }
}

async function send(): Promise<void> {
  if (busy.value || sending.value) return
  const text = input.value.trim()
  if (!text) return
  sendError.value = ''
  if (!configured.value) {
    sendError.value = '请先在设置里配置模型端点（Base URL 与模型）。'
    settingsOpen.value = true
    return
  }
  sending.value = true
  try {
    const result = await window.api.aiAgentSend(text)
    const localById = new Map(items.value.map((entry) => [entry.id, entry]))
    items.value = result.items.map((fresh) => {
      const local = localById.get(fresh.id)
      if (!local) return fresh
      // 流式事件可能先于 invoke 返回到达，保留本地更完整的版本
      if (
        (!local.pending && fresh.pending) ||
        local.tools.length > fresh.tools.length ||
        local.text.length > fresh.text.length
      ) {
        return local
      }
      return fresh
    })
    busy.value = true
    input.value = ''
    scrollToBottom(true)
  } catch (err) {
    sendError.value = humanize(err)
    scrollToBottom(true)
  } finally {
    sending.value = false
  }
}

async function stop(): Promise<void> {
  try {
    const stopped = await window.api.aiAgentCancel()
    if (!stopped) busy.value = false
  } catch (err) {
    sendError.value = humanize(err)
  }
}

async function clear(): Promise<void> {
  try {
    const state = await window.api.aiAgentClear()
    items.value = state.items
    busy.value = false
    sending.value = false
    sendError.value = ''
  } catch (err) {
    sendError.value = humanize(err)
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  void send()
}

onMounted(async () => {
  unsubscribe = window.api.onAiAgentEvent(handleEvent)
  try {
    const [state, cfg] = await Promise.all([
      window.api.aiAgentState(),
      window.api.aiAgentGetConfig()
    ])
    items.value = state.items
    busy.value = state.busy
    config.value = cfg
    syncForm()
    if (!configured.value) settingsOpen.value = true
  } catch (err) {
    loadError.value = humanize(err)
  } finally {
    loading.value = false
    scrollToBottom(true)
  }
})

onBeforeUnmount(() => {
  unsubscribe?.()
})
</script>

<template>
  <aside class="drawer">
    <header class="drawer-head">
      <div class="title">
        <strong>AI 助手</strong>
        <span class="sub">{{ configured ? `${config.model} · 标准权限` : '未配置模型' }}</span>
      </div>
      <div class="head-actions">
        <button
          class="ghost tiny"
          :class="{ active: settingsOpen }"
          title="模型设置"
          @click="settingsOpen = !settingsOpen"
        >
          设置
        </button>
        <button class="ghost tiny" :disabled="(!items.length && !busy) || loading" @click="clear">
          清空
        </button>
        <button class="ghost tiny" @click="emit('close')">关闭</button>
      </div>
    </header>

    <section v-if="settingsOpen" class="settings">
      <label class="field">
        <span>模型服务</span>
        <select v-model="presetKey" @change="applyPreset">
          <option v-for="preset in PRESETS" :key="preset.key" :value="preset.key">
            {{ preset.label }}
          </option>
        </select>
      </label>
      <label class="field">
        <span>Base URL（OpenAI 兼容）</span>
        <input v-model="formBaseUrl" placeholder="https://api.deepseek.com/v1" spellcheck="false" />
      </label>
      <label class="field">
        <span>模型</span>
        <input v-model="formModel" placeholder="deepseek-chat" spellcheck="false" />
      </label>
      <label class="field">
        <span>API Key{{ config.hasApiKey ? '（已保存，留空保持不变）' : '' }}</span>
        <input
          v-model="formApiKey"
          type="password"
          placeholder="sk-..."
          autocomplete="off"
          spellcheck="false"
        />
      </label>
      <div class="settings-foot">
        <button v-if="config.hasApiKey" class="ghost tiny" :disabled="saving" @click="clearKey">
          清除密钥
        </button>
        <span class="grow"></span>
        <button class="primary tiny" :disabled="saving" @click="saveConfig">
          {{ saving ? '保存中…' : '保存' }}
        </button>
      </div>
      <p class="hint">
        密钥只保存在本机 <code>config/ai-agent.json</code>，界面不回声；助手固定 standard
        档，删除等危险操作仍会弹窗确认。
      </p>
      <p v-if="settingsError" class="msg-error">{{ settingsError }}</p>
    </section>

    <div ref="body" class="chat-body" @scroll="onScroll">
      <div v-if="loadError" class="banner err">{{ loadError }}</div>
      <div v-else-if="loading" class="empty">加载中…</div>
      <template v-else>
        <div v-if="!items.length" class="empty">
          <p>直接用中文说明要做什么，助手会调用 DevDock 命令完成操作。</p>
          <ul>
            <li>现在哪些服务在运行？</li>
            <li>帮我重启 PHP</li>
            <li>列出所有站点和端口</li>
          </ul>
          <p v-if="!configured" class="hint">还没有配置模型，请在右上角「设置」填写 OpenAI 兼容端点与密钥。</p>
          <p v-else class="hint">危险操作（删除站点 / 任务 / 版本等）仍会弹窗确认。</p>
        </div>

        <div v-for="item in items" :key="item.id" class="msg" :class="item.role">
          <div class="bubble">
            <details v-for="tool in item.tools" :key="tool.id" class="tool" :class="tool.status">
              <summary>
                <code>{{ tool.command }}</code>
                <span class="tool-state">{{ toolStatus(tool) }}</span>
              </summary>
              <pre>{{ stringifyArgs(tool.args) }}</pre>
            </details>
            <div
              v-if="item.role === 'assistant' && item.text"
              class="text md"
              v-html="renderChatMarkdown(item.text)"
            />
            <div v-else-if="item.role === 'user' && item.text" class="text">{{ item.text }}</div>
            <div v-else-if="item.role === 'assistant' && item.pending" class="thinking">
              思考中…
            </div>
            <div v-if="item.error" class="msg-error">{{ item.error }}</div>
          </div>
        </div>

        <div v-if="sendError" class="banner err">{{ sendError }}</div>
      </template>
    </div>

    <footer class="composer">
      <textarea
        v-model="input"
        rows="2"
        placeholder="描述你想做什么，Enter 发送，Shift+Enter 换行"
        :disabled="loading"
        @keydown="onKeydown"
      />
      <div class="composer-foot">
        <span class="hint">AI 可能出错；危险操作会弹窗确认。</span>
        <button v-if="busy" class="ghost tiny" @click="stop">停止</button>
        <button v-else class="primary tiny" :disabled="!input.trim() || sending" @click="send">
          发送
        </button>
      </div>
    </footer>
  </aside>
</template>

<style scoped>
.drawer {
  width: 400px;
  flex: none;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--line);
  background: var(--panel);
}

.drawer-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}

.title {
  display: flex;
  flex-direction: column;
  line-height: 1.3;
  min-width: 0;
}

.title strong {
  font-size: 13px;
}

.title .sub {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.head-actions {
  display: flex;
  gap: 6px;
  flex: none;
}

button.tiny {
  padding: 4px 9px;
  font-size: 12px;
}

button.tiny.active {
  border-color: var(--accent-dim);
  color: var(--accent);
}

.settings {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}

.field input,
.field select {
  width: 100%;
  font-size: 12.5px;
  padding: 6px 8px;
}

.settings-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
}

.grow {
  flex: 1;
}

.hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: var(--muted);
}

.hint code {
  color: var(--code-text);
  background: var(--code-bg);
  border-radius: 4px;
  padding: 1px 4px;
  font-size: 11px;
}

.chat-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty {
  margin: auto 0;
  padding: 8px 4px;
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--muted);
  user-select: text;
}

.empty p {
  margin: 0 0 8px;
}

.empty ul {
  margin: 0 0 10px;
  padding-left: 18px;
}

.msg {
  display: flex;
}

.msg.user {
  justify-content: flex-end;
}

.bubble {
  max-width: 92%;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel-2);
}

.msg.user .bubble {
  background: var(--accent-dim);
  border-color: transparent;
  color: #eafff6;
}

.text {
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
  user-select: text;
}

.text.md {
  white-space: normal;
}

.text.md :deep(p),
.text.md :deep(ul),
.text.md :deep(ol),
.text.md :deep(blockquote),
.text.md :deep(pre),
.text.md :deep(table) {
  margin: 0 0 6px;
}

.text.md :deep(:last-child) {
  margin-bottom: 0;
}

.text.md :deep(h1),
.text.md :deep(h2),
.text.md :deep(h3),
.text.md :deep(h4),
.text.md :deep(h5),
.text.md :deep(h6) {
  margin: 10px 0 5px;
  font-weight: 600;
  line-height: 1.4;
}

.text.md :deep(h1) {
  font-size: 15px;
}

.text.md :deep(h2) {
  font-size: 14px;
}

.text.md :deep(h3) {
  font-size: 13.5px;
}

.text.md :deep(h4),
.text.md :deep(h5),
.text.md :deep(h6) {
  font-size: 13px;
}

.text.md :deep(ul),
.text.md :deep(ol) {
  padding-left: 18px;
}

.text.md :deep(li) {
  margin: 2px 0;
}

.text.md :deep(code) {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--code-text);
}

.text.md :deep(pre) {
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--code-bg);
  overflow-x: auto;
}

.text.md :deep(pre code) {
  padding: 0;
  background: transparent;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre;
}

.text.md :deep(blockquote) {
  padding: 2px 0 2px 9px;
  border-left: 2px solid var(--line);
  color: var(--muted);
}

.text.md :deep(a) {
  color: var(--accent);
  text-decoration: underline;
}

.text.md :deep(hr) {
  margin: 8px 0;
  border: 0;
  border-top: 1px solid var(--line);
}

.text.md :deep(table) {
  display: block;
  max-width: 100%;
  overflow-x: auto;
  border-collapse: collapse;
  font-size: 12px;
}

.text.md :deep(th),
.text.md :deep(td) {
  padding: 4px 7px;
  border: 1px solid var(--line);
  text-align: left;
  vertical-align: top;
}

.text.md :deep(th) {
  background: var(--code-bg);
  font-weight: 600;
}

.thinking {
  font-size: 12px;
  color: var(--muted);
}

.tool {
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--code-bg);
  font-size: 11.5px;
  overflow: hidden;
}

.tool summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  cursor: pointer;
  list-style: none;
  user-select: none;
}

.tool summary::-webkit-details-marker {
  display: none;
}

.tool summary code {
  color: var(--code-text);
  font-family: 'Cascadia Mono', Consolas, monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tool-state {
  flex: none;
  color: var(--muted);
}

.tool.ok .tool-state {
  color: var(--accent);
}

.tool.error .tool-state {
  color: var(--danger);
}

.tool pre {
  margin: 0;
  padding: 6px 8px 8px;
  border-top: 1px solid var(--line);
  color: var(--code-text);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}

.msg-error {
  font-size: 12px;
  line-height: 1.5;
  color: var(--error-text);
  user-select: text;
}

.banner {
  padding: 7px 9px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  user-select: text;
}

.banner.err {
  color: var(--error-text);
  background: var(--error-bg);
  border: 1px solid var(--error-border);
}

.composer {
  flex: none;
  padding: 10px 14px 12px;
  border-top: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  gap: 7px;
  background: var(--panel-2);
}

.composer textarea {
  width: 100%;
  resize: none;
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text);
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 7px 9px;
  outline: none;
  user-select: text;
}

.composer textarea:focus {
  border-color: var(--accent-dim);
}

.composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
</style>
