<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type {
  AiPreset,
  AiState,
  AiTokenCreated,
  AiTokenInfo,
  AiTrustedMode,
  AiTrustedState,
  PreferencesState
} from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const PRESETS: { key: AiPreset; label: string; hint: string }[] = [
  { key: 'readonly', label: '只读', hint: '所有查询类命令，不改配置、不启停服务，也不能写站点任务' },
  {
    key: 'standard',
    label: '标准',
    hint: '服务 / 版本 / 站点 / 配置可写；站点任务只能查看，新增与运行需「完全信任」；危险操作仍需在窗口确认'
  },
  { key: 'trusted', label: '完全信任', hint: '全部命令（含站点任务的新增与运行）；危险操作免弹窗，但仍写审计日志' }
]

const state = ref<AiState | null>(null)
const pref = ref<PreferencesState | null>(null)
const loading = ref(true)
const error = ref('')
const creating = ref(false)
const name = ref('')
const preset = ref<AiPreset>('standard')
const days = ref(0)
const created = ref<AiTokenCreated | null>(null)
const revokeId = ref('')
const confirmAll = ref(false)
const trustBusy = ref('')
const portBusy = ref(false)

function trustOf(id: string): AiTrustedState {
  return state.value?.trusts[id] ?? { mode: 'off', until: null }
}

function trustLabel(id: string): string {
  const trust = trustOf(id)
  if (trust.mode === 'off') return '未开启'
  if (trust.mode === 'session') return '直到重启'
  const minutes = trust.until ? Math.max(1, Math.ceil((trust.until - Date.now()) / 60000)) : 0
  return `30 分钟（剩余约 ${minutes} 分钟）`
}

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

async function load(): Promise<void> {
  error.value = ''
  try {
    const [aiState, preferences] = await Promise.all([
      window.api.aiState(),
      window.api.preferences()
    ])
    state.value = aiState
    pref.value = preferences
  } catch (err) {
    error.value = humanize(err)
  } finally {
    loading.value = false
  }
}

async function saveControlPort(event: Event): Promise<void> {
  if (!pref.value) return
  const input = event.target as HTMLInputElement
  const port = Number(input.value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    error.value = '端口需为 1–65535 的整数'
    input.value = String(pref.value.controlPort)
    return
  }
  if (port === pref.value.controlPort) return
  error.value = ''
  portBusy.value = true
  try {
    pref.value = await window.api.updatePreferences({ controlPort: port })
    state.value = await window.api.aiState()
    const active = pref.value.controlPortActive
    if (active && active !== port) {
      emit('toast', `端口 ${port} 已被占用，本次实际使用 ${active}`, 'err')
    } else {
      emit('toast', `控制服务端口已切换为 ${port}`, 'ok')
    }
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
    await load()
  } finally {
    portBusy.value = false
  }
}

function presetLabel(value: AiPreset): string {
  return PRESETS.find((item) => item.key === value)?.label ?? value
}

