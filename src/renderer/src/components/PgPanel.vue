<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { PgOverview } from '../../../shared/types'

const props = defineProps<{ version: string }>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<PgOverview | null>(null)
const selected = ref('')
const sql = ref('SELECT version();')
const result = ref('')
const error = ref('')
const busy = ref(false)
const newName = ref('')

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^(?:Error|TypeError|RangeError|DOMException): /, '')
}

function apply(next: PgOverview): void {
  state.value = next
  selected.value = next.selected
}

async function load(): Promise<void> {
  error.value = ''
  try {
    apply(await window.api.pgOverview(props.version))
  } catch (err) {
    error.value = humanize(err)
  }
}

async function selectDb(db: string): Promise<void> {
  selected.value = db
  error.value = ''
  try {
    const tables = await window.api.pgTables(props.version, db)
    if (state.value) state.value = { ...state.value, selected: db, tables }
    result.value = ''
  } catch (err) {
    error.value = humanize(err)
  }
}

async function run(): Promise<void> {
  if (!selected.value) return
  error.value = ''
  result.value = ''
  busy.value = true
  try {
    result.value = await window.api.pgQuery(props.version, selected.value, sql.value)
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

async function createDatabase(): Promise<void> {
  const name = newName.value.trim()
  if (!name) return
  error.value = ''
  try {
    apply(await window.api.pgCreateDatabase(props.version, name))
    newName.value = ''
    emit('toast', `数据库 ${name} 已创建`, 'ok')
    await selectDb(name)
  } catch (err) {
    error.value = humanize(err)
    emit('toast', humanize(err), 'err')
  }
}

async function dropDatabase(): Promise<void> {
  if (!selected.value) return
  const name = selected.value
  error.value = ''
  try {
    apply(await window.api.pgDropDatabase(props.version, name))
    emit('toast', `数据库 ${name} 已删除`, 'ok')
    sql.value = ''
    result.value = ''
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
          <h2>PostgreSQL {{ version }}</h2>
          <p v-if="state">端口 {{ state.port }} · 用户 postgres · 本机 trust 认证</p>
          <p v-else>正在读取数据库…</p>
        </div>
        <button class="ghost" @click="emit('close')">关闭</button>
      </header>

      <p v-if="error" class="error">{{ error }}</p>

      <div v-if="state" class="db-row">
        <span class="label">数据库</span>
        <select :value="selected" @change="selectDb(($event.target as HTMLSelectElement).value)">
          <option v-for="db in state.databases" :key="db" :value="db">{{ db }}</option>
        </select>
        <input v-model="newName" placeholder="新库名" />
        <button class="ghost tiny" @click="createDatabase">新建</button>
        <button class="ghost tiny danger-icon" @click="dropDatabase">删除当前库</button>
      </div>

      <div v-if="state" class="tables">
        <span class="label">表</span>
        <div class="table-list">
          <span v-for="table in state.tables" :key="table" class="table-chip">{{ table }}</span>
          <span v-if="!state.tables.length" class="muted">public 模式下没有表</span>
        </div>
      </div>

      <div class="sql">
        <label class="label" for="pg-sql">SQL</label>
        <textarea id="pg-sql" v-model="sql" spellcheck="false" />
        <div class="sql-actions">
          <button :disabled="busy || !selected" @click="run">{{ busy ? '执行中…' : '执行' }}</button>
          <span class="muted">支持任意语句；结果按 psql 文本输出</span>
        </div>
      </div>

      <pre v-if="result" class="result">{{ result }}</pre>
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
  width: min(760px, 94vw);
  max-height: 86vh;
  overflow: auto;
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
  margin-bottom: 12px;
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
  white-space: pre-wrap;
  word-break: break-word;
}

.db-row,
.tables {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
}

.label {
  min-width: 52px;
  color: var(--muted);
}

.db-row select {
  min-width: 140px;
}

.db-row input {
  width: 120px;
}

.table-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.table-chip {
  padding: 2px 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  font-size: 11.5px;
  color: var(--code-text);
}

.muted {
  color: var(--muted);
  font-size: 11.5px;
}

.sql {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 14px;
}

.sql textarea {
  min-height: 110px;
  resize: vertical;
  font-family: var(--mono, Consolas, monospace);
  font-size: 12px;
  line-height: 1.5;
  padding: 8px 10px;
}

.sql-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.result {
  margin: 12px 0 0;
  max-height: 260px;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--code-bg);
  color: var(--code-text);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.danger-icon:hover:not(:disabled) {
  color: var(--error-text);
}
</style>
