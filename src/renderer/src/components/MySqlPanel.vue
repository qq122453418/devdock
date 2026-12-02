<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { askConfirm } from './confirm'
import type {
  CreateAccountInput,
  MysqlAccount,
  MysqlLogs,
  MysqlOverview,
  MysqlQueryResult,
  MysqlTableData
} from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

type Tab = 'databases' | 'accounts' | 'sql' | 'logs'

const SYSTEM_DBS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

const tab = ref<Tab>('databases')
const overview = ref<MysqlOverview | null>(null)
const busy = ref(false)
const error = ref('')

const databases = ref<string[]>([])
const tables = ref<string[]>([])
const currentDb = ref('')
const currentTable = ref('')
const tableData = ref<MysqlTableData | null>(null)

const accounts = ref<MysqlAccount[]>([])
const showAccountForm = ref(false)
const accountForm = ref<CreateAccountInput>({
  user: '',
  host: 'localhost',
  password: '',
  database: '',
  readOnly: false
})

const sqlDatabase = ref('')
const sqlText = ref('SELECT VERSION();')
const sqlResult = ref<MysqlQueryResult | null>(null)
const sqlRan = ref(false)

const logs = ref<MysqlLogs>({ error: '', slow: '' })
const logTab = ref<'error' | 'slow'>('error')

const showPassword = ref(false)
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const clearPassword = ref(false)

const showCreateDb = ref(false)
const newDbName = ref('')