function formatTime(value?: number): string {
  if (!value) return '长期有效'
  const date = new Date(value)
  const pad = (num: number): string => String(num).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function expiring(token: AiTokenInfo): boolean {
  return Boolean(token.expiresAt && token.expiresAt < Date.now())
}

async function create(): Promise<void> {
  error.value = ''
  if (!name.value.trim()) {
    error.value = '请填写客户端名称'
    return
  }
  creating.value = true
  try {
    const result = await window.api.aiCreateToken({
      name: name.value.trim(),
      preset: preset.value,
      expiresInDays: days.value
    })
    created.value = result
    await load()
    emit('toast', `已为「${result.info.name}」创建 token`, 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  } finally {
    creating.value = false
  }
}

async function revoke(id: string): Promise<void> {
  error.value = ''
  try {
    state.value = await window.api.aiRevokeToken(id)
    revokeId.value = ''
    emit('toast', 'token 已收回', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  }
}

async function revokeAll(): Promise<void> {
  error.value = ''
  try {
    state.value = await window.api.aiRevokeAllTokens()
    confirmAll.value = false
    created.value = null
    emit('toast', '已收回全部 AI token', 'ok')
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  }
}

async function setTrusted(id: string, mode: AiTrustedMode): Promise<void> {
  error.value = ''
  trustBusy.value = id
  try {
    state.value = await window.api.aiSetTrusted(id, mode)
    const tokenName = state.value.tokens.find((token) => token.id === id)?.name ?? '该 token'
    if (mode === 'off') {
      emit('toast', `已关闭「${tokenName}」的信任`, 'ok')
    } else {
      emit('toast', `已为「${tokenName}」开启${mode === '30m' ? ' 30 分钟' : '本次会话'}信任`, 'ok')
    }
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  } finally {
    trustBusy.value = ''
  }
}

async function copy(text: string, message: string): Promise<void> {
  try {
    await window.api.copyText(text)
    emit('toast', message, 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function closeCreated(): void {
  created.value = null
}

function copyMcp(): void {
  if (!created.value || !state.value?.mcpUrl) return
  const config = {
    mcpServers: {
      devdock: {
        type: 'http',
        url: state.value.mcpUrl,
        headers: { Authorization: `Bearer ${created.value.token}` }
      }
    }
  }
  void copy(JSON.stringify(config, null, 2), 'MCP 配置已复制')
}

onMounted(() => void load())
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="panel-head">
        <div>
          <h2>AI 接入</h2>
          <p>给 CLI / 脚本 / AI 客户端发放受限 token；危险操作会自动唤起窗口确认</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <div class="body">
        <div v-if="error" class="error">{{ error }}</div>
        <div v-if="loading" class="loading">加载中…</div>

        <template v-else-if="state">
          <section class="group">
            <h3>本地控制服务</h3>
            <p class="hint">
              只监听 <code>127.0.0.1</code>；本地 CLI 使用 <code>config/control.json</code> 里的 token，界面不显示。
            </p>
            <p class="hint">RPC：<code>{{ state.url || '未启动' }}</code></p>
            <p class="hint">MCP：<code>{{ state.mcpUrl || '未启动' }}</code></p>
            <label class="field port-field">
              <span>端口（1–65535）</span>
              <input
                type="number"
                min="1"
                max="65535"
                :value="pref?.controlPort"
                :disabled="portBusy"
                @change="saveControlPort"
              />
            </label>
            <p class="hint">
              修改后立即重启控制服务；当前实际端口：{{
                pref?.controlPortActive || '未启动'
              }}。端口被占用时会临时改用随机端口。
            </p>
          </section>

          <section class="group">
            <h3>已发放 token</h3>
            <p v-if="!state.tokens.length" class="hint">还没有发放 token。</p>
            <template v-else>
              <p class="hint">标准档 token 可单独开启信任，只影响该 token；30 分钟后自动恢复。</p>
              <div class="token-list">
                <div v-for="token in state.tokens" :key="token.id" class="token-row">
                  <div class="token-main">
                    <strong>{{ token.name }}</strong>
                    <span class="tag">{{ presetLabel(token.preset) }}</span>
                    <span class="tag ghost-tag">{{ token.prefix }}…</span>
                    <span v-if="expiring(token)" class="tag danger-tag">已过期</span>
                  </div>
                  <div class="token-meta">
                    创建 {{ formatTime(token.createdAt) }} · 到期 {{ formatTime(token.expiresAt) }}
                    <span v-if="token.lastUsedAt"> · 最近使用 {{ formatTime(token.lastUsedAt) }}</span>
                  </div>
                  <div v-if="token.preset === 'standard'" class="trust-row">
                    <span class="trust-text">信任：{{ trustLabel(token.id) }}</span>
                    <div class="segmented trust-segmented">
                      <button
                        :class="{ active: trustOf(token.id).mode === 'off' }"
                        :disabled="Boolean(trustBusy)"
                        @click="setTrusted(token.id, 'off')"
                      >
                        关闭
                      </button>
                      <button
                        :class="{ active: trustOf(token.id).mode === '30m' }"
                        :disabled="Boolean(trustBusy)"
                        @click="setTrusted(token.id, '30m')"
                      >
                        30 分钟
                      </button>
                      <button
                        :class="{ active: trustOf(token.id).mode === 'session' }"
                        :disabled="Boolean(trustBusy)"
                        @click="setTrusted(token.id, 'session')"
                      >
                        直到重启
                      </button>
                    </div>
                  </div>
                  <div v-else class="trust-row">
                    <span class="hint">
                      {{
                        token.preset === 'trusted'
                          ? '完全信任档位：危险操作始终免弹窗'
                          : '只读档位：没有危险操作'
                      }}
                    </span>
                  </div>
                  <div class="token-actions">
                    <template v-if="revokeId === token.id">
                      <button class="danger tiny" @click="revoke(token.id)">确认收回</button>
                      <button class="ghost tiny" @click="revokeId = ''">取消</button>
                    </template>
                    <button v-else class="ghost tiny" @click="revokeId = token.id">收回</button>
                  </div>
                </div>
              </div>
              <div class="end-row">
                <template v-if="confirmAll">
                  <span class="hint">确认收回全部 AI token？</span>
                  <button class="danger tiny" @click="revokeAll">确认全部收回</button>
                  <button class="ghost tiny" @click="confirmAll = false">取消</button>
                </template>
                <button
                  v-else
                  class="ghost tiny"
                  :disabled="!state.tokens.length"
                  @click="confirmAll = true"
                >
                  收回全部
                </button>
              </div>
            </template>
          </section>

          <section class="group">
            <h3>新建 token</h3>
            <div class="grid">
              <label class="field">
                <span>客户端名称</span>
                <input v-model="name" maxlength="40" placeholder="例如 trae / cursor" />
              </label>
              <label class="field">
                <span>档位</span>
                <select v-model="preset">
                  <option v-for="item in PRESETS" :key="item.key" :value="item.key">{{ item.label }}</option>
                </select>
              </label>
              <label class="field">
                <span>有效期</span>
                <select v-model.number="days">
                  <option :value="0">长期有效</option>
                  <option :value="1">1 天</option>
                  <option :value="7">7 天</option>
                  <option :value="30">30 天</option>
                </select>
              </label>
            </div>
            <p class="hint">{{ PRESETS.find((item) => item.key === preset)?.hint }}</p>
            <button class="primary" :disabled="creating" @click="create">
              {{ creating ? '创建中…' : '创建 token' }}
            </button>
          </section>
        </template>
      </div>
    </div>

    <div v-if="created" class="token-modal-mask">
      <div class="token-modal">
        <h2>「{{ created.info.name }}」的 token</h2>
        <p class="token-modal-sub">只显示一次；关闭后无法再查看明文。</p>
        <div class="token-modal-body">
          <code class="secret">{{ created.token }}</code>
          <p class="hint warn">请立即复制 token 或 MCP 配置；丢失只能收回后重新创建。</p>
        </div>
        <div class="token-modal-foot">
          <button class="ghost tiny" @click="copy(created.token, 'token 已复制')">复制 token</button>
          <button class="ghost tiny" @click="copyMcp">复制 MCP 配置</button>
          <button class="primary tiny" @click="closeCreated">我已保存，关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.66);
}

.panel {
  width: 780px;
  max-width: calc(100vw - 48px);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: 18px 20px 14px;
  border-bottom: 1px solid var(--line);
}

.panel-head h2 {
  margin: 0;
  font-size: 16px;
}

.panel-head p {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.body {
  padding: 16px 20px 20px;
  overflow-y: auto;
}

.group {
  margin-bottom: 18px;
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--panel-2);
}

.group h3 {
  margin: 0 0 10px;
  font-size: 13px;
}

.hint {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}

.hint.warn {
  color: var(--error-text);
}

.hint code {
  font-size: 11.5px;
  color: var(--code-text);
  user-select: text;
  word-break: break-all;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
}

.segmented {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
}

.segmented button {
  border: 0;
  border-radius: 0;
  padding: 5px 12px;
  font-size: 12px;
  background: transparent;
  color: var(--muted);
}

.segmented button.active {
  background: var(--accent-weak, rgba(87, 240, 171, 0.14));
  color: var(--text);
}

.trust-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--line);
}

.trust-text {
  font-size: 12px;
  color: var(--muted);
}

.trust-segmented button {
  padding: 3px 9px;
  font-size: 11.5px;
}

.trust-row .hint {
  margin: 0;
}

.token-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.token-row {
  position: relative;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--panel);
}

.token-main {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.token-meta {
  margin-top: 5px;
  font-size: 11.5px;
  color: var(--muted);
}

.tag {
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--line);
  font-size: 11px;
  color: var(--muted);
}

.ghost-tag {
  font-family: Consolas, monospace;
}

.danger-tag {
  border-color: #7a3037;
  color: var(--error-text);
}

.token-actions {
  position: absolute;
  top: 9px;
  right: 10px;
  display: flex;
  gap: 6px;
}

.end-row {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 10px;
}

.grid {
  display: grid;
  grid-template-columns: 1.4fr 1fr 1fr;
  gap: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
}

.field input,
.field select {
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--panel);
  color: var(--text);
  font-size: 12.5px;
}

