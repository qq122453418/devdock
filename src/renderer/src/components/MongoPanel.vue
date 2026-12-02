<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { MongoCollectionInfo, MongoOverview } from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string): void
}>()

const overview = ref<MongoOverview | null>(null)
const busy = ref(false)
const error = ref('')

const databases = ref<string[]>([])
const currentDb = ref('')
const collections = ref<MongoCollectionInfo[]>([])
const currentCollection = ref('')

const filterText = ref('')
const limit = ref(20)
const documents = ref<string[]>([])
const truncated = ref(false)

const ready = computed(() => Boolean(overview.value?.installed && overview.value?.running))
const statusText = computed(() => {
  if (!overview.value) return '正在读取 MongoDB 状态…'
  if (!overview.value.installed) return 'MongoDB 尚未安装，请先在主界面下载'
  if (!overview.value.running) return 'MongoDB 未启动，请先在主界面启动'
  if (!overview.value.reachable) return '无法连接 MongoDB，请检查进程与端口'
  return `已连接 127.0.0.1:${overview.value.port} · MongoDB ${overview.value.version}`
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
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

async function loadOverview(): Promise<void> {
  const data = await load(() => window.api.mongoOverview())
  if (data) overview.value = data
}

async function loadDatabases(): Promise<void> {
  const list = await load(() => window.api.mongoDatabases())
  if (!list) return
  databases.value = list
  if (!list.includes(currentDb.value)) {
    currentDb.value = list[0] ?? ''
    collections.value = []
    currentCollection.value = ''
    documents.value = []
    truncated.value = false
  }
  if (currentDb.value) await loadCollections()
}

async function loadCollections(): Promise<void> {
  if (!currentDb.value) return
  const list = await load(() => window.api.mongoCollections(currentDb.value))
  collections.value = list ?? []
  if (!collections.value.some((item) => item.name === currentCollection.value)) {
    currentCollection.value = collections.value[0]?.name ?? ''
    documents.value = []
    truncated.value = false
  }
  if (currentCollection.value) await loadDocuments()
}

async function selectDb(name: string): Promise<void> {
  currentDb.value = name
  currentCollection.value = ''
  documents.value = []
  truncated.value = false
  await loadCollections()
}

async function selectCollection(name: string): Promise<void> {
  currentCollection.value = name
  filterText.value = ''
  await loadDocuments()
}

async function loadDocuments(): Promise<void> {
  if (!currentDb.value || !currentCollection.value) return
  const result = await load(() =>
    window.api.mongoDocuments(currentDb.value, currentCollection.value, limit.value)
  )
  if (!result) return
  documents.value = result.documents
  truncated.value = result.truncated
}

async function runQuery(): Promise<void> {
  if (!currentDb.value || !currentCollection.value) {
    error.value = '请先选择数据库和集合'
    return
  }
  const result = await load(() =>
    window.api.mongoQuery(currentDb.value, currentCollection.value, filterText.value, limit.value)
  )
  if (!result) return
  documents.value = result.documents
  truncated.value = result.truncated
  emit('toast', `返回 ${documents.value.length} 条文档`)
}

onMounted(async () => {
  await loadOverview()
  if (overview.value?.running) await loadDatabases()
})
</script>

<template>
  <div class="mongo-mask">
    <section class="mongo-panel">
      <header class="panel-head">
        <div>
          <h2>MongoDB 管理</h2>
          <span class="status" :class="{ ok: ready && overview?.reachable }">{{ statusText }}</span>
        </div>
        <div class="head-actions">
          <button class="ghost tiny" :disabled="busy" @click="loadOverview">刷新状态</button>
          <button class="ghost tiny" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div v-if="error" class="error-bar">{{ error }}</div>

      <div class="panel-body">
        <aside class="db-list">
          <div class="list-head">
            <span>数据库</span>
            <button class="ghost tiny" :disabled="!ready || busy" @click="loadDatabases">刷新</button>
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
          <p v-if="!databases.length" class="empty">{{ ready ? '暂无数据库' : '未连接' }}</p>
        </aside>

        <aside class="coll-list">
          <div class="list-head">
            <span>集合</span>
            <span class="muted">{{ currentDb || '未选择库' }}</span>
          </div>
          <button
            v-for="item in collections"
            :key="item.name"
            class="row"
            :class="{ active: currentCollection === item.name }"
            @click="selectCollection(item.name)"
          >
            <span>{{ item.name }}</span>
            <span class="count">{{ item.count }}</span>
          </button>
          <p v-if="!collections.length" class="empty">暂无集合</p>
        </aside>

        <section class="doc-area">
          <div class="query-bar">
            <input
              v-model="filterText"
              class="filter"
              placeholder='筛选条件，如 {"status":"ok"}；留空查全部'
              :disabled="!currentCollection"
              @keyup.enter="runQuery"
            />
            <select v-model.number="limit" :disabled="!currentCollection">
              <option :value="20">20 条</option>
              <option :value="50">50 条</option>
              <option :value="100">100 条</option>
            </select>
            <button class="primary tiny" :disabled="!currentCollection || busy" @click="runQuery">查询</button>
          </div>
          <div class="doc-body">
            <pre v-for="(doc, index) in documents" :key="index">{{ doc }}</pre>
            <p v-if="!documents.length" class="empty">
              {{ currentCollection ? '暂无文档' : '请选择左侧的数据库与集合' }}
            </p>
            <p v-if="truncated" class="muted">结果已截断，仅显示前 {{ limit }} 条</p>
          </div>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.mongo-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.7);
}

.mongo-panel {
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

.panel-body {
  flex: 1;
  min-height: 0;
  display: flex;
}

.db-list,
.coll-list {
  width: 220px;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  overflow: auto;
  padding: 10px;
  gap: 4px;
}

.coll-list {
  width: 240px;
}

.list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--muted);
  padding: 0 4px 6px;
}

.list-head .muted {
  font-size: 11px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  background: transparent;
  border: 1px solid transparent;
  color: var(--text);
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 8px;
  text-align: left;
}

.row.active {
  background: var(--panel-2);
  border-color: var(--line);
}

.row .count {
  font-size: 11px;
  color: var(--muted);
}

.doc-area {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.query-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--line);
}

.query-bar .filter {
  flex: 1;
  min-width: 120px;
}

.doc-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 14px 16px;
}

.doc-body pre {
  margin: 0 0 10px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.empty {
  color: var(--muted);
  font-size: 12px;
  padding: 12px 4px;
}

.muted {
  color: var(--muted);
  font-size: 12px;
}
</style>
