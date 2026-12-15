<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { askConfirm } from './confirm'
import { splitCommandLine } from '../../../shared/site-task'
import type { SiteTasksState, TaskScriptConfig, TaskScriptInput } from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'changed'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<SiteTasksState | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const formError = ref('')
const formOpen = ref(false)
const editingId = ref('')

const form = ref({
  name: '',
  runner: 'php' as 'php' | 'node',
  command: '',
  note: ''
})

const scripts = computed(() => state.value?.scripts ?? [])

/** 每个脚本被多少任务引用；被引用的脚本禁止删除 */
const references = computed(() => {
  const counts = new Map<string, number>()
  for (const task of state.value?.tasks ?? []) {
    if (!task.scriptId) continue
    counts.set(task.scriptId, (counts.get(task.scriptId) ?? 0) + 1)
  }
  return counts
})

function humanize(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function load(silent = false): Promise<void> {
  if (!silent) loading.value = true
  try {
    state.value = await window.api.tasksList()
    if (!silent) error.value = ''
  } catch (err) {
    error.value = humanize(err)
  } finally {
    if (!silent) loading.value = false
  }
}

function startNew(): void {
  editingId.value = ''
  form.value = { name: '', runner: 'php', command: '', note: '' }
  formError.value = ''
  formOpen.value = true
}

function startEdit(script: TaskScriptConfig): void {
  editingId.value = script.id
  form.value = {
    name: script.name,
    runner: script.runner,
    command: script.command,
    note: script.note
  }
  formError.value = ''
  formOpen.value = true
}

function closeForm(): void {
  formOpen.value = false
  formError.value = ''
}

async function submit(): Promise<void> {
  formError.value = ''
  const name = form.value.name.trim()
  const command = form.value.command.trim()
  if (!name) {
    formError.value = '请填写脚本名称'
    return
  }
  if (!command) {
    formError.value = `请填写传给 ${form.value.runner === 'node' ? 'node.exe' : 'php.exe'} 的参数`
    return
  }
  try {
    splitCommandLine(command)
  } catch (err) {
    formError.value = humanize(err)
    return
  }
  const input: TaskScriptInput = {
    id: editingId.value || undefined,
    name,
    runner: form.value.runner,
    command,
    note: form.value.note.trim()
  }
  busy.value = true
  try {
    state.value = await window.api.scriptSave(input)
    emit('toast', editingId.value ? '脚本已更新' : '脚本已保存', 'ok')
    emit('changed')
    closeForm()
  } catch (err) {
    const message = humanize(err)
    formError.value = message
    emit('toast', message, 'err')
  } finally {
    busy.value = false
  }
}

async function removeScript(script: TaskScriptConfig): Promise<void> {
  const used = references.value.get(script.id) ?? 0
  if (used > 0) {
    emit('toast', `脚本「${script.name}」被 ${used} 个任务引用，请先解除引用`, 'err')
    return
  }
  const ok = await askConfirm(`删除脚本「${script.name}」？`, {
    title: '删除脚本',
    okText: '删除',
    danger: true
  })
  if (!ok) return
  busy.value = true
  try {
    state.value = await window.api.scriptRemove(script.id)
    emit('toast', '脚本已删除', 'ok')
    emit('changed')
    if (editingId.value === script.id) closeForm()
  } catch (err) {
    const message = humanize(err)
    error.value = message
    emit('toast', message, 'err')
  } finally {
    busy.value = false
  }
}

onMounted(() => void load())
</script>

<template>
  <div class="scripts-mask">
    <section class="scripts-dialog">
      <header class="scripts-head">
        <div>
          <h3>脚本库</h3>
          <p class="scripts-hint">保存通用命令供站点任务复用；任务执行时读取脚本最新命令，可覆盖参数。</p>
        </div>
        <div class="scripts-head-actions">
          <button class="ghost tiny" @click="startNew">新建脚本</button>
          <button class="ghost tiny" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div class="scripts-body">
        <div v-if="error" class="scripts-error">{{ error }}</div>

        <table v-if="scripts.length" class="scripts-table">
          <thead>
            <tr>
              <th>脚本</th>
              <th>执行器</th>
              <th>命令</th>
              <th>引用</th>
              <th class="scripts-actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="script in scripts" :key="script.id">
              <td>
                <strong>{{ script.name }}</strong>
                <div v-if="script.note" class="scripts-sub">{{ script.note }}</div>
              </td>
              <td>{{ script.runner === 'node' ? 'Node' : 'PHP' }}</td>
              <td class="scripts-command" :title="script.command">{{ script.command }}</td>
              <td>{{ references.get(script.id) ?? 0 }} 个任务</td>
              <td class="scripts-actions">
                <button class="ghost tiny" :disabled="busy" @click="startEdit(script)">编辑</button>
                <button class="danger tiny" :disabled="busy" @click="removeScript(script)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else-if="!loading" class="scripts-empty">
          脚本库还是空的。把「artisan queue:work」「scripts/worker.js」这类通用命令存进来，多个任务的队列就能共用。
        </p>

        <form v-if="formOpen" class="scripts-form" @submit.prevent="submit">
          <h4>{{ editingId ? '编辑脚本' : '新建脚本' }}</h4>
          <div v-if="formError" class="scripts-error">{{ formError }}</div>
          <div class="scripts-grid">
            <label>
              脚本名称
              <input v-model="form.name" maxlength="40" placeholder="例如：Laravel 队列" />
            </label>
            <label>
              执行器
              <select v-model="form.runner">
                <option value="php">PHP</option>
                <option value="node">Node.js</option>
              </select>
            </label>
          </div>
          <label>
            {{ form.runner === 'node' ? '传给 node.exe 的参数' : '传给 php.exe 的参数' }}
            <input
              v-model="form.command"
              :placeholder="
                form.runner === 'node'
                  ? 'scripts/worker.js'
                  : 'artisan queue:work --tries=3'
              "
            />
            <span class="scripts-field-hint">
              不含可执行文件本身；不支持 shell 管道。引用它的任务命令留空时按这里的命令执行。
            </span>
          </label>
          <label>
            备注（可选）
            <input v-model="form.note" maxlength="200" placeholder="例如：本地开发常驻队列" />
          </label>
          <div class="scripts-form-actions">
            <button type="button" class="ghost tiny" @click="closeForm">取消</button>
            <button type="submit" class="primary" :disabled="busy">保存</button>
          </div>
        </form>
      </div>
    </section>
  </div>
</template>

<style scoped>
.scripts-mask {
  position: fixed;
  inset: 0;
  z-index: 48;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.72);
}

.scripts-dialog {
  width: min(860px, 92vw);
  max-height: 80vh;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.scripts-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--line);
}

.scripts-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
}

.scripts-hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}

.scripts-head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.scripts-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 14px 20px 20px;
}

.scripts-error {
  margin-bottom: 10px;
  padding: 8px 12px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
}

.scripts-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.scripts-table th,
.scripts-table td {
  padding: 8px 10px;
  text-align: left;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}

.scripts-table th {
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
}

.scripts-sub {
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--muted);
}

.scripts-command {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  word-break: break-all;
}

.scripts-actions-col {
  width: 120px;
}

.scripts-actions {
  display: flex;
  gap: 6px;
  white-space: nowrap;
}

.scripts-empty {
  margin: 8px 0;
  font-size: 12.5px;
  color: var(--muted);
}

.scripts-form {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--line);
  display: grid;
  gap: 10px;
}

.scripts-form h4 {
  margin: 0;
  font-size: 13px;
}

.scripts-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
}

.scripts-form label {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}

.scripts-form input,
.scripts-form select {
  padding: 7px 9px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
}

.scripts-field-hint {
  font-size: 11.5px;
  color: var(--muted);
  line-height: 1.5;
}

.scripts-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>