const userDatabases = computed(() => databases.value.filter((name) => !SYSTEM_DBS.has(name)))
const ready = computed(() => Boolean(overview.value?.installed && overview.value?.running))
const statusText = computed(() => {
  if (!overview.value) return '正在读取 MySQL 状态…'
  if (!overview.value.installed) return 'MySQL 尚未安装，请先在主界面下载'
  if (!overview.value.running) return 'MySQL 未启动，请先在主界面启动'
  if (!overview.value.reachable) return '无法使用当前 root 凭据连接，可尝试修改密码'
  return `已连接 127.0.0.1:${overview.value.port} · MySQL ${overview.value.version}`
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function toast(text: string): void {
  emit('toast', text, 'ok')
}

async function load<T>(task: () => Promise<T>): Promise<T | undefined> {
  error.value = ''
  busy.value = true
  try {
    return await task()
  } catch (err) {
    error.value = humanize(err)
    return undefined
  } finally {
    busy.value = false
  }
}

async function action(task: () => Promise<unknown>, success: string): Promise<boolean> {
  error.value = ''
  busy.value = true
  try {
    await task()
    toast(success)
    return true
  } catch (err) {
    error.value = humanize(err)
    return false
  } finally {
    busy.value = false
  }
}

async function loadOverview(): Promise<void> {
  const data = await load(() => window.api.mysqlOverview())
  if (data) overview.value = data
}

async function loadDatabases(): Promise<void> {
  const list = await load(() => window.api.mysqlDatabases())
  if (list) databases.value = list
}

async function loadAccounts(): Promise<void> {
  const list = await load(() => window.api.mysqlAccounts())
  if (list) accounts.value = list
}

async function loadLogs(): Promise<void> {
  const data = await load(() => window.api.mysqlLogs())
  if (data) logs.value = data
}

async function selectDb(name: string): Promise<void> {
  currentDb.value = name
  currentTable.value = ''
  tableData.value = null
  const list = await load(() => window.api.mysqlTables(name))
  tables.value = list ?? []
  if (!sqlDatabase.value) sqlDatabase.value = name
}

async function selectTable(name: string): Promise<void> {
  currentTable.value = name
  const data = await load(() => window.api.mysqlTable(currentDb.value, name))
  tableData.value = data ?? null
}

async function submitCreateDb(): Promise<void> {
  const name = newDbName.value.trim()
  if (!name) return
  const done = await action(() => window.api.mysqlCreateDatabase(name), `数据库 ${name} 已创建`)
  if (done) {
    showCreateDb.value = false
    newDbName.value = ''
    await loadDatabases()
  }
}

async function submitAccount(): Promise<void> {
  const input: CreateAccountInput = {
    user: accountForm.value.user.trim(),
    host: accountForm.value.host.trim() || 'localhost',
    password: accountForm.value.password,
    database: accountForm.value.database,
    readOnly: accountForm.value.readOnly
  }
  if (!input.user) {
    error.value = '用户名不能为空'
    return
  }
  const done = await action(() => window.api.mysqlCreateAccount(input), `账号 ${input.user} 已创建`)
  if (done) {
    showAccountForm.value = false
    accountForm.value = { user: '', host: 'localhost', password: '', database: '', readOnly: false }
    await loadAccounts()
  }
}

async function removeAccount(account: MysqlAccount): Promise<void> {
  if (!(await askConfirm(`删除账号 ${account.user}@${account.host}？`))) return
  const done = await action(
    () => window.api.mysqlDropAccount(account.user, account.host),
    '账号已删除'
  )
  if (done) await loadAccounts()
}

async function submitPassword(): Promise<void> {
  const clearing = clearPassword.value
  if (overview.value?.passwordSet && !currentPassword.value) {
    error.value = '请输入当前 root 密码'
    return
  }
  if (clearing && !(await askConfirm('确认清空 root 密码？清空后本机任何程序都可以用 root 无密码连接。', { danger: true, okText: '清空' }))) {
    return
  }
  if (!clearing) {
    if (!newPassword.value) {
      error.value = '新密码不能为空；如需清空密码请勾选「清空密码」'
      return
    }
    if (newPassword.value !== confirmPassword.value) {
      error.value = '两次输入的新密码不一致'
      return
    }
  }
  const done = await action(
    () => window.api.mysqlSetRootPassword(currentPassword.value, clearing ? '' : newPassword.value),
    clearing ? 'root 密码已清空' : 'root 密码已更新'
  )
  if (done) {
    showPassword.value = false
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
    clearPassword.value = false
    await loadOverview()
  }
}

async function runQuery(): Promise<void> {
  const result = await load(() => window.api.mysqlQuery(sqlText.value, sqlDatabase.value))
  if (result) {
    sqlResult.value = result
    sqlRan.value = true
  }
}

async function exportDatabases(list: string[]): Promise<void> {
  if (!list.length) {
    error.value = '没有可导出的数据库'
    return
  }
  const path = await load(() => window.api.mysqlExport(list))
  if (path) toast(`已导出到 ${path}`)
}

async function importFile(): Promise<void> {
  const file = await load(() => window.api.mysqlImport(currentDb.value))
  if (file) {
    toast(`已导入 ${file}`)
    await loadDatabases()
    if (currentTable.value) await selectTable(currentTable.value)
  }
}

function switchTab(next: Tab): void {
  tab.value = next
}

watch(tab, async (next) => {
  if (next === 'databases') {
    if (ready.value) await loadDatabases()
  } else if (next === 'accounts') {
    if (ready.value) await loadAccounts()
  } else if (next === 'logs') {
    await loadLogs()
  }
})

onMounted(async () => {
  await loadOverview()
  if (overview.value?.running) await loadDatabases()
})
</script>

<template>
  <div class="mysql-mask">
    <section class="mysql-panel">
      <header class="panel-head">
        <div>
          <h2>MySQL 管理</h2>
          <span class="status" :class="{ ok: ready && overview?.reachable }">{{ statusText }}</span>
        </div>
        <div class="head-actions">
          <button class="ghost tiny" :disabled="busy" @click="loadOverview">刷新状态</button>
          <button class="ghost tiny" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div class="panel-tools">
        <button :class="{ active: tab === 'databases' }" @click="switchTab('databases')">数据库</button>
        <button :class="{ active: tab === 'accounts' }" @click="switchTab('accounts')">账号</button>
        <button :class="{ active: tab === 'sql' }" @click="switchTab('sql')">SQL</button>
        <button :class="{ active: tab === 'logs' }" @click="switchTab('logs')">日志</button>
        <span class="spacer" />
        <span class="password-state">
          root 密码：{{ overview?.passwordSet ? '已设置' : '未设置' }}
          <button class="ghost tiny" :disabled="!ready" @click="showPassword = !showPassword">修改</button>
        </span>
      </div>

      <div v-if="error" class="error-bar">{{ error }}</div>

      <div v-if="showPassword" class="password-form">
        <label>
          当前密码
          <input v-model="currentPassword" type="password" :placeholder="overview?.passwordSet ? '输入当前 root 密码' : '首次设置留空'" />
        </label>
        <label>
          新密码
          <input v-model="newPassword" type="password" @input="clearPassword = false" />
        </label>
        <label>
          确认新密码
          <input v-model="confirmPassword" type="password" @input="clearPassword = false" />
        </label>
        <label class="inline">
          <input v-model="clearPassword" type="checkbox" />
          清空密码（需确认）
        </label>
        <button class="primary" :disabled="busy" @click="submitPassword">保存</button>
      </div>

      <div class="panel-body">
        <template v-if="tab === 'databases'">
          <aside class="db-list">
            <div class="list-head">
              <span>数据库</span>
              <div>
                <button class="ghost tiny" :disabled="!ready" @click="showCreateDb = !showCreateDb">新建</button>
                <button class="ghost tiny" :disabled="!ready" @click="loadDatabases">刷新</button>
              </div>
            </div>
            <div v-if="showCreateDb" class="inline-form">
              <input v-model="newDbName" placeholder="数据库名" @keyup.enter="submitCreateDb" />
              <button class="tiny primary" :disabled="busy" @click="submitCreateDb">创建</button>
            </div>
            <button
              v-for="name in databases"
              :key="name"
              class="row"
              :class="{ active: currentDb === name }"
              @click="selectDb(name)"
            >
              {{ name }}
            </button>
            <p v-if="!databases.length" class="empty">暂无数据库</p>
          </aside>

          <aside class="table-list">
            <div class="list-head">
              <span>表</span>
              <span class="muted">{{ currentDb || '未选择库' }}</span>
            </div>
            <button
              v-for="name in tables"
              :key="name"
              class="row"
              :class="{ active: currentTable === name }"
              @click="selectTable(name)"
            >
              {{ name }}
            </button>
            <p v-if="!tables.length" class="empty">{{ currentDb ? '暂无表' : '请选择左侧数据库' }}</p>
          </aside>

          <section class="table-view">
            <div v-if="!tableData" class="empty-box">选择表查看结构与数据</div>
            <template v-else>
              <div class="table-meta">
                <strong>{{ currentTable }}</strong>
                <span>{{ tableData.rows.length }} 行{{ tableData.truncated ? '（已截断）' : '' }}</span>
              </div>
              <div class="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th v-for="column in tableData.columns" :key="column.field">
                        {{ column.field }}
                        <em>{{ column.type }}</em>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, index) in tableData.rows" :key="index">
                      <td v-for="(value, cell) in row" :key="cell">{{ value }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </section>
        </template>

        <template v-else-if="tab === 'accounts'">
          <div class="full">
            <div class="list-head">
              <span>账号</span>
              <div>
                <button class="ghost tiny" :disabled="!ready" @click="showAccountForm = !showAccountForm">新建账号</button>
                <button class="ghost tiny" :disabled="!ready" @click="loadAccounts">刷新</button>
              </div>
            </div>
            <div v-if="showAccountForm" class="account-form">
              <input v-model="accountForm.user" placeholder="用户名" />
              <input v-model="accountForm.host" placeholder="主机（默认 localhost）" />
              <input v-model="accountForm.password" type="password" placeholder="密码" />
              <select v-model="accountForm.database">
                <option value="">全局权限（*.*）</option>
                <option v-for="name in userDatabases" :key="name" :value="name">{{ name }}</option>
              </select>
              <label class="inline">
                <input v-model="accountForm.readOnly" type="checkbox" />
                只读（仅 SELECT）
              </label>
              <button class="primary tiny" :disabled="busy" @click="submitAccount">创建</button>
            </div>
            <table class="account-table">
              <thead>
                <tr><th>用户</th><th>主机</th><th>操作</th></tr>
              </thead>
              <tbody>
                <tr v-for="account in accounts" :key="`${account.user}@${account.host}`">
                  <td>{{ account.user }}</td>
                  <td>{{ account.host }}</td>
                  <td>
                    <button class="danger tiny" :disabled="busy" @click="removeAccount(account)">删除</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <template v-else-if="tab === 'sql'">
          <div class="full sql-tab">
            <div class="sql-tools">
              <select v-model="sqlDatabase">
                <option value="">不指定数据库</option>
                <option v-for="name in databases" :key="name" :value="name">{{ name }}</option>
              </select>
              <button class="primary tiny" :disabled="!ready || busy" @click="runQuery">执行</button>
              <button class="ghost tiny" @click="sqlText = ''">清空</button>
            </div>
            <textarea v-model="sqlText" spellcheck="false" />
            <div class="sql-result">
              <table v-if="sqlResult && sqlResult.columns.length">
                <thead>
                  <tr><th v-for="column in sqlResult.columns" :key="column">{{ column }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="(row, index) in sqlResult.rows" :key="index">
                    <td v-for="(value, cell) in row" :key="cell">{{ value }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-else-if="sqlRan" class="empty">执行成功（没有结果集）</p>
              <p v-else class="empty">执行结果会显示在这里</p>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="full logs-tab">
            <div class="sql-tools">
              <button :class="{ active: logTab === 'error' }" @click="logTab = 'error'">错误日志</button>
              <button :class="{ active: logTab === 'slow' }" @click="logTab = 'slow'">慢查询</button>
              <span class="spacer" />
              <button class="ghost tiny" @click="loadLogs">刷新</button>
            </div>
            <pre class="log-text">{{ (logTab === 'error' ? logs.error : logs.slow) || '暂无日志' }}</pre>
          </div>
        </template>
      </div>

      <footer class="panel-foot">
        <button class="ghost tiny" :disabled="!ready || !currentDb" @click="exportDatabases([currentDb])">
          导出当前库
        </button>
        <button class="ghost tiny" :disabled="!ready || !userDatabases.length" @click="exportDatabases(userDatabases)">
          导出全部用户库
        </button>
        <button class="ghost tiny" :disabled="!ready || busy" @click="importFile">
          导入 SQL{{ currentDb ? ` 到 ${currentDb}` : '' }}
        </button>
        <span class="spacer" />
        <span class="muted">导入/导出通过 MySQL 自带的 mysql / mysqldump 执行</span>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.mysql-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.7);
}

.mysql-panel {
  width: min(1180px, 94vw);
  height: 86vh;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--line);
}

.panel-head h2 {
  margin: 0 0 4px;
  font-size: 16px;
}

.status {
  font-size: 12px;
  color: var(--muted);
}

.status.ok {
  color: var(--accent);
}

.head-actions {
  display: flex;
  gap: 8px;
}

.panel-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--line);
}

