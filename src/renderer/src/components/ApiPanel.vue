<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { askConfirm } from './confirm'
import ApiKeyValueEditor from './ApiKeyValueEditor.vue'
import CodeEditor from './CodeEditor.vue'
import type {
  ApiBody,
  ApiCollection,
  ApiEnvironment,
  ApiExample,
  ApiFolder,
  ApiKeyValue,
  ApiMethod,
  ApiNode,
  ApiRequest,
  ApiRunResult,
  ApiSendResult,
  ApiState,
  MockStatus
} from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const METHODS: ApiMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const BODY_MODES = [
  { value: 'none', label: '无' },
  { value: 'json', label: 'JSON' },
  { value: 'text', label: '文本' },
  { value: 'xml', label: 'XML' },
  { value: 'form-urlencoded', label: 'form-urlencoded' },
  { value: 'form-data', label: 'form-data' },
  { value: 'binary', label: '文件' }
] as const
const ASSERT_TYPES = ['status', 'json', 'header', 'text', 'time'] as const
const OPERATORS = ['eq', 'neq', 'contains', 'exists', 'lt', 'gt'] as const
const EXTRACT_TYPES = ['json', 'header', 'cookie'] as const

type EditorTab =
  | 'params'
  | 'headers'
  | 'body'
  | 'auth'
  | 'assert'
  | 'extract'
  | 'script'
  | 'desc'
  | 'settings'
type ResponseTab = 'body' | 'headers' | 'cookies' | 'console' | 'assert' | 'examples'

const state = ref<ApiState | null>(null)
const loading = ref(true)
const error = ref('')
const selected = ref({
  kind: 'collection' as 'collection' | 'folder' | 'request',
  collectionId: '',
  folderId: '',
  requestId: ''
})
const draftCollectionId = ref('')
const draftFolderId = ref('')
const draft = ref<ApiRequest>(emptyRequest('新建请求'))
const hasDraft = ref(false)
const snapshot = ref('')
const view = ref<'debug' | 'docs'>('docs')
const editorTab = ref<EditorTab>('params')
const responseTab = ref<ResponseTab>('body')
const result = ref<ApiSendResult | null>(null)
const sending = ref(false)
const running = ref(false)
const runResult = ref<ApiRunResult | null>(null)
const envId = ref('')
const search = ref('')
const expanded = ref<Record<string, boolean>>({})
const draggingCollection = ref('')
const collectionDrop = ref<{ id: string; after: boolean } | null>(null)
const draggingNode = ref<{ id: string; collectionId: string; parentId: string } | null>(null)
const nodeDrop = ref<{
  id: string
  collectionId: string
  parentId: string
  mode: 'before' | 'after' | 'inside'
} | null>(null)
const assertHelpOpen = ref(false)
const assertHelpPosition = ref({ left: 0, top: 0 })
let prefetchTimer: ReturnType<typeof setTimeout> | undefined

/** 打开面板后预热 Monaco，避免第一次点脚本页才加载 */
function prefetchEditors(): void {
  void import('../monaco/setup').catch(() => undefined)
}

function showAssertHelp(event: Event): void {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - 390))
  const top =
    rect.bottom + 230 > window.innerHeight ? Math.max(12, rect.top - 222) : rect.bottom + 8
  assertHelpPosition.value = { left, top }
  assertHelpOpen.value = true
}

function hideAssertHelp(): void {
  assertHelpOpen.value = false
}
const docs = ref('')
const docsLoading = ref(false)
const savedNotice = ref('')
const importOpen = ref(false)
const importMode = ref<'curl' | 'openapi'>('curl')
const importText = ref('')
const envOpen = ref(false)
const envTab = ref<'environments' | 'globals'>('environments')
const envDraft = ref<ApiEnvironment | null>(null)
const globalsDraft = ref<ApiKeyValue[]>([])
const cookieOpen = ref(false)
const meta = ref<{
  kind: 'collection' | 'folder'
  id: string
  name: string
  description: string
  variables: ApiKeyValue[]
  preScript: string
  postScript: string
} | null>(null)
const createDialog = ref<{ kind: 'collection' | 'folder' | 'request'; name: string } | null>(null)

const dirty = computed(() => hasDraft.value && JSON.stringify(draft.value) !== snapshot.value)

const filteredCollections = computed(() => {
  const list = state.value?.collections ?? []
  const keyword = search.value.trim().toLowerCase()
  if (!keyword) return list
  return list.filter((item) => item.name.toLowerCase().includes(keyword))
})

const selectedCollection = computed(
  () => state.value?.collections.find((item) => item.id === selected.value.collectionId) ?? null
)

const selectedFolder = computed(() => {
  if (!selectedFolderId.value) return null
  return findFolder(selectedCollection.value?.children ?? [], selectedFolderId.value)
})

const selectedFolderId = computed(() =>
  selected.value.kind === 'folder'
    ? selected.value.folderId
    : selected.value.kind === 'request'
      ? selected.value.folderId
      : ''
)

const activeCollection = computed(
  () => state.value?.collections.find((item) => item.id === draftCollectionId.value) ?? null
)

const contextLabel = computed(() => {
  if (!draftCollectionId.value) return '未选择集合'
  const parts = [activeCollection.value?.name ?? draftCollectionId.value]
  const folder = findFolder(activeCollection.value?.children ?? [], draftFolderId.value)
  if (folder) parts.push(folder.name)
  return parts.join(' / ')
})

interface TreeRow {
  kind: 'collection' | 'folder' | 'request'
  id: string
  name: string
  depth: number
  collectionId: string
  /** 目录自身的 id；请求行则为所在目录 id */
  folderId: string
  /** 所在父目录 id；集合根为 ''，用于同级拖动判断 */
  parentFolderId: string
  hasChildren: boolean
  method?: ApiMethod
}

const rows = computed<TreeRow[]>(() => {
  const output: TreeRow[] = []
  const walk = (collectionId: string, nodes: ApiNode[], depth: number, folderId: string): void => {
    for (const node of nodes) {
      if (node.type === 'folder') {
        output.push({
          kind: 'folder',
          id: node.folder.id,
          name: node.folder.name,
          depth,
          collectionId,
          folderId: node.folder.id,
          parentFolderId: folderId,
          hasChildren: node.folder.children.length > 0
        })
        if (expanded.value[node.folder.id] === true) {
          walk(collectionId, node.folder.children, depth + 1, node.folder.id)
        }
      } else {
        output.push({
          kind: 'request',
          id: node.request.id,
          name: node.request.name,
          depth,
          collectionId,
          folderId,
          parentFolderId: folderId,
          hasChildren: false,
          method: node.request.method
        })
      }
    }
  }
  for (const collection of filteredCollections.value) {
    output.push({
      kind: 'collection',
      id: collection.id,
      name: collection.name,
      depth: 0,
      collectionId: collection.id,
      folderId: '',
      parentFolderId: '',
      hasChildren: collection.children.length > 0
    })
    if (expanded.value[collection.id] !== false) {
      walk(collection.id, collection.children, 1, '')
    }
  }
  return output
})