.port-field {
  margin-top: 10px;
  max-width: 160px;
}

.primary {
  margin-top: 12px;
}

.token-modal-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  padding: 24px;
  background: rgba(6, 8, 12, 0.78);
}

.token-modal {
  width: 560px;
  max-width: calc(100vw - 48px);
  max-height: 80vh;
  overflow-y: auto;
  padding: 18px 20px;
  border: 1px solid #2b6b46;
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6);
}

.token-modal h2 {
  margin: 0;
  font-size: 15px;
}

.token-modal-sub {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--muted);
}

.token-modal-body {
  margin: 14px 0;
}

.token-modal .secret {
  background: var(--code-bg);
}

.token-modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.token-modal-foot .primary {
  margin-top: 0;
}

.secret {
  display: block;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  font-family: Consolas, monospace;
  font-size: 12px;
  color: var(--code-text);
  user-select: text;
  word-break: break-all;
}

.tiny {
  padding: 4px 10px;
  font-size: 12px;
}

.error {
  margin-bottom: 12px;
  padding: 9px 12px;
  border: 1px solid #7a3037;
  border-radius: 8px;
  background: #38191d;
  color: #ffc5c8;
  font-size: 12.5px;
}

.loading {
  color: var(--muted);
  font-size: 12.5px;
}
</style>