.panel-tools button {
  background: transparent;
  border-color: transparent;
  color: var(--muted);
  font-size: 12px;
  padding: 5px 12px;
}

.panel-tools button.active {
  color: var(--text);
  background: var(--panel-2);
  border-color: var(--line);
}

.spacer {
  flex: 1;
}

.password-state {
  font-size: 12px;
  color: var(--muted);
  display: flex;
  align-items: center;
  gap: 8px;
}

.error-bar {
  margin: 10px 20px 0;
  padding: 8px 12px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
}

.password-form {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  padding: 12px 20px;
  border-bottom: 1px solid var(--line);
  background: var(--panel-2);
}

.password-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--muted);
}

.password-form label.inline {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}

.password-form input[type='password'] {
  width: 170px;
}

.panel-body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.db-list,
.table-list {
  width: 200px;
  flex: none;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  padding: 10px;
  gap: 4px;
  overflow-y: auto;
}

.list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 4px;
}

.list-head > div {
  display: flex;
  gap: 4px;
}

.row {
  text-align: left;
  background: transparent;
  border-color: transparent;
  color: var(--muted);
  font-size: 12.5px;
  padding: 6px 8px;
  border-radius: 6px;
}

.row.active {
  color: var(--text);
  background: var(--panel-2);
  border-color: var(--line);
}

