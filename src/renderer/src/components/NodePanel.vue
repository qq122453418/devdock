<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { askConfirm } from './confirm'
import type { NodeDownloadProgress, NodeState } from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const REGISTRIES = [
  { label: 'npm 官方', value: 'https://registry.npmjs.org/' },
  { label: '淘宝镜像', value: 'https://registry.npmmirror.com/' },
  { label: '腾讯云', value: 'https://mirrors.cloud.tencent.com/npm/' },
  { label: '华为云', value: 'https://repo.huaweicloud.com/repository/npm/' }
]

const state = ref<NodeState | null>(null)
const busy = ref(false)
const error = ref('')
const manualVersion = ref('')
const registryInput = ref('')
const progress = ref<NodeDownloadProgress | null>(null)
let unsubscribe: (() => void) | null = null

const downloading = computed(() => Boolean(progress.value && !progress.value.done))
const registryPreset = computed(() => {
  const value = state.value?.registry ?? ''
  return REGISTRIES.some((item) => item.value === value) ? value : '__custom__'
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

async function load(): Promise<void> {
  try {
    state.value = await window.api.nodeState()
    registryInput.value = state.value.registry
  } catch (err) {
    error.value = humanize(err)
  }
}

async function run(task: () => Promise<NodeState>, success: string): Promise<void> {
  error.value = ''
  busy.value = true
  try {
    state.value = await task()
    registryInput.value = state.value.registry
    emit('toast', success, 'ok')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

async function refreshCatalog(): Promise<void> {
  await run(() => window.api.nodeRefreshCatalog(), '在线版本已更新')
}

async function install(version: string): Promise<void> {
  const target = version.trim()
  if (!target) {
    error.value = '请输入要安装的 Node 版本，例如 22.12.0'
    return
  }
  error.value = ''
  busy.value = true
  progress.value = { version: target, received: 0, total: 0, percent: 0, done: false }
  try {
    state.value = await window.api.nodeDownload(target)
    registryInput.value = state.value.registry
    manualVersion.value = ''
    emit('toast', `Node ${target} 安装完成`, 'ok')
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
    progress.value = null
  }
}

async function cancel(): Promise<void> {
  try {
    await window.api.nodeCancel()
    emit('toast', '已取消下载', 'ok')
  } catch (err) {
    error.value = humanize(err)
  }
}

async function remove(version: string): Promise<void> {
  if (!(await askConfirm(`删除 Node ${version}？版本目录与其中的 npm 全局包会一起删除。`, { danger: true, okText: '删除' }))) {
    return
  }
  await run(() => window.api.nodeRemove(version), `Node ${version} 已删除`)
}

async function setDefault(version: string): Promise<void> {
  await run(() => window.api.nodeSetDefault(version), `默认 Node 已切换为 ${version}`)
}

async function toggleGlobal(event: Event): Promise<void> {
  const enabled = (event.target as HTMLInputElement).checked
  await run(() => window.api.nodeSetGlobal(enabled), enabled ? 'Node 全局命令已开启' : 'Node 全局命令已关闭')
}

async function saveRegistry(): Promise<void> {
  await run(() => window.api.nodeSetRegistry(registryInput.value.trim()), 'npm 镜像已保存')
}

async function importZip(): Promise<void> {
  await run(() => window.api.nodeImportZip(), 'Node 安装包已导入')
}

async function openDir(version?: string): Promise<void> {
  try {
    await window.api.nodeOpenDir(version)
  } catch (err) {
    error.value = humanize(err)
  }
}

onMounted(async () => {
  await load()
  unsubscribe = window.api.onNodeDownload((update) => {
    progress.value = update
    if (update.done && !update.error) void load()
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
})
</script>

<template>
  <div class="node-mask">
    <section class="node-panel">
      <header class="panel-head">
        <div>
          <h2>Node.js 管理</h2>
          <span class="hint">下载官方 Windows x64 版本，通过 DevDock 切换默认版本</span>
        </div>
        <div class="head-actions">
          <button class="ghost tiny" :disabled="busy" @click="load">刷新</button>
          <button class="ghost tiny" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div v-if="error" class="error-bar">{{ error }}</div>

      <div class="panel-body">
        <section class="block">
          <div class="row-between">
            <div class="summary">
              <span>默认版本</span>
              <strong>{{ state?.active || '未安装' }}</strong>
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                :checked="Boolean(state?.command.enabled)"
                :disabled="busy || !state?.command.available"
                @change="toggleGlobal"
              />
              全局命令（{{ state?.command.available ? '可用' : '需先安装' }}）
            </label>
          </div>
          <p class="hint">
            入口 <code>{{ state?.command.entry || 'bin/node' }}</code> →
            <code>{{ state?.command.target || '（未指向）' }}</code>
          </p>
          <p v-if="state?.command.systemConflicts?.length" class="warn">
            系统 PATH 中存在 Node：{{ state.command.systemConflicts.join('、') }}。Windows 先加载系统 PATH，
            DevDock 的用户入口无法覆盖；请从「系统环境变量」移除该目录（需管理员）后重新打开终端，或关闭全局命令继续用 nvm。
          </p>
          <p v-else-if="state?.command.conflicts.length" class="warn">
            用户 PATH 中还有 Node：{{ state.command.conflicts.join('、') }}。DevDock 入口已排在用户 PATH 最前，
            但已经在运行的终端需要重新打开才会生效。
          </p>
        </section>

        <section class="block">
          <div class="block-head">
            <h3>已安装版本</h3>
            <button class="ghost tiny" :disabled="busy" @click="importZip">导入本地 zip</button>
          </div>
          <p v-if="!state?.versions.length" class="hint">还没有安装 Node，可从下方在线版本或手动输入版本号安装。</p>
          <table v-else class="version-table">
            <thead>
              <tr>
                <th>版本</th>
                <th>类型</th>
                <th>默认</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in state.versions" :key="item.version">
                <td>{{ item.version }}</td>
                <td>{{ item.lts ? `LTS · ${item.lts}` : 'Current' }}</td>
                <td>{{ item.active ? '当前默认' : '' }}</td>
                <td class="actions">
                  <button v-if="!item.active" class="ghost tiny" :disabled="busy" @click="setDefault(item.version)">
                    设为默认
                  </button>
                  <button class="ghost tiny" @click="openDir(item.version)">目录</button>
                  <button class="danger tiny" :disabled="busy" @click="remove(item.version)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </section>

        <section class="block">
          <div class="block-head">
            <h3>在线版本</h3>
            <button class="ghost tiny" :disabled="busy || downloading" @click="refreshCatalog">获取在线版本</button>
          </div>
          <p class="hint">
            官方目录保留最新 LTS 与最新两个版本；获取失败时保留上次缓存。
            <span v-if="state?.catalogFetchedAt">上次获取：{{ new Date(state.catalogFetchedAt).toLocaleString('zh-CN') }}</span>
          </p>
          <div class="chips">
            <button
              v-for="item in state?.catalog ?? []"
              :key="item.version"
              class="chip"
              :disabled="busy || downloading"
              @click="install(item.version)"
            >
              {{ item.version }}
              <span>{{ item.lts ? `LTS ${item.lts}` : 'Current' }}</span>
            </button>
            <span v-if="!state?.catalog.length" class="hint">还没有在线目录，点「获取在线版本」。</span>
          </div>
          <div class="manual">
            <input v-model="manualVersion" placeholder="手动输入版本，例如 22.12.0" :disabled="busy || downloading" />
            <button class="primary tiny" :disabled="busy || downloading" @click="install(manualVersion)">下载安装</button>
          </div>
          <div v-if="progress" class="progress">
            <div class="progress-head">
              <span>Node {{ progress.version }} · {{ progress.done ? (progress.error ? '失败' : '完成') : '下载中' }}</span>
              <span>{{ progress.percent }}%</span>
            </div>
            <div class="bar"><i :style="{ width: `${progress.percent}%` }" /></div>
            <div class="progress-foot">
              <span>{{ progress.error || `${progress.received} / ${progress.total || '?'} 字节` }}</span>
              <button v-if="!progress.done" class="danger tiny" @click="cancel">取消</button>
            </div>
          </div>
        </section>

        <section class="block">
          <div class="block-head">
            <h3>npm 镜像</h3>
            <span class="hint">{{ state?.registryFile }}</span>
          </div>
          <div class="registry-row">
            <select
              :value="registryPreset"
              :disabled="busy"
              @change="
                (event) => {
                  const value = (event.target as HTMLSelectElement).value
                  registryInput = value === '__custom__' ? registryInput : value
                }
              "
            >
              <option v-for="item in REGISTRIES" :key="item.value" :value="item.value">{{ item.label }}</option>
              <option value="__custom__">自定义</option>
            </select>
            <input v-model="registryInput" placeholder="https://registry.npmmirror.com/" :disabled="busy" />
            <button class="primary tiny" :disabled="busy" @click="saveRegistry">保存</button>
          </div>
          <p class="hint">写入 <code>%USERPROFILE%\.npmrc</code> 的 registry 行，其他配置保留；首次修改前备份到 <code>config/npmrc.bak-*</code>。</p>
          <p class="hint">当前：<code>{{ state?.registry || 'npm 官方默认' }}</code></p>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.node-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}

.node-panel {
  width: min(980px, 94vw);
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 12px;
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
}

.panel-head h2 {
  margin: 0 0 4px;
  font-size: 16px;
}

.panel-head .hint {
  color: var(--muted);
  font-size: 12px;
}

.head-actions {
  display: flex;
  gap: 8px;
}

.panel-body {
  padding: 16px 20px 22px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.block {
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 14px 16px;
  background: var(--panel-2);
}

.block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 8px;
}

.block-head h3 {
  margin: 0;
  font-size: 14px;
}

.row-between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.summary {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.summary span {
  color: var(--muted);
  font-size: 12px;
}

.toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

.hint {
  color: var(--muted);
  font-size: 12px;
  margin: 6px 0 0;
  line-height: 1.6;
}

.warn {
  margin: 8px 0 0;
  padding: 8px 10px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 12px;
}

.version-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.version-table th,
.version-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
}

.version-table th {
  color: var(--muted);
  font-weight: 500;
}

.version-table .actions {
  display: flex;
  gap: 6px;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.chip {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
  cursor: pointer;
}

.chip span {
  color: var(--muted);
  font-size: 11px;
}

.manual {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}

.manual input,
.registry-row input {
  flex: 1;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
}

.registry-row {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.registry-row select {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel);
  color: var(--text);
}

.progress {
  margin-top: 12px;
}

.progress-head,
.progress-foot {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 12px;
  color: var(--muted);
}

.bar {
  height: 6px;
  margin: 6px 0;
  border-radius: 999px;
  background: var(--line);
  overflow: hidden;
}

.bar i {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s;
}

.error-bar {
  margin: 0 20px;
  margin-top: 12px;
  padding: 8px 12px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 13px;
}

.ghost,
.primary,
.danger {
  border: 1px solid var(--line);
  background: var(--panel);
  color: var(--text);
  border-radius: 8px;
  padding: 6px 10px;
  cursor: pointer;
}

.primary {
  border-color: var(--accent-dim);
  background: var(--accent-dim);
  color: #04120c;
}

.danger {
  border-color: var(--error-border);
  color: var(--error-text);
}

.tiny {
  font-size: 12px;
}

button:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

code {
  color: var(--code-text);
  background: var(--code-bg);
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 11px;
}
</style>