const prettyBody = computed(() => {
  if (!result.value) return ''
  if (result.value.binary) return result.value.body
  const text = result.value.body
  if (/json/i.test(result.value.contentType) || /^\s*[[{]/.test(text)) {
    try {
      return JSON.stringify(JSON.parse(text), null, 2)
    } catch {
      return text
    }
  }
  return text
})

const imagePreview = computed(() => {
  if (!result.value || !/^image\//i.test(result.value.contentType)) return ''
  return `data:${result.value.contentType};base64,${result.value.body}`
})

const failedAssertions = computed(
  () => result.value?.assertions.filter((item) => !item.passed) ?? []
)


function uid(prefix: string): string {
  return `${prefix}_${Math.random().toString(16).slice(2, 10)}`
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function emptyBody(): ApiBody {
  return { mode: 'none', text: '', params: [], filePath: '' }
}

function emptyRequest(name = '新建请求'): ApiRequest {
  return {
    id: uid('req'),
    name,
    method: 'GET',
    url: '',
    params: [],
    headers: [],
    body: emptyBody(),
    auth: {
      type: 'none',
      token: '',
      username: '',
      password: '',
      key: '',
      value: '',
      in: 'header'
    },
    description: '',
    assertions: [],
    extract: [],
    examples: [],
    preScript: '',
    postScript: '',
    followRedirects: true,
    verifyTls: true,
    timeoutMs: 30000
  }
}

function emptyCollection(name: string): ApiCollection {
  return {
    id: uid('col'),
    name,
    description: '',
    variables: [],
    preScript: '',
    postScript: '',
    children: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
}

function emptyFolder(name: string): ApiFolder {
  return { id: uid('fd'), name, description: '', preScript: '', postScript: '', children: [] }
}

function emptyEnvironment(name: string): ApiEnvironment {
  return { id: uid('env'), name, variables: [] }
}

function findFolder(nodes: ApiNode[], id: string): ApiFolder | null {
  if (!id) return null
  for (const node of nodes) {
    if (node.type !== 'folder') continue
    if (node.folder.id === id) return node.folder
    const child = findFolder(node.folder.children, id)
    if (child) return child
  }
  return null
}

function findRequestLocation(
  collections: ApiCollection[],
  requestId: string
): { collectionId: string; folderId: string; request: ApiRequest } | null {
  const walk = (
    collectionId: string,
    nodes: ApiNode[],
    folderId: string
  ): { collectionId: string; folderId: string; request: ApiRequest } | null => {
    for (const node of nodes) {
      if (node.type === 'folder') {
        const found = walk(collectionId, node.folder.children, node.folder.id)
        if (found) return found
      } else if (node.request.id === requestId) {
        return { collectionId, folderId, request: node.request }
      }
    }
    return null
  }
  for (const collection of collections) {
    const found = walk(collection.id, collection.children, '')
    if (found) return found
  }
  return null
}

function isNodePresent(id: string): boolean {
  const found = findRequestLocation(state.value?.collections ?? [], id)
  if (found) return true
  const walk = (nodes: ApiNode[]): boolean =>
    nodes.some((node) =>
      node.type === 'folder' ? node.folder.id === id || walk(node.folder.children) : node.request.id === id
    )
  return (state.value?.collections ?? []).some(
    (collection) => collection.id === id || walk(collection.children)
  )
}

async function loadState(): Promise<void> {
  error.value = ''
  try {
    state.value = await window.api.apiState()
    if (!envId.value && state.value.environments.length) {
      envId.value = state.value.environments[0].id
    }
    if (envId.value && !state.value.environments.some((item) => item.id === envId.value)) {
      envId.value = state.value.environments[0]?.id ?? ''
    }
    if (selected.value.kind === 'collection' && !selected.value.collectionId && state.value.collections.length) {
      const first = state.value.collections[0]
      selected.value = { kind: 'collection', collectionId: first.id, folderId: '', requestId: '' }
      expanded.value[first.id] = true
      void loadDocs(first.id)
    }
  } catch (err) {
    error.value = humanize(err)
  } finally {
    loading.value = false
  }
}

async function loadDocs(collectionId: string): Promise<void> {
  if (!collectionId) {
    docs.value = ''
    return
  }
  docsLoading.value = true
  try {
    docs.value = (await window.api.apiDocs(collectionId)).markdown
  } catch (err) {
    docs.value = `> 文档加载失败：${humanize(err)}`
  } finally {
    docsLoading.value = false
  }
}

async function confirmDiscard(): Promise<boolean> {
  if (!dirty.value) return true
  const save = await askConfirm('当前请求有未保存的修改，是否先保存？', {
    title: '未保存的修改',
    okText: '保存并继续',
    cancelText: '放弃修改'
  })
  if (!save) return true
  return saveDraft(true)
}

function setDraft(request: ApiRequest, collectionId: string, folderId: string): void {
  prefetchEditors()
  draft.value = clone(request)
  draftCollectionId.value = collectionId
  draftFolderId.value = folderId
  snapshot.value = JSON.stringify(draft.value)
  hasDraft.value = true
  result.value = null
  runResult.value = null
  savedNotice.value = ''
}

async function openRequest(collectionId: string, folderId: string, request: ApiRequest): Promise<void> {
  if (!(await confirmDiscard())) return
  selected.value = { kind: 'request', collectionId, folderId, requestId: request.id }
  setDraft(request, collectionId, folderId)
  view.value = 'debug'
  editorTab.value = 'params'
}

async function openCollection(collection: ApiCollection): Promise<void> {
  if (!(await confirmDiscard())) return
  selected.value = { kind: 'collection', collectionId: collection.id, folderId: '', requestId: '' }
  expanded.value[collection.id] = true
  view.value = 'docs'
  await loadDocs(collection.id)
}

async function openFolder(collectionId: string, folder: ApiFolder): Promise<void> {
  if (!(await confirmDiscard())) return
  selected.value = { kind: 'folder', collectionId, folderId: folder.id, requestId: '' }
  expanded.value[folder.id] = true
  view.value = 'docs'
  await loadDocs(collectionId)
}

async function openHistory(request: ApiRequest): Promise<void> {
  if (!(await confirmDiscard())) return
  selected.value = {
    kind: 'request',
    collectionId: selected.value.collectionId,
    folderId: '',
    requestId: request.id
  }
  setDraft(request, selected.value.collectionId, '')
  snapshot.value = ''
  view.value = 'debug'
  emit('toast', '已载入历史请求，保存时请先选择集合', 'ok')
}

async function saveDraft(silent = false): Promise<boolean> {
  if (!draftCollectionId.value) {
    if (!silent) emit('toast', '请先在左侧选择集合', 'err')
    return false
  }
  try {
    state.value = await window.api.apiSaveRequest(
      draftCollectionId.value,
      clone(draft.value),
      draftFolderId.value || undefined
    )
    snapshot.value = JSON.stringify(draft.value)
    savedNotice.value = '已保存'
    setTimeout(() => {
      savedNotice.value = ''
    }, 1800)
    if (!silent) emit('toast', '请求已保存', 'ok')
    return true
  } catch (err) {
    emit('toast', humanize(err), 'err')
    return false
  }
}

async function send(): Promise<void> {
  if (!hasDraft.value || sending.value) return
  sending.value = true
  runResult.value = null
  result.value = null
  responseTab.value = 'body'
  try {
    result.value = await window.api.apiSend({
      request: clone(draft.value),
      collectionId: draftCollectionId.value || undefined,
      environmentId: envId.value || undefined
    })
    if (result.value.error) emit('toast', result.value.error, 'err')
    else if (result.value.missingVariables.length) {
      emit('toast', `存在未解析变量：${result.value.missingVariables.join('、')}`, 'err')
    }
    state.value = await window.api.apiState()
  } catch (err) {
    emit('toast', humanize(err), 'err')
  } finally {
    sending.value = false
  }
}

async function runCollection(): Promise<void> {
  const collectionId = selectedCollection.value?.id ?? draftCollectionId.value
  if (!collectionId || running.value) {
    if (!collectionId) emit('toast', '请先选择集合', 'err')
    return
  }
  const ok = await askConfirm('按顺序运行集合中的全部请求？断言失败会停止。', {
    title: '批量运行',
    okText: '开始运行'
  })
  if (!ok) return
  running.value = true
  result.value = null
  runResult.value = null
  view.value = 'debug'
  editorTab.value = 'params'
  try {
    runResult.value = await window.api.apiRun({
      collectionId,
      environmentId: envId.value || undefined,
      stopOnFailure: true
    })
    state.value = await window.api.apiState()
  } catch (err) {
    emit('toast', humanize(err), 'err')
  } finally {
    running.value = false
  }
}

async function saveExample(): Promise<void> {
  if (!result.value) return
  draft.value.examples.unshift({
    id: uid('eg'),
    name: `${result.value.status || '失败'} 示例`,
    status: result.value.status,
    headers: result.value.headers,
    body: result.value.binary ? '[二进制响应，未保存内容]' : result.value.body,
    at: Date.now()
  })
  const saved = await saveDraft(true)
  emit('toast', saved ? '已保存为示例' : '示例已加入当前请求，选择集合后可保存', saved ? 'ok' : 'err')
}

const exampleEditing = ref('')
const exampleDraft = ref<ApiExample | null>(null)
const exampleHeadersText = ref('')

function parseHeaderText(text: string): Array<{ name: string; value: string }> {
  const result: Array<{ name: string; value: string }> = []
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const name = line.slice(0, index).trim()
    if (!name) continue
    result.push({ name, value: line.slice(index + 1).trim() })
  }
  return result
}

function addExample(): void {
  if (exampleEditing.value) return
  exampleEditing.value = '__new__'
  exampleDraft.value = {
    id: uid('eg'),
    name: `示例 ${draft.value.examples.length + 1}`,
    status: 200,
    headers: [],
    body: '{\n  \n}',
    at: Date.now()
  }
  exampleHeadersText.value = ''
}

function editExample(example: ApiExample): void {
  if (exampleEditing.value) return
  exampleEditing.value = example.id
  exampleDraft.value = {
    ...example,
    headers: example.headers.map((item) => ({ ...item }))
  }
  exampleHeadersText.value = example.headers
    .map((item) => `${item.name}: ${item.value}`)
    .join('\n')
}

function cancelExampleEdit(): void {
  exampleEditing.value = ''
  exampleDraft.value = null
  exampleHeadersText.value = ''
}

async function saveExampleDraft(): Promise<void> {
  if (!exampleDraft.value) return
  const next: ApiExample = {
    ...exampleDraft.value,
    status: Number(exampleDraft.value.status) || 200,
    headers: parseHeaderText(exampleHeadersText.value),
    at: Date.now()
  }
  if (exampleEditing.value === '__new__') {
    draft.value.examples.unshift(next)
  } else {
    const index = draft.value.examples.findIndex((item) => item.id === next.id)
    if (index >= 0) draft.value.examples[index] = next
  }
  cancelExampleEdit()
  const saved = await saveDraft(true)
  emit('toast', saved ? '示例已保存' : '示例已加入当前请求，选择集合后可保存', saved ? 'ok' : 'err')
}

function removeExample(index: number): void {
  if (exampleEditing.value) return
  draft.value.examples.splice(index, 1)
  void saveDraft(true)
}

async function deleteCurrentRequest(): Promise<void> {
  if (!isNodePresent(draft.value.id)) {
    setDraft(emptyRequest(), draftCollectionId.value, draftFolderId.value)
    hasDraft.value = false
    return
  }
  const ok = await askConfirm(`删除请求「${draft.value.name}」？此操作不可撤销。`, {
    title: '删除请求',
    danger: true,
    okText: '删除'
  })
  if (!ok) return
  try {
    state.value = await window.api.apiRemoveNode(draft.value.id)
    hasDraft.value = false
    selected.value = { kind: 'collection', collectionId: draftCollectionId.value, folderId: '', requestId: '' }
    view.value = 'docs'
    await loadDocs(draftCollectionId.value)
    emit('toast', '请求已删除', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function removeRow(row: TreeRow): Promise<void> {
  const ok = await askConfirm(`删除「${row.name}」？目录内的请求会一起删除。`, {
    title: '删除节点',
    danger: true,
    okText: '删除'
  })
  if (!ok) return
  try {
    state.value = await window.api.apiRemoveNode(row.id)
    if (selected.value.requestId === row.id || selected.value.collectionId === row.id) {
      hasDraft.value = false
      selected.value = { kind: 'collection', collectionId: '', folderId: '', requestId: '' }
    }
    emit('toast', '已删除', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function openCreate(kind: 'collection' | 'folder' | 'request'): void {
  if (kind !== 'collection' && !selected.value.collectionId) {
    emit('toast', '请先选择集合', 'err')
    return
  }
  createDialog.value = {
    kind,
    name: kind === 'collection' ? '新建集合' : kind === 'folder' ? '新建目录' : '新建请求'
  }
}

async function submitCreate(): Promise<void> {
  const dialog = createDialog.value
  if (!dialog || !dialog.name.trim()) return
  const name = dialog.name.trim()
  createDialog.value = null
  try {
    if (dialog.kind === 'collection') {
      state.value = await window.api.apiSaveCollection(emptyCollection(name))
      const created = state.value.collections.find((item) => item.name === name)
      if (created) {
        expanded.value[created.id] = true
        selected.value = { kind: 'collection', collectionId: created.id, folderId: '', requestId: '' }
        view.value = 'docs'
        await loadDocs(created.id)
      }
      emit('toast', '集合已创建', 'ok')
      return
    }
    const collectionId = selected.value.collectionId
    if (dialog.kind === 'folder') {
      const parent =
        selected.value.kind === 'request' ? selected.value.folderId : selected.value.folderId
      state.value = await window.api.apiSaveFolder(collectionId, emptyFolder(name), parent || undefined)
      const folder = findFolderByName(
        state.value.collections.find((item) => item.id === collectionId)?.children ?? [],
        name
      )
      if (folder) expanded.value[folder.id] = true
      expanded.value[collectionId] = true
      emit('toast', '目录已创建', 'ok')
      return
    }
    const folderId = selected.value.kind === 'folder' ? selected.value.folderId : selected.value.folderId
    const request = emptyRequest(name)
    draft.value = request
    draftCollectionId.value = collectionId
    draftFolderId.value = folderId
    snapshot.value = ''
    hasDraft.value = true
    selected.value = { kind: 'request', collectionId, folderId, requestId: request.id }
    result.value = null
    runResult.value = null
    view.value = 'debug'
    editorTab.value = 'params'
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function findNodeById(nodes: ApiNode[], id: string): ApiNode | null {
  for (const node of nodes) {
    if ((node.type === 'folder' ? node.folder.id : node.request.id) === id) return node
    if (node.type === 'folder') {
      const found = findNodeById(node.folder.children, id)
      if (found) return found
    }
  }
  return null
}

function folderContains(folder: ApiFolder, id: string): boolean {
  if (folder.id === id) return true
  return folder.children.some((node) => node.type === 'folder' && folderContains(node.folder, id))
}

function findFolderByName(nodes: ApiNode[], name: string): ApiFolder | null {
  for (const node of nodes) {
    if (node.type !== 'folder') continue
    if (node.folder.name === name) return node.folder
    const child = findFolderByName(node.folder.children, name)
    if (child) return child
  }
  return null
}

function openMeta(): void {
  if (selected.value.kind === 'folder' && selectedFolder.value) {
    const folder = selectedFolder.value
    meta.value = {
      kind: 'folder',
      id: folder.id,
      name: folder.name,
      description: folder.description,
      variables: [],
      preScript: folder.preScript,
      postScript: folder.postScript
    }
    return
  }
  if (selectedCollection.value) {
    const collection = selectedCollection.value
    meta.value = {
      kind: 'collection',
      id: collection.id,
      name: collection.name,
      description: collection.description,
      variables: clone(collection.variables),
      preScript: collection.preScript,
      postScript: collection.postScript
    }
  }
}

async function saveMeta(): Promise<void> {
  const value = meta.value
  if (!value || !value.name.trim()) return
  try {
    if (value.kind === 'collection' && selectedCollection.value) {
      state.value = await window.api.apiSaveCollection(
        clone({
          ...selectedCollection.value,
          name: value.name.trim(),
          description: value.description,
          variables: value.variables,
          preScript: value.preScript,
          postScript: value.postScript
        })
      )
      await loadDocs(value.id)
    } else if (value.kind === 'folder' && selectedCollection.value) {
      const folder = findFolder(selectedCollection.value.children, value.id)
      if (folder) {
        state.value = await window.api.apiSaveFolder(
          selectedCollection.value.id,
          clone({
            ...folder,
            name: value.name.trim(),
            description: value.description,
            preScript: value.preScript,
            postScript: value.postScript
          })
        )
      }
    }
    meta.value = null
    emit('toast', '已保存', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function openEnv(): void {
  envOpen.value = true
  envTab.value = 'environments'
  envDraft.value = state.value?.environments[0] ? clone(state.value.environments[0]) : null
  globalsDraft.value = clone(state.value?.globals ?? [])
}

function selectEnv(env: ApiEnvironment): void {
  envDraft.value = clone(env)
}

function newEnv(): void {
  envDraft.value = emptyEnvironment(`环境 ${(state.value?.environments.length ?? 0) + 1}`)
}

async function saveEnv(): Promise<void> {
  try {
    if (envTab.value === 'globals') {
      state.value = await window.api.apiSaveEnvironment(null, clone(globalsDraft.value))
      emit('toast', '全局变量已保存', 'ok')
      return
    }
    if (!envDraft.value) return
    state.value = await window.api.apiSaveEnvironment(clone(envDraft.value))
    const saved = state.value.environments.find((item) => item.id === envDraft.value?.id)
    if (saved) envDraft.value = clone(saved)
    if (!envId.value && state.value.environments.length) envId.value = state.value.environments[0].id
    emit('toast', '环境已保存', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function deleteEnv(): Promise<void> {
  if (!envDraft.value) return
  const ok = await askConfirm(`删除环境「${envDraft.value.name}」？`, {
    danger: true,
    okText: '删除'
  })
  if (!ok) return
  try {
    state.value = await window.api.apiRemoveEnvironment(envDraft.value.id)
    envDraft.value = state.value.environments[0] ? clone(state.value.environments[0]) : null
    if (envId.value === envDraft.value?.id) envId.value = state.value.environments[0]?.id ?? ''
    emit('toast', '环境已删除', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function deleteCookie(domain: string, name: string): Promise<void> {
  try {
    state.value = await window.api.apiRemoveCookie(domain, name)
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function clearCookies(): Promise<void> {
  const ok = await askConfirm('清空全部 Cookie？', { danger: true, okText: '清空' })
  if (!ok) return
  try {
    state.value = await window.api.apiClearCookies()
    emit('toast', 'Cookie 已清空', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function clearHistory(): Promise<void> {
  const ok = await askConfirm('清空全部历史记录？', { danger: true, okText: '清空' })
  if (!ok) return
  try {
    state.value = await window.api.apiHistoryClear()
    emit('toast', '历史已清空', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function doImport(): Promise<void> {
  if (!importText.value.trim()) return
  try {
    if (importMode.value === 'curl') {
      const parsed = await window.api.apiImportCurl(importText.value)
      setDraft(parsed.request, selected.value.collectionId, '')
      snapshot.value = ''
      selected.value = {
        kind: 'request',
        collectionId: selected.value.collectionId,
        folderId: '',
        requestId: parsed.request.id
      }
      view.value = 'debug'
      editorTab.value = 'params'
      importOpen.value = false
      importText.value = ''
      if (parsed.warnings.length) {
        emit('toast', `已解析，${parsed.warnings.join('；')}`, 'err')
      } else {
        emit('toast', '已解析 cURL，检查后保存', 'ok')
      }
      return
    }
    state.value = await window.api.apiImportOpenapi(importText.value)
    importOpen.value = false
    importText.value = ''
    const created = state.value.collections[0]
    if (created) {
      expanded.value[created.id] = true
      selected.value = { kind: 'collection', collectionId: created.id, folderId: '', requestId: '' }
      view.value = 'docs'
      await loadDocs(created.id)
    }
    emit('toast', 'OpenAPI 已导入', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function pickOpenapi(): Promise<void> {
  try {
    const path = await window.api.apiPickOpenapi()
    if (!path) return
    state.value = await window.api.apiImportOpenapi(undefined, path)
    importOpen.value = false
    const created = state.value.collections[0]
    if (created) {
      expanded.value[created.id] = true
      selected.value = { kind: 'collection', collectionId: created.id, folderId: '', requestId: '' }
      view.value = 'docs'
      await loadDocs(created.id)
    }
    emit('toast', 'OpenAPI 已导入', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function exportDocs(): Promise<void> {
  const collectionId = selectedCollection.value?.id ?? draftCollectionId.value
  if (!collectionId) return
  try {
    const path = await window.api.apiExportDocs(collectionId)
    if (path) emit('toast', `已导出到 ${path}`, 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function toggleExpanded(id: string, fallback: boolean): void {
  const current = expanded.value[id]
  expanded.value[id] = current === undefined ? !fallback : !current
}

function resetCollectionDrag(): void {
  draggingCollection.value = ''
  collectionDrop.value = null
}

function resetNodeDrag(): void {
  draggingNode.value = null
  nodeDrop.value = null
}

function resetDrag(): void {
  resetCollectionDrag()
  resetNodeDrag()
}

function nodeIdsOf(collectionId: string, parentId: string): string[] {
  const collection = state.value?.collections.find((item) => item.id === collectionId)
  if (!collection) return []
  const nodes = parentId ? findFolder(collection.children, parentId)?.children ?? [] : collection.children
  return nodes.map((node) => (node.type === 'folder' ? node.folder.id : node.request.id))
}

function onRowDragStart(row: TreeRow, event: DragEvent): void {
  resetDrag()
  if (row.kind === 'collection') {
    draggingCollection.value = row.id
  } else {
    draggingNode.value = {
      id: row.id,
      collectionId: row.collectionId,
      parentId: row.parentFolderId
    }
  }
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', row.id)
  }
}

function canMoveInto(
  drag: { id: string; collectionId: string },
  targetCollectionId: string,
  targetParentId: string
): boolean {
  if (!targetParentId) return true
  const source = state.value?.collections.find((item) => item.id === drag.collectionId)
  const node = findNodeById(source?.children ?? [], drag.id)
  if (!node || node.type !== 'folder') return true
  return !folderContains(node.folder, targetParentId)
}

function onRowDragOver(row: TreeRow, event: DragEvent): void {
  if (draggingCollection.value) {
    if (row.kind !== 'collection' || row.id === draggingCollection.value) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
    collectionDrop.value = { id: row.id, after: event.clientY > rect.top + rect.height / 2 }
    return
  }
  const drag = draggingNode.value
  if (!drag) return
  if (row.kind === 'collection') {
    if (!canMoveInto(drag, row.collectionId, '')) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    nodeDrop.value = {
      id: row.id,
      collectionId: row.collectionId,
      parentId: '',
      mode: 'inside'
    }
    return
  }
  if (row.id === drag.id) return
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const ratio = (event.clientY - rect.top) / Math.max(1, rect.height)
  const mode: 'before' | 'after' | 'inside' =
    row.kind === 'folder' && ratio > 0.25 && ratio < 0.75
      ? 'inside'
      : ratio < 0.5
        ? 'before'
        : 'after'
  const parentId = mode === 'inside' ? row.id : row.parentFolderId
  if (!canMoveInto(drag, row.collectionId, parentId)) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  nodeDrop.value = {
    id: row.id,
    collectionId: row.collectionId,
    parentId,
    mode
  }
}

function onRowDragLeave(row: TreeRow): void {
  if (collectionDrop.value?.id === row.id) collectionDrop.value = null
  if (nodeDrop.value?.id === row.id) nodeDrop.value = null
}

async function onCollectionDrop(row: TreeRow, event: DragEvent): Promise<void> {
  const dragging = draggingCollection.value
  const after = collectionDrop.value?.id === row.id ? collectionDrop.value.after : false
  if (!dragging || row.kind !== 'collection' || row.id === dragging) {
    resetCollectionDrag()
    return
  }
  event.preventDefault()
  resetCollectionDrag()
  const ids = (state.value?.collections ?? []).map((item) => item.id)
  const from = ids.indexOf(dragging)
  if (from < 0 || !ids.includes(row.id)) return
  ids.splice(from, 1)
  const insertAt = ids.indexOf(row.id) + (after ? 1 : 0)
  ids.splice(insertAt, 0, dragging)
  try {
    state.value = await window.api.apiReorderCollections(ids)
    emit('toast', '集合顺序已保存', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function onRowDrop(row: TreeRow, event: DragEvent): Promise<void> {
  if (draggingCollection.value) {
    await onCollectionDrop(row, event)
    return
  }
  const drag = draggingNode.value
  const drop = nodeDrop.value
  if (!drag || !drop || drop.id !== row.id) {
    resetNodeDrag()
    return
  }
  event.preventDefault()
  const { collectionId, parentId, mode } = drop
  resetNodeDrag()
  const ids = nodeIdsOf(collectionId, parentId).filter((id) => id !== drag.id)
  let targetIndex: number
  if (mode === 'inside') {
    targetIndex = ids.length
  } else {
    const at = ids.indexOf(row.id)
    if (at < 0) return
    targetIndex = at + (mode === 'after' ? 1 : 0)
  }
  try {
    state.value = await window.api.apiMoveNode(
      drag.collectionId,
      drag.id,
      collectionId,
      parentId,
      targetIndex
    )
    expanded.value[collectionId] = true
    if (parentId) expanded.value[parentId] = true
    emit('toast', mode === 'inside' ? '已移动到目标目录' : '已移动', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

async function duplicateRow(row: TreeRow): Promise<void> {
  try {
    state.value =
      row.kind === 'collection'
        ? await window.api.apiDuplicateCollection(row.collectionId)
        : await window.api.apiDuplicateNode(row.collectionId, row.id)
    expanded.value[row.collectionId] = true
    if (row.kind !== 'collection' && row.parentFolderId) {
      expanded.value[row.parentFolderId] = true
    }
    emit('toast', '已创建副本', 'ok')
  } catch (err) {
    emit('toast', humanize(err), 'err')
  }
}

function openRow(row: TreeRow): void {
  if (row.kind === 'collection') {
    const collection = state.value?.collections.find((item) => item.id === row.id)
    if (collection) void openCollection(collection)
  } else if (row.kind === 'folder') {
    const folder = findFolder(selectedCollection.value?.children ?? [], row.id) ??
      findFolder(
        state.value?.collections.find((item) => item.id === row.collectionId)?.children ?? [],
        row.id
      )
    if (folder) void openFolder(row.collectionId, folder)
  } else {
    const location = findRequestLocation(state.value?.collections ?? [], row.id)
    if (location) void openRequest(location.collectionId, location.folderId, location.request)
  }
}

function addAssertion(): void {
  draft.value.assertions.push({
    id: uid('as'),
    type: 'status',
    target: '',
    operator: 'eq',
    value: '200',
    enabled: true
  })
}

function addExtract(): void {
  draft.value.extract.push({ id: uid('ex'), name: '', type: 'json', path: '', enabled: true })
}

function copyText(value: string): void {
  void window.api.copyText(value)
  emit('toast', '已复制', 'ok')
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function inlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]*)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
}

/** 只渲染安全子集：标题、列表、表格、代码块、行内代码、加粗、链接 */
function renderMarkdown(source: string): string {
  const lines = escapeHtml(source).split(/\r?\n/)
  const output: string[] = []
  let index = 0
  let inCode = false
  let code: string[] = []
  let inList = false
  const closeList = (): void => {
    if (inList) {
      output.push('</ul>')
      inList = false
    }
  }
  while (index < lines.length) {
    const line = lines[index]
    if (/^```/.test(line.trim())) {
      if (inCode) {
        output.push(`<pre><code>${code.join('\n')}</code></pre>`)
        code = []
        inCode = false
      } else {
        closeList()
        inCode = true
      }
      index++
      continue
    }
    if (inCode) {
      code.push(line)
      index++
      continue
    }
    if (!line.trim()) {
      closeList()
      index++
      continue
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/)
    if (heading) {
      closeList()
      const level = Math.min(heading[1].length + 1, 6)
      output.push(`<h${level}>${inlineMarkdown(heading[2])}</h${level}>`)
      index++
      continue
    }
    if (line.trim().startsWith('|')) {
      closeList()
      const block: string[] = []
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        block.push(lines[index])
        index++
      }
      const rows = block
        .filter((item) => !/^\|[\s:|-]+\|$/.test(item.trim()))
        .map((item) =>
          item
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((cell) => cell.trim())
        )
      if (rows.length) {
        const head = rows.shift() ?? []
        output.push('<table><thead><tr>')
        for (const cell of head) output.push(`<th>${inlineMarkdown(cell)}</th>`)
        output.push('</tr></thead><tbody>')
        for (const row of rows) {
          output.push('<tr>')
          for (const cell of row) output.push(`<td>${inlineMarkdown(cell)}</td>`)
          output.push('</tr>')
        }
        output.push('</tbody></table>')
      }
      continue
    }
    if (/^[-*]\s+/.test(line.trim())) {
      if (!inList) {
        output.push('<ul>')
        inList = true
      }
      output.push(`<li>${inlineMarkdown(line.trim().replace(/^[-*]\s+/, ''))}</li>`)
      index++
      continue
    }
    closeList()
    output.push(`<p>${inlineMarkdown(line)}</p>`)
    index++
  }
  closeList()
  if (inCode) output.push(`<pre><code>${code.join('\n')}</code></pre>`)
  return output.join('\n')
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !meta.value && !createDialog.value && !importOpen.value && !envOpen.value && !cookieOpen.value) {
    void closePanel()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    void send()
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void saveDraft()
  }
}

async function closePanel(): Promise<void> {
  if (dirty.value) {
    const ok = await askConfirm('当前请求有未保存的修改，关闭会丢弃。', {
      title: '关闭接口调试',
      danger: true,
      okText: '丢弃并关闭',
      cancelText: '继续编辑'
    })
    if (!ok) return
  }
  closeMock()
  emit('close')
}

const mockOpen = ref(false)
const mockPort = ref(3211)
const mockState = ref<MockStatus | null>(null)
const mockBusy = ref(false)
const mockError = ref('')
let mockTimer: ReturnType<typeof setInterval> | null = null

async function refreshMock(): Promise<void> {
  try {
    mockState.value = await window.api.mockStatus(envId.value || undefined)
    mockError.value = ''
  } catch (error) {
    mockError.value = error instanceof Error ? error.message : String(error)
  }
}

function stopMockTimer(): void {
  if (mockTimer) {
    clearInterval(mockTimer)
    mockTimer = null
  }
}

function startMockTimer(): void {
  stopMockTimer()
  mockTimer = setInterval(() => {
    void refreshMock()
  }, 1500)
}

async function openMock(): Promise<void> {
  mockOpen.value = true
  mockError.value = ''
  await refreshMock()
  const current = mockState.value
  if (current?.running) mockPort.value = current.port
  startMockTimer()}

function closeMock(): void {
  mockOpen.value = false
  mockError.value = ''
  stopMockTimer()
}

async function startMocking(): Promise<void> {
  if (mockBusy.value) return
  mockBusy.value = true
  mockError.value = ''
  try {
    const status = await window.api.mockStart({
      port: Number(mockPort.value) || 3211,
      environment: envId.value || undefined
    })
    mockState.value = status
    emit('toast', `Mock 已启动：${status.url}`, 'ok')
  } catch (error) {
    mockError.value = error instanceof Error ? error.message : String(error)
  } finally {
    mockBusy.value = false
  }
}

async function stopMocking(): Promise<void> {
  if (mockBusy.value) return
  mockBusy.value = true
  try {
    mockState.value = await window.api.mockStop()
    emit('toast', 'Mock 已停止', 'ok')
  } catch (error) {
    mockError.value = error instanceof Error ? error.message : String(error)
  } finally {
    mockBusy.value = false
  }
}

async function clearMockLogs(): Promise<void> {
  try {
    mockState.value = await window.api.mockClearLogs()
  } catch (error) {
    mockError.value = error instanceof Error ? error.message : String(error)
  }
}

function hitTime(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

async function copyMockUrl(url: string): Promise<void> {
  try {
    await window.api.copyText(url)
    emit('toast', '已复制 Mock 地址', 'ok')
  } catch (error) {
    mockError.value = error instanceof Error ? error.message : String(error)
  }
}

onMounted(async () => {
  await loadState()
  void refreshMock()
  window.addEventListener('keydown', onKeydown)
  prefetchTimer = setTimeout(prefetchEditors, 250)
})

onBeforeUnmount(() => {
  clearTimeout(prefetchTimer)
  stopMockTimer()
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div class="mask">
    <div class="panel">
      <header class="panel-head">
        <div>
          <h2>接口调试</h2>
          <p>集合 · 环境 · 断言 · 文档，本地主进程发请求</p>
        </div>
        <div class="head-tools">
          <label class="env-picker">
            <span>环境</span>
            <select v-model="envId">
              <option value="">不使用环境</option>
              <option v-for="env in state?.environments ?? []" :key="env.id" :value="env.id">
                {{ env.name }}
              </option>
            </select>
          </label>
          <button class="ghost" @click="openEnv">环境变量</button>
          <button class="ghost" @click="cookieOpen = true">Cookie</button>
          <button class="ghost" @click="openMock">
            Mock{{ mockState?.running ? ' · 运行中' : '' }}
          </button>
          <button class="ghost" @click="importOpen = true">导入</button>
          <button class="ghost" @click="closePanel">关闭</button>
        </div>
      </header>

      <div class="body">
        <aside class="sidebar">
          <div class="side-head">
            <input v-model="search" placeholder="搜索集合" />
            <div class="side-actions">
              <button class="ghost tiny" @click="openCreate('collection')">+ 集合</button>
              <button class="ghost tiny" @click="openCreate('folder')">+ 目录</button>
              <button class="ghost tiny" @click="openCreate('request')">+ 请求</button>
            </div>
          </div>

          <div class="tree">
            <div v-if="loading" class="side-empty">正在读取…</div>
            <div v-else-if="!rows.length" class="side-empty">
              还没有集合，点「+ 集合」开始
            </div>
            <div
              v-for="row in rows"
              :key="`${row.kind}-${row.id}`"
              class="tree-row"
              :class="{
                active:
                  (row.kind === 'request' && row.id === selected.requestId) ||
                  (row.kind !== 'request' && row.id === selected.collectionId && selected.kind === row.kind) ||
                  (row.kind === 'folder' && row.id === selected.folderId),
                'is-collection': row.kind === 'collection',
                dragging: draggingCollection === row.id || draggingNode?.id === row.id,
                'drop-before':
                  (collectionDrop?.id === row.id && !collectionDrop.after) ||
                  (nodeDrop?.id === row.id && nodeDrop.mode === 'before'),
                'drop-after':
                  (collectionDrop?.id === row.id && collectionDrop.after) ||
                  (nodeDrop?.id === row.id && nodeDrop.mode === 'after'),
                'drop-inside': nodeDrop?.id === row.id && nodeDrop.mode === 'inside'
              }"
              :style="{ paddingLeft: `${8 + row.depth * 14}px` }"
              draggable="true"
              :title="row.kind === 'collection' ? '拖动调整集合顺序' : '拖动调整同级顺序'"
              @click="openRow(row)"
              @dragstart="onRowDragStart(row, $event)"
              @dragover="onRowDragOver(row, $event)"
              @dragleave="onRowDragLeave(row)"
              @drop="onRowDrop(row, $event)"
              @dragend="resetDrag"
            >
              <button
                v-if="row.hasChildren"
                class="caret"
                @click.stop="toggleExpanded(row.id, row.kind === 'collection')"
              >
                {{ (expanded[row.id] === undefined ? row.kind === 'collection' : expanded[row.id]) ? '▾' : '▸' }}
              </button>
              <span v-else class="caret placeholder" />
              <span class="dot" :class="row.kind">{{ row.kind === 'collection' ? '集' : row.kind === 'folder' ? '目' : '接' }}</span>
              <span class="row-name">{{ row.name }}</span>
              <span v-if="row.method" class="method-badge" :class="row.method">{{ row.method }}</span>
              <button class="row-copy" title="创建副本" @click.stop="duplicateRow(row)">⧉</button>
              <button class="row-del" title="删除" @click.stop="removeRow(row)">×</button>
            </div>
          </div>

          <section class="history">
            <div class="section-title">
              <span>历史</span>
              <button class="ghost tiny" @click="clearHistory">清空</button>
            </div>
            <div v-if="!(state?.history.length)" class="side-empty">还没有发送记录</div>
            <button
              v-for="entry in (state?.history ?? []).slice(0, 12)"
              :key="entry.id"
              class="history-row"
              :title="entry.error || entry.url"
              @click="openHistory(entry.request)"
            >
              <span class="method-badge" :class="entry.request.method">{{ entry.request.method }}</span>
              <span class="history-name">{{ entry.request.name }}</span>
              <span class="history-status" :class="{ bad: !!entry.error || entry.status >= 400 }">
                {{ entry.error ? '失败' : entry.status }}
              </span>
            </button>
          </section>
        </aside>

        <section class="workspace">
          <div v-if="error" class="error-bar">{{ error }}</div>

          <template v-if="view === 'docs'">
            <div class="doc-head">
              <div>
                <h3>{{ selectedFolder ? selectedFolder.name : selectedCollection?.name ?? '接口文档' }}</h3>
                <p>{{ selectedFolder ? '目录说明与接口文档' : '集合说明与接口文档' }}</p>
              </div>
              <div class="doc-actions">
                <button class="ghost tiny" :disabled="!selectedCollection" @click="openMeta">编辑</button>
                <button class="ghost tiny" :disabled="!selectedCollection" @click="exportDocs">导出 Markdown</button>
                <button class="ghost tiny" :disabled="!selectedCollection || running" @click="runCollection">
                  {{ running ? '运行中…' : '运行集合' }}
                </button>
              </div>
            </div>
            <div v-if="docsLoading" class="doc-body empty">正在生成文档…</div>
            <div v-else-if="!docs" class="doc-body empty">
              选择一个集合查看文档；在请求的「说明」里写 Markdown，会出现在这里。
            </div>
            <div v-else class="doc-body" v-html="renderMarkdown(docs)" />
          </template>

          <template v-else>
            <div class="request-bar">
              <select v-model="draft.method" class="method-select">
                <option v-for="method in METHODS" :key="method" :value="method">{{ method }}</option>
              </select>
              <input v-model="draft.url" class="url-input" placeholder="http(s)://… 或 {{baseUrl}}/path" @keydown.enter="send" />
              <button class="primary" :disabled="sending" @click="send">
                {{ sending ? '发送中…' : '发送' }}
              </button>
              <button class="ghost" @click="saveDraft()">保存</button>
              <button class="ghost" :disabled="!draftCollectionId || running" @click="runCollection">运行集合</button>
              <button class="ghost danger-text" @click="deleteCurrentRequest">删除</button>
            </div>
            <div class="request-meta">
              <span>{{ contextLabel }}</span>
              <span v-if="dirty" class="dirty-dot">未保存</span>
              <span v-else-if="savedNotice" class="saved">{{ savedNotice }}</span>
              <span class="shortcut">Ctrl+Enter 发送 · Ctrl+S 保存</span>
            </div>

            <div class="editor">
              <nav class="tabs">
                <button :class="{ active: editorTab === 'params' }" @click="editorTab = 'params'">参数</button>
                <button :class="{ active: editorTab === 'headers' }" @click="editorTab = 'headers'">请求头</button>
                <button :class="{ active: editorTab === 'body' }" @click="editorTab = 'body'">请求体</button>
                <button :class="{ active: editorTab === 'auth' }" @click="editorTab = 'auth'">认证</button>
                <button :class="{ active: editorTab === 'assert' }" @click="editorTab = 'assert'">断言</button>
                <button :class="{ active: editorTab === 'extract' }" @click="editorTab = 'extract'">提取</button>
                <button :class="{ active: editorTab === 'script' }" @click="editorTab = 'script'">脚本</button>
                <button :class="{ active: editorTab === 'desc' }" @click="editorTab = 'desc'">说明</button>
                <button :class="{ active: editorTab === 'settings' }" @click="editorTab = 'settings'">设置</button>
              </nav>

              <div class="editor-body">
                <div v-if="editorTab === 'params'" class="pane">
                  <ApiKeyValueEditor v-model="draft.params" key-placeholder="参数名" value-placeholder="参数值" add-text="添加参数" />
                </div>

                <div v-else-if="editorTab === 'headers'" class="pane">
                  <ApiKeyValueEditor v-model="draft.headers" key-placeholder="请求头" value-placeholder="值" add-text="添加请求头" />
                </div>

                <div v-else-if="editorTab === 'body'" class="pane">
                  <div class="row">
                    <label class="field">
                      <span>类型</span>
                      <select v-model="draft.body.mode">
                        <option v-for="mode in BODY_MODES" :key="mode.value" :value="mode.value">{{ mode.label }}</option>
                      </select>
                    </label>
                    <label v-if="draft.body.mode === 'binary'" class="field grow">
                      <span>文件路径</span>
                      <input v-model="draft.body.filePath" placeholder="例如 D:\data\avatar.png" />
                    </label>
                  </div>
                  <ApiKeyValueEditor
                    v-if="draft.body.mode === 'form-urlencoded' || draft.body.mode === 'form-data'"
                    v-model="draft.body.params"
                    key-placeholder="字段"
                    value-placeholder="值"
                    add-text="添加字段"
                  />
                  <p v-if="draft.body.mode === 'form-data'" class="hint">
                    文件上传：字段名填 __file，值填本地文件的完整路径；其余字段按普通文本发送。
                  </p>
                  <CodeEditor
                    v-else-if="draft.body.mode !== 'none' && draft.body.mode !== 'binary'"
                    v-model="draft.body.text"
                    :language="draft.body.mode === 'json' ? 'json' : draft.body.mode === 'xml' ? 'xml' : 'plaintext'"
                    height="220px"
                    aria-label="请求体"
                  />
                  <p v-else-if="draft.body.mode === 'none'" class="hint">当前请求不带请求体。</p>
                </div>

                <div v-else-if="editorTab === 'auth'" class="pane">
                  <label class="field">
                    <span>认证方式</span>
                    <select v-model="draft.auth.type">
                      <option value="none">无</option>
                      <option value="bearer">Bearer Token</option>
                      <option value="basic">Basic Auth</option>
                      <option value="apikey">API Key</option>
                    </select>
                  </label>
                  <div v-if="draft.auth.type === 'bearer'" class="row">
                    <label class="field grow">
                      <span>Token</span>
                      <input v-model="draft.auth.token" placeholder="支持 {{token}}" />
                    </label>
                  </div>
                  <div v-if="draft.auth.type === 'basic'" class="row">
                    <label class="field">
                      <span>用户名</span>
                      <input v-model="draft.auth.username" />
                    </label>
                    <label class="field">
                      <span>密码</span>
                      <input v-model="draft.auth.password" type="password" />
                    </label>
                  </div>
                  <div v-if="draft.auth.type === 'apikey'" class="row">
                    <label class="field">
                      <span>键名</span>
                      <input v-model="draft.auth.key" placeholder="X-API-Key" />
                    </label>
                    <label class="field">
                      <span>值</span>
                      <input v-model="draft.auth.value" />
                    </label>
                    <label class="field">
                      <span>位置</span>
                      <select v-model="draft.auth.in">
                        <option value="header">请求头</option>
                        <option value="query">Query</option>
                      </select>
                    </label>
                  </div>
                </div>

                <div v-else-if="editorTab === 'assert'" class="pane">
                  <div v-for="(item, index) in draft.assertions" :key="item.id" class="assert-row">
                    <input v-model="item.enabled" type="checkbox" />
                    <select v-model="item.type">
                      <option v-for="type in ASSERT_TYPES" :key="type" :value="type">{{ type }}</option>
                    </select>
                    <input v-model="item.target" class="target" :placeholder="item.type === 'status' || item.type === 'time' ? '无需填写' : item.type === 'json' ? 'data.token' : '响应头 / 文本'" />
                    <select v-model="item.operator">
                      <option v-for="op in OPERATORS" :key="op" :value="op">{{ op }}</option>
                    </select>
                    <input v-model="item.value" placeholder="期望值" />
                    <button class="ghost tiny" @click="draft.assertions.splice(index, 1)">删除</button>
                  </div>
                  <div class="assert-actions">
                    <button class="ghost tiny" @click="addAssertion">添加断言</button>
                    <span
                      class="help-trigger"
                      tabindex="0"
                      @mouseenter="showAssertHelp"
                      @mouseleave="hideAssertHelp"
                      @focus="showAssertHelp"
                      @blur="hideAssertHelp"
                    >
                      ⓘ 说明
                    </span>
                  </div>
                  <Teleport to="body">
                    <div
                      v-if="assertHelpOpen"
                      class="assert-help"
                      :style="{ left: `${assertHelpPosition.left}px`, top: `${assertHelpPosition.top}px` }"
                    >
                      <p><strong>status</strong>：响应状态码，例如 200</p>
                      <p><strong>json</strong>：响应 JSON 字段，路径支持 <code>data.token</code>、<code>list[0].id</code></p>
                      <p><strong>header</strong>：响应头，名称不区分大小写</p>
                      <p><strong>text</strong>：响应文本</p>
                      <p><strong>time</strong>：响应耗时，单位毫秒</p>
                      <p>操作符：eq 等于、neq 不等于、contains 包含、exists 存在、lt 小于、gt 大于</p>
                      <p>断言只做校验，不影响请求；批量运行失败默认停止；脚本里的 assert() 也会合并到结果。</p>
                    </div>
                  </Teleport>
                </div>

                <div v-else-if="editorTab === 'extract'" class="pane">
                  <div v-for="(item, index) in draft.extract" :key="item.id" class="assert-row">
                    <input v-model="item.enabled" type="checkbox" />
                    <input v-model="item.name" placeholder="变量名" />
                    <select v-model="item.type">
                      <option v-for="type in EXTRACT_TYPES" :key="type" :value="type">{{ type }}</option>
                    </select>
                    <input v-model="item.path" class="target" :placeholder="item.type === 'json' ? 'data.token' : item.type === 'header' ? 'X-Token' : 'sid'" />
                    <button class="ghost tiny" @click="draft.extract.splice(index, 1)">删除</button>
                  </div>
                  <button class="ghost tiny" @click="addExtract">添加提取规则</button>
                  <p class="hint">提取的值会写入本次运行的变量，供后续请求使用，不会自动保存到环境。</p>
                </div>

                <div v-else-if="editorTab === 'script'" class="pane">
                  <label class="field">
                    <span>前置脚本</span>
                    <CodeEditor v-model="draft.preScript" language="javascript" height="150px" aria-label="前置脚本" />
                  </label>
                  <label class="field">
                    <span>后置脚本</span>
                    <CodeEditor v-model="draft.postScript" language="javascript" height="150px" aria-label="后置脚本" />
                  </label>
                  <p class="hint">
                    可用对象：request（method / url / headers / body，可 setUrl / setHeader / removeHeader / setBody）、response（status / statusText / headers / text() / json() / cookies）、vars（get / set / unset / all）、assert(条件, 说明)、console。脚本 2 秒超时，不可使用 require / process / 网络。
                  </p>
                </div>

                <div v-else-if="editorTab === 'settings'" class="pane">
                  <label class="check-row">
                    <input v-model="draft.followRedirects" type="checkbox" />
                    跟随重定向（最多 10 次）
                  </label>
                  <label class="check-row">
                    <input v-model="draft.verifyTls" type="checkbox" />
                    校验 HTTPS 证书（自签证书调试时可关闭）
                  </label>
                  <label class="field">
                    <span>超时（毫秒，1000–300000）</span>
                    <input v-model.number="draft.timeoutMs" type="number" min="1000" max="300000" />
                  </label>
                </div>

                <div v-else class="pane">
                  <label class="field">
                    <span>接口说明（Markdown，会出现在文档页与导出的 Markdown 里）</span>
                    <CodeEditor v-model="draft.description" language="markdown" height="240px" aria-label="接口说明" />
                  </label>
                </div>
              </div>
            </div>

            <div class="response">
              <div class="response-head">
                <div v-if="result" class="status-line">
                  <span class="status-pill" :class="{ bad: !result.ok }">{{ result.status || '失败' }}</span>
                  <span>{{ result.statusText }}</span>
                  <span class="muted">{{ result.durationMs }} ms</span>
                  <span class="muted">{{ result.size }} B</span>
                  <span v-if="result.truncated" class="warn">响应过大，已截断</span>
                  <span v-if="result.binary" class="warn">二进制</span>
                </div>
                <div v-else-if="runResult" class="status-line">
                  <span class="status-pill" :class="{ bad: runResult.failed > 0 }">
                    {{ runResult.passed }}/{{ runResult.total }}
                  </span>
                  <span>通过 {{ runResult.passed }}，失败 {{ runResult.failed }}</span>
                  <span v-if="runResult.stopped" class="warn">已停止</span>
                </div>
                <div v-else class="status-line muted">发送请求后在这里查看响应</div>
                <div class="response-tools">
                  <button v-if="result" class="ghost tiny" @click="saveExample">存为示例</button>
                  <button v-if="result" class="ghost tiny" @click="copyText(result.body)">复制响应体</button>
                </div>
              </div>

              <nav class="tabs small">
                <button :class="{ active: responseTab === 'body' }" @click="responseTab = 'body'">响应体</button>
                <button :class="{ active: responseTab === 'headers' }" @click="responseTab = 'headers'">响应头</button>
                <button :class="{ active: responseTab === 'cookies' }" @click="responseTab = 'cookies'">Cookie</button>
                <button :class="{ active: responseTab === 'console' }" @click="responseTab = 'console'">控制台</button>
                <button :class="{ active: responseTab === 'assert' }" @click="responseTab = 'assert'">
                  断言<span v-if="failedAssertions.length" class="badge bad">{{ failedAssertions.length }}</span>
                </button>
                <button :class="{ active: responseTab === 'examples' }" @click="responseTab = 'examples'">示例</button>
              </nav>

              <div class="response-body">
                <template v-if="responseTab === 'examples'">
                  <div class="examples">
                    <div class="example-tools">
                      <button class="ghost tiny" :disabled="Boolean(exampleEditing)" @click="addExample">
                        + 新建示例
                      </button>
                    </div>
                    <div v-if="exampleEditing && exampleDraft" class="example-item">
                      <label class="field">
                        <span>名称</span>
                        <input v-model="exampleDraft.name" />
                      </label>
                      <label class="field">
                        <span>状态码</span>
                        <input v-model.number="exampleDraft.status" type="number" min="100" max="599" />
                      </label>
                      <div class="field">
                        <span>响应头（每行 Name: Value）</span>
                        <textarea v-model="exampleHeadersText" rows="3" class="header-input" />
                      </div>
                      <div class="field">
                        <span>响应体</span>
                        <CodeEditor
                          v-model="exampleDraft.body"
                          language="json"
                          height="160px"
                          aria-label="示例响应体"
                        />
                      </div>
                      <div class="example-actions">
                        <button class="ghost tiny" @click="cancelExampleEdit">取消</button>
                        <button class="primary tiny" @click="saveExampleDraft">保存示例</button>
                      </div>
                    </div>
                    <div v-if="!draft.examples.length && !exampleEditing" class="empty">
                      还没有示例，点「+ 新建示例」手写一份，或发送请求后点「存为示例」。
                    </div>
                    <div v-for="(example, index) in draft.examples" :key="example.id" class="example-item">
                      <div class="example-head">
                        <strong>{{ example.name }}</strong>
                        <span class="muted">{{ example.status }}</span>
                        <button class="ghost tiny" :disabled="Boolean(exampleEditing)" @click="editExample(example)">
                          编辑
                        </button>
                        <button class="ghost tiny" :disabled="Boolean(exampleEditing)" @click="removeExample(index)">
                          删除
                        </button>
                      </div>
                      <pre class="response-text small">{{ example.body }}</pre>
                    </div>
                  </div>
                </template>
                <template v-else-if="runResult">
                  <div v-for="item in runResult.items" :key="item.requestId" class="run-row">
                    <span class="status-pill" :class="{ bad: !item.ok }">{{ item.status || '失败' }}</span>
                    <span class="grow">{{ item.name }}</span>
                    <span class="muted">{{ item.durationMs }} ms</span>
                    <span class="muted">断言 {{ item.passed }} 通过 / {{ item.failed }} 失败</span>
                    <span v-if="item.error" class="warn">{{ item.error }}</span>
                  </div>
                </template>
                <template v-else-if="!result">
                  <div class="empty">还没有响应</div>
                </template>
                <template v-else>
                  <template v-if="responseTab === 'body'">
                    <img v-if="imagePreview" :src="imagePreview" class="preview" alt="响应图片" />
                    <pre v-else class="response-text">{{ prettyBody }}</pre>
                  </template>
                  <table v-else-if="responseTab === 'headers'" class="data-table">
                    <tbody>
                      <tr v-for="(header, index) in result.headers" :key="index">
                        <td class="name">{{ header.name }}</td>
                        <td>{{ header.value }}</td>
                      </tr>
                    </tbody>
                  </table>
                  <table v-else-if="responseTab === 'cookies'" class="data-table">
                    <tbody>
                      <tr v-for="(cookie, index) in result.cookies" :key="index">
                        <td class="name">{{ cookie.name }}</td>
                        <td>{{ cookie.value }}</td>
                        <td class="muted">{{ cookie.domain }}{{ cookie.path }}</td>
                      </tr>
                    </tbody>
                  </table>
                  <div v-else-if="responseTab === 'console'" class="console">
                    <div v-if="!result.logs.length" class="empty">脚本没有输出</div>
                    <div v-for="(item, index) in result.logs" :key="index" :class="item.level">
                      [{{ item.level }}] {{ item.text }}
                    </div>
                  </div>
                  <div v-else-if="responseTab === 'assert'" class="assert-list">
                    <div v-if="!result.assertions.length" class="empty">没有断言</div>
                    <div v-for="item in result.assertions" :key="item.id" class="assert-item" :class="{ bad: !item.passed }">
                      <span class="assert-mark">{{ item.passed ? '通过' : '失败' }}</span>
                      <span>{{ item.type }} {{ item.target || '' }} {{ item.operator }} {{ item.expected }}</span>
                      <span class="muted">实际：{{ item.actual }}</span>
                      <span v-if="item.message" class="muted">{{ item.message }}</span>
                    </div>
                  </div>
                </template>
              </div>
            </div>
          </template>
        </section>
      </div>

      <!-- 新建 -->
      <div v-if="createDialog" class="modal-mask">
        <div class="dialog">
          <h3>
            {{ createDialog.kind === 'collection' ? '新建集合' : createDialog.kind === 'folder' ? '新建目录' : '新建请求' }}
          </h3>
          <label class="field">
            <span>名称</span>
            <input v-model="createDialog.name" autofocus @keydown.enter="submitCreate" />
          </label>
          <div class="dialog-foot">
            <button class="ghost" @click="createDialog = null">取消</button>
            <button class="primary" @click="submitCreate">创建</button>
          </div>
        </div>
      </div>

      <!-- 集合 / 目录信息 -->
      <div v-if="meta" class="modal-mask">
        <div class="dialog wide">
          <h3>{{ meta.kind === 'collection' ? '编辑集合' : '编辑目录' }}</h3>
          <label class="field">
            <span>名称</span>
            <input v-model="meta.name" />
          </label>
          <label class="field">
            <span>说明（Markdown）</span>
            <CodeEditor v-model="meta.description" language="markdown" height="140px" aria-label="集合或目录说明" />
          </label>
          <template v-if="meta.kind === 'collection'">
            <div class="field">
              <span>集合变量</span>
              <ApiKeyValueEditor v-model="meta.variables" secret add-text="添加变量" />
            </div>
            <label class="field">
              <span>前置脚本</span>
              <CodeEditor v-model="meta.preScript" language="javascript" height="140px" aria-label="集合前置脚本" />
            </label>
            <label class="field">
              <span>后置脚本</span>
              <CodeEditor v-model="meta.postScript" language="javascript" height="140px" aria-label="集合后置脚本" />
            </label>
          </template>
          <div class="dialog-foot">
            <button class="ghost" @click="meta = null">取消</button>
            <button class="primary" @click="saveMeta">保存</button>
          </div>
        </div>
      </div>

      <!-- 环境 -->
      <div v-if="envOpen" class="modal-mask">
        <div class="dialog wide">
          <h3>环境与全局变量</h3>
          <nav class="tabs small">
            <button :class="{ active: envTab === 'environments' }" @click="envTab = 'environments'">环境</button>
            <button :class="{ active: envTab === 'globals' }" @click="envTab = 'globals'">全局变量</button>
          </nav>
          <template v-if="envTab === 'environments'">
            <div class="env-list">
              <button
                v-for="env in state?.environments ?? []"
                :key="env.id"
                class="env-item"
                :class="{ active: envDraft?.id === env.id }"
                @click="selectEnv(env)"
              >
                {{ env.name }}
              </button>
              <button class="ghost tiny" @click="newEnv">+ 新建环境</button>
            </div>
            <template v-if="envDraft">
              <label class="field">
                <span>名称</span>
                <input v-model="envDraft.name" />
              </label>
              <div class="field">
                <span>变量</span>
                <ApiKeyValueEditor v-model="envDraft.variables" secret add-text="添加变量" />
              </div>
            </template>
            <p v-else class="hint">还没有环境，点「+ 新建环境」。</p>
          </template>
          <template v-else>
            <div class="field">
              <span>全局变量（优先级最低，所有环境共享）</span>
              <ApiKeyValueEditor v-model="globalsDraft" secret add-text="添加变量" />
            </div>
          </template>
          <div class="dialog-foot">
            <button v-if="envTab === 'environments' && envDraft" class="danger" @click="deleteEnv">删除环境</button>
            <span class="grow" />
            <button class="ghost" @click="envOpen = false">关闭</button>
            <button class="primary" @click="saveEnv">保存</button>
          </div>
        </div>
      </div>

      <!-- Cookie -->
      <div v-if="cookieOpen" class="modal-mask">
        <div class="dialog wide">
          <h3>Cookie</h3>
          <div v-if="!(state?.cookies.length)" class="empty">还没有 Cookie</div>
          <table v-else class="data-table">
            <thead>
              <tr><th>域名</th><th>名称</th><th>值</th><th>路径</th><th>过期</th><th></th></tr>
            </thead>
            <tbody>
              <tr v-for="cookie in state?.cookies ?? []" :key="`${cookie.domain}-${cookie.name}-${cookie.path}`">
                <td>{{ cookie.domain }}</td>
                <td>{{ cookie.name }}</td>
                <td class="clip">{{ cookie.value }}</td>
                <td>{{ cookie.path }}</td>
                <td>{{ cookie.expiresAt ? new Date(cookie.expiresAt).toLocaleString() : '会话' }}</td>
                <td><button class="ghost tiny" @click="deleteCookie(cookie.domain, cookie.name)">删除</button></td>
              </tr>
            </tbody>
          </table>
          <div class="dialog-foot">
            <button class="danger" :disabled="!(state?.cookies.length)" @click="clearCookies">清空全部</button>
            <span class="grow" />
            <button class="ghost" @click="cookieOpen = false">关闭</button>
          </div>
        </div>
      </div>

      <!-- Mock -->
      <div v-if="mockOpen" class="modal-mask">
        <div class="dialog wide">
          <h3>Mock 服务</h3>
          <div class="mock-bar">
            <label class="field mock-port">
              <span>端口</span>
              <input v-model.number="mockPort" type="number" min="1" max="65535" :disabled="mockState?.running" />
            </label>
            <span class="mock-state" :class="{ on: mockState?.running }">
              {{ mockState?.running ? '运行中' : '未运行' }}
            </span>
            <span class="grow" />
            <button class="ghost" @click="refreshMock">刷新</button>
            <button v-if="mockState?.running" class="danger" :disabled="mockBusy" @click="stopMocking">
              停止
            </button>
            <button v-else class="primary" :disabled="mockBusy" @click="startMocking">启动</button>
          </div>
          <p v-if="mockError" class="hint">{{ mockError }}</p>
          <p v-if="mockState?.running" class="hint">
            把调用方 baseURL 指向下面对应原 host 的地址，请求路径保持不变；环境
            {{ mockState.environment ? mockState.environment.name : '未指定' }}。集合修改后下一次请求立即生效。
          </p>
          <p v-else class="hint">
            启动后把 baseURL 指向对应原 host 的地址即可，请求路径不用改；端口被占用会直接报错。
          </p>
          <p class="hint">
            路由 {{ mockState?.routeCount ?? 0 }} 条 / 请求 {{ mockState?.requestCount ?? 0 }} 个；
            <code>__request</code> 用于同名请求切换，<code>__example</code>、<code>__status</code>、<code>__delay</code> 覆盖示例。
          </p>
          <div v-if="mockState?.collections.length" class="mock-collections">
            <p class="hint">按原 baseUrl 选择对应地址填入调用方；请求路径保持原样：</p>
            <div v-for="item in mockState?.collections ?? []" :key="item.id" class="mock-collection">
              <div class="mock-collection-head">
                <span class="mock-collection-name">{{ item.name }}</span>
                <span class="mock-collection-count">{{ item.requestCount }} 个请求</span>
              </div>
              <div
                v-for="target in item.targets"
                :key="target.host || 'relative'"
                class="mock-collection-row"
              >
                <span class="mock-target-host">{{ target.host || '相对路径' }}</span>
                <code>{{ target.baseUrl }}</code>
                <button class="ghost tiny" @click="copyMockUrl(target.baseUrl)">复制</button>
              </div>
            </div>
          </div>
          <div v-if="mockState?.duplicates.length" class="mock-conflicts">
            <p class="hint">同名接口路径不变，默认第一个；切换时加 <code>?__request=请求名</code>。</p>
            <div v-for="(item, index) in mockState?.duplicates ?? []" :key="index" class="mock-duplicate">
              <div class="mock-duplicate-head">{{ item.method }} {{ item.host ? item.host + item.path : item.path }}</div>
              <div v-for="(request, position) in item.requests" :key="request.id" class="mock-duplicate-row">
                <span>{{ request.collection }} / {{ request.name }}</span>
                <code v-if="position > 0">?__request={{ request.name }}</code>
                <span v-else>默认</span>
              </div>
            </div>
          </div>
          <div v-if="mockState?.skipped.length" class="mock-skipped">
            <p class="hint">以下请求未参与 Mock：</p>
            <div v-for="item in mockState?.skipped ?? []" :key="item.id" class="mock-skipped-row">
              {{ item.collection }} / {{ item.name }}（{{ item.reason }}）
            </div>
          </div>
          <div v-if="mockState?.duplicates.length" class="mock-conflicts">
            <p class="hint">同名接口路径不变，默认第一个；切换时加 <code>?__request=请求名</code>。</p>
            <div v-for="(item, index) in mockState?.duplicates ?? []" :key="index" class="mock-duplicate">
              <div class="mock-duplicate-head">{{ item.method }} {{ item.path }}</div>
              <div v-for="(request, position) in item.requests" :key="request.id" class="mock-duplicate-row">
                <span>{{ request.collection }} / {{ request.name }}</span>
                <code v-if="position > 0">?__request={{ request.name }}</code>
                <span v-else>默认</span>
              </div>
            </div>
          </div>
          <div class="mock-log-head">
            <span>最近命中</span>
            <button class="ghost tiny" :disabled="!(mockState?.hits.length)" @click="clearMockLogs">清空</button>
          </div>
          <table v-if="mockState?.hits.length" class="data-table mock-table">
            <thead>
              <tr><th>时间</th><th>方法</th><th>路径</th><th>状态</th><th>耗时</th><th>命中</th></tr>
            </thead>
            <tbody>
              <tr v-for="(hit, index) in mockState?.hits ?? []" :key="index">
                <td>{{ hitTime(hit.at) }}</td>
                <td>{{ hit.method }}</td>
                <td class="clip">{{ hit.path }}</td>
                <td>{{ hit.status }}</td>
                <td>{{ hit.durationMs }}ms</td>
                <td>{{ hit.request || hit.note || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <div v-else class="empty">还没有请求命中</div>
          <div class="dialog-foot">
            <button class="ghost" @click="closeMock">关闭</button>
          </div>
        </div>
      </div>

      <!-- 导入 -->
      <div v-if="importOpen" class="modal-mask">
        <div class="dialog wide">
          <h3>导入</h3>
          <nav class="tabs small">
            <button :class="{ active: importMode === 'curl' }" @click="importMode = 'curl'">cURL</button>
            <button :class="{ active: importMode === 'openapi' }" @click="importMode = 'openapi'">OpenAPI / Swagger</button>
          </nav>
          <p class="hint">
            {{ importMode === 'curl' ? '粘贴 curl 命令，解析后直接进入编辑器，保存前不会写入集合。' : '粘贴 OpenAPI 3 / Swagger 2 的 JSON，或选择文件；会生成一个新的集合。' }}
          </p>
          <CodeEditor
            v-model="importText"
            :language="importMode === 'openapi' ? 'json' : 'plaintext'"
            height="240px"
            aria-label="导入内容"
          />
          <div class="dialog-foot">
            <button v-if="importMode === 'openapi'" class="ghost" @click="pickOpenapi">选择 JSON 文件</button>
            <span class="grow" />
            <button class="ghost" @click="importOpen = false">取消</button>
            <button class="primary" @click="doImport">导入</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mask {
  position: fixed;
  inset: 0;
  z-index: 45;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.7);
}

.panel {
  width: min(1440px, calc(100vw - 40px));
  height: min(920px, calc(100vh - 40px));
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--line);
}

.panel-head h2 {
  margin: 0;
  font-size: 16px;
}

.panel-head p {
  margin: 3px 0 0;
  color: var(--muted);
  font-size: 12px;
}

.head-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.env-picker {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}

.env-picker select {
  width: 150px;
}

.body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr);
}

.sidebar {
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--line);
  background: var(--panel-2);
}

.side-head {
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-bottom: 1px solid var(--line);
}

.side-actions {
  display: flex;
  gap: 6px;
}

.side-actions button {
  flex: 1;
}

.tree {
  flex: 1;
  min-height: 90px;
  overflow: auto;
  padding: 6px;
}

.tree-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  cursor: pointer;
  font-size: 13px;
}

.tree-row:hover {
  background: #232b36;
}

.tree-row.active {
  background: #263240;
  color: var(--accent);
}

.tree-row.is-collection {
  cursor: grab;
}

.tree-row.is-collection .row-name {
  font-weight: 600;
}

.tree-row.dragging {
  opacity: 0.45;
  cursor: grabbing;
}

.tree-row.drop-before {
  box-shadow: inset 0 2px 0 var(--accent);
}

.tree-row.drop-after {
  box-shadow: inset 0 -2px 0 var(--accent);
}

.tree-row.drop-inside {
  background: rgba(61, 220, 151, 0.16);
  box-shadow: inset 0 0 0 1px var(--accent);
}

.caret {
  width: 16px;
  flex: none;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--muted);
  font-size: 11px;
}

.caret.placeholder {
  display: inline-block;
}

.dot {
  flex: none;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: 5px;
  font-size: 10px;
  background: #2b3442;
  color: var(--muted);
}

.dot.collection {
  background: var(--accent-dim);
  color: #eafff6;
}

.dot.folder {
  background: #3a3320;
  color: #e8c76a;
}

.row-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-copy,
.row-del {
  padding: 0 5px;
  border: none;
  background: transparent;
  color: var(--muted);
  opacity: 0;
}

.tree-row:hover .row-copy,
.tree-row:hover .row-del {
  opacity: 1;
}

.row-copy:hover {
  color: var(--accent);
}

.row-del:hover {
  color: var(--danger);
}

.method-badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10px;
  background: #2b3442;
  color: var(--muted);
  font-family: 'Cascadia Code', Consolas, monospace;
}

.method-badge.GET { color: #6fd3a6; }
.method-badge.POST { color: #e8c76a; }
.method-badge.PUT,
.method-badge.PATCH { color: #7fb4f5; }
.method-badge.DELETE { color: var(--danger); }

.side-empty {
  padding: 12px 8px;
  color: var(--muted);
  font-size: 12px;
}

.history {
  border-top: 1px solid var(--line);
  padding: 8px;
  max-height: 240px;
  overflow: auto;
}

.section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 6px 6px;
  color: var(--muted);
  font-size: 12px;
}

.history-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 6px;
  border: none;
  background: transparent;
  text-align: left;
  font-size: 12px;
}

.history-row:hover {
  background: #232b36;
}

.history-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.history-status {
  color: var(--accent);
}

.history-status.bad {
  color: var(--danger);
}

.workspace {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.error-bar {
  padding: 8px 14px;
  background: var(--error-bg);
  color: var(--error-text);
  border-bottom: 1px solid var(--error-border);
  font-size: 12px;
}

.doc-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 10px;
  border-bottom: 1px solid var(--line);
}

.doc-head h3 {
  margin: 0;
  font-size: 15px;
}

.doc-head p {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 12px;
}

.doc-actions {
  display: flex;
  gap: 6px;
}

.doc-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 16px 24px 40px;
  font-size: 13px;
  line-height: 1.65;
  user-select: text;
}

/* 列表 / 表格 / 响应内容可选中复制；树行保留不可选中，避免影响拖动 */
.response-head,
.request-meta,
.response-body,
.data-table,
.assert-list,
.run-row,
.history,
.example-item,
.env-list {
  user-select: text;
}

.tree-row {
  user-select: none;
}

.doc-body.empty {
  color: var(--muted);
}

.doc-body :deep(h2) {
  margin: 18px 0 8px;
  font-size: 20px;
}

.doc-body :deep(h3) {
  margin: 20px 0 8px;
  font-size: 16px;
  padding-bottom: 5px;
  border-bottom: 1px solid var(--line);
}

.doc-body :deep(h4) {
  margin: 14px 0 6px;
  font-size: 14px;
}

.doc-body :deep(p) {
  margin: 6px 0;
  color: var(--text);
}

.doc-body :deep(code) {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--accent);
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
}

.doc-body :deep(pre) {
  padding: 12px;
  border-radius: 8px;
  background: var(--code-bg);
  overflow: auto;
  font-size: 12px;
}

.doc-body :deep(pre code) {
  padding: 0;
  background: transparent;
  color: var(--code-text);
}

.doc-body :deep(table) {
  width: 100%;
  border-collapse: collapse;
  margin: 8px 0;
  font-size: 12px;
}

.doc-body :deep(th),
.doc-body :deep(td) {
  border: 1px solid var(--line);
  padding: 5px 8px;
  text-align: left;
}

.doc-body :deep(th) {
  background: var(--panel-2);
  color: var(--muted);
  font-weight: 600;
}

.doc-body :deep(a) {
  color: var(--accent);
}

.doc-body :deep(ul) {
  margin: 6px 0;
  padding-left: 20px;
}

.request-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px 6px;
}

.method-select {
  width: 96px;
}

.url-input {
  flex: 1;
  height: 34px;
  font-family: 'Cascadia Code', Consolas, monospace;
}

.request-bar button {
  height: 34px;
}

.request-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 16px 8px;
  color: var(--muted);
  font-size: 12px;
}

.dirty-dot {
  color: var(--warn);
}

.saved {
  color: var(--accent);
}

.shortcut {
  margin-left: auto;
}

.editor {
  min-height: 0;
  flex: 1.1;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
}

.tabs {
  display: flex;
  gap: 2px;
  padding: 8px 14px 0;
  border-bottom: 1px solid var(--line);
  overflow-x: auto;
}

.tabs button {
  border: none;
  border-bottom: 2px solid transparent;
  border-radius: 0;
  background: transparent;
  padding: 7px 10px;
  color: var(--muted);
}

.tabs button.active {
  color: var(--text);
  border-bottom-color: var(--accent);
}

.tabs.small {
  padding-top: 4px;
}

.tabs.small button {
  padding: 6px 9px;
  font-size: 12px;
}

.editor-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 12px 16px;
}

.pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.row {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
}

.field.grow {
  flex: 1;
}

.field input,
.field select {
  height: 31px;
}

.assert-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.assert-row input,
.assert-row select {
  height: 30px;
}

.assert-row .target {
  flex: 1;
  min-width: 130px;
}

.assert-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.help-trigger {
  font-size: 12px;
  color: var(--muted);
  cursor: help;
  user-select: none;
}

.help-trigger:hover,
.help-trigger:focus {
  color: var(--accent);
  outline: none;
}

.assert-help {
  position: fixed;
  z-index: 90;
  width: 370px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--panel);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
  font-size: 12px;
  line-height: 1.6;
  color: var(--text);
  pointer-events: none;
}

.assert-help p {
  margin: 0 0 5px;
}

.assert-help p:last-child {
  margin-bottom: 0;
}

.assert-help strong {
  color: var(--accent);
}

.assert-help code {
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--accent);
  font-family: 'Cascadia Code', Consolas, monospace;
}

.hint {
  margin: 2px 0 0;
  color: var(--muted);
  font-size: 11px;
  line-height: 1.5;
}

.check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}

.check-row input {
  width: 15px;
  height: 15px;
}

.response {
  min-height: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--line);
  background: var(--panel-2);
}

.response-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
}

.status-line {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.status-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--accent-dim);
  color: #eafff6;
  font-weight: 600;
  font-size: 11px;
}

.status-pill.bad {
  background: #4a1f24;
  color: #ffb3b7;
}

.muted {
  color: var(--muted);
}

.warn {
  color: var(--warn);
}

.response-tools {
  display: flex;
  gap: 6px;
}

.response-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 14px;
}

.empty {
  padding: 16px 4px;
  color: var(--muted);
  font-size: 12px;
}

.response-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  color: var(--code-text);
  user-select: text;
}

.response-text.small {
  max-height: 220px;
  overflow: auto;
}

.preview {
  max-width: 100%;
  border-radius: 8px;
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.data-table th,
.data-table td {
  border-bottom: 1px solid var(--line);
  padding: 5px 8px;
  text-align: left;
  vertical-align: top;
}

.data-table td.name {
  color: var(--accent);
  white-space: nowrap;
}

.data-table td.clip {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.console {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
  user-select: text;
}

.console .warn {
  color: var(--warn);
}

.console .error {
  color: var(--danger);
}

.assert-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.assert-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 5px 8px;
  border-radius: 6px;
  background: rgba(61, 220, 151, 0.08);
  font-size: 12px;
}

.assert-item.bad {
  background: rgba(255, 95, 104, 0.1);
}

.assert-mark {
  font-weight: 600;
  color: var(--accent);
}

.assert-item.bad .assert-mark {
  color: var(--danger);
}

.badge.bad {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: #4a1f24;
  color: #ffb3b7;
  font-size: 10px;
}

.run-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 4px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
}

.run-row .grow {
  flex: 1;
}

.examples {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.example-tools {
  display: flex;
  justify-content: flex-end;
}

.example-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 8px 10px;
  background: var(--panel);
}

.example-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.example-head button:first-of-type {
  margin-left: auto;
}

.example-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.example-item .header-input {
  min-height: 60px;
  resize: vertical;
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
}

.danger-text {
  color: var(--danger);
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.66);
}

.dialog {
  width: 420px;
  max-width: calc(100vw - 60px);
  max-height: calc(100vh - 80px);
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 18px 20px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
}

.dialog.wide {
  width: 680px;
}

.dialog h3 {
  margin: 0;
  font-size: 15px;
}

.dialog-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.grow {
  flex: 1;
}

.env-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.env-item {
  padding: 5px 10px;
  font-size: 12px;
}

.env-item.active {
  border-color: var(--accent-dim);
  color: var(--accent);
}

.mock-bar {
  display: flex;
  align-items: flex-end;
  gap: 10px;
}

.mock-port {
  width: 110px;
}

.mock-port input {
  height: 31px;
}

.mock-state {
  padding: 5px 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  color: var(--muted);
  font-size: 12px;
}

.mock-state.on {
  border-color: var(--accent-dim);
  color: var(--accent);
}

.mock-conflicts {
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--panel-2);
}

.mock-collections {
  display: grid;
  gap: 4px;
}

.mock-collection {
  display: grid;
  gap: 2px;
  padding-bottom: 6px;
  border-bottom: 1px solid color-mix(in srgb, var(--line) 60%, transparent);
}

.mock-collection:last-child {
  border-bottom: none;
}

.mock-collection-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.mock-collection-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-left: 12px;
  font-size: 12px;
}

.mock-collection-name {
  min-width: 90px;
  color: var(--text);
}

.mock-target-host {
  min-width: 140px;
  color: var(--text);
}

.mock-skipped {
  display: grid;
  gap: 2px;
}

.mock-skipped-row {
  color: var(--muted);
  font-size: 12px;
}

.mock-collection-row code,
.mock-duplicate-row code {
  overflow-wrap: anywhere;
}

.mock-collection-count {
  color: var(--muted);
  font-size: 12px;
}

.mock-duplicate {
  display: grid;
  gap: 2px;
}

.mock-duplicate + .mock-duplicate {
  margin-top: 6px;
}

.mock-duplicate-head {
  color: var(--text);
  font-size: 12px;
}

.mock-duplicate-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  color: var(--muted);
  font-size: 12px;
}

.mock-log-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--muted);
  font-size: 12px;
}

.mock-table td.clip {
  max-width: 180px;
}

.dialog code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--panel-2);
  font-family: 'Cascadia Code', Consolas, monospace;
  font-size: 12px;
}

@media (max-width: 900px) {
  .body {
    grid-template-columns: 220px minmax(0, 1fr);
  }

  .shortcut {
    display: none;
  }
}
</style>