.empty {
  color: var(--muted);
  font-size: 12px;
  padding: 8px;
}

.empty-box {
  flex: 1;
  display: grid;
  place-items: center;
  color: var(--muted);
  font-size: 12.5px;
}

.inline-form {
  display: flex;
  gap: 6px;
  margin-bottom: 6px;
}

.inline-form input {
  flex: 1;
  min-width: 0;
}

.table-view {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 16px;
  gap: 10px;
}

.table-meta {
  display: flex;
  align-items: baseline;
  gap: 12px;
  font-size: 13px;
}

.table-meta span {
  font-size: 11.5px;
  color: var(--muted);
}

.table-scroll {
  flex: 1;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
}

table {
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
}

th,
td {
  text-align: left;
  padding: 6px 10px;
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}

th {
  position: sticky;
  top: 0;
  background: var(--panel-2);
  color: var(--muted);
  font-weight: 500;
}

th em {
  display: block;
  font-style: normal;
  font-size: 10.5px;
  color: var(--subtle);
}

.full {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  padding: 12px 18px;
  gap: 10px;
  overflow: hidden;
}

.account-form {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px;
  border: 1px dashed var(--line);
  border-radius: 8px;
}

.account-form input {
  width: 150px;
}

.account-form select {
  width: 180px;
}

.inline {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}

.account-table {
  flex: 1;
  overflow: auto;
  display: block;
}

.sql-tab textarea {
  flex: 1;
  min-height: 120px;
  resize: none;
  background: var(--code-bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  color: var(--text);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 12px;
  padding: 10px;
  outline: none;
}

.sql-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sql-tools button.active {
  color: var(--text);
  background: var(--panel-2);
  border-color: var(--line);
}

.sql-result {
  flex: 1;
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
}

.logs-tab .log-text {
  flex: 1;
  margin: 0;
  padding: 12px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--code-bg);
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--code-text);
  white-space: pre-wrap;
  user-select: text;
}

.panel-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 20px;
  border-top: 1px solid var(--line);
}

.muted {
  color: var(--muted);
  font-size: 11.5px;
}

button.tiny {
  padding: 4px 10px;
  font-size: 12px;
}
</style>
