<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { askConfirm } from './confirm'
import SiteTasksDialog from './SiteTasksDialog.vue'
import { REWRITE_PRESETS, presetBlock } from '../../../shared/rewrite'
import { defaultSyncConfig, normalizeSyncConfig } from '../../../shared/sync'
import { defaultIndexFiles } from '../../../shared/site'
import { sanitizeNotes } from '../../../shared/notes'
import type { SiteConfig, SiteInput, SiteSyncConfig, SitesState, RewriteRule } from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<SitesState | null>(null)
const phpVersions = ref<string[]>([])
const nodeVersions = ref<string[]>([])
const wwwDir = ref('')
const busy = ref(false)
const error = ref('')

const showForm = ref(false)
const editingId = ref('')
const tasksSite = ref<SiteConfig | null>(null)
const syncFormOpen = ref(false)
const syncFormSiteId = ref('')
const syncFormSiteName = ref('')
const syncFormRoot = ref('')
const syncForm = ref<SiteSyncConfig>(defaultSyncConfig())
const syncError = ref('')
/** 手动端口与其他站点的同步配置冲突时，在输入框下即时提示 */
const syncPortHint = computed(() => {
  const port = Number(syncForm.value.port) || 0
  if (!port) return ''
  const other = state.value?.sites.find(
    (item) => item.id !== syncFormSiteId.value && item.syncConfig.port === port
  )
  return other ? `端口 ${port} 已被站点「${other.name}」的开发同步手动设置` : ''
})
const form = ref({
  name: '',
  domainsText: '',
  projectDir: '',
  publicDir: '',
  portText: defaultSitePort(),
  phpVersion: '',
  nodeVersion: '',
  indexFiles: defaultIndexFiles(false),
  extraConfig: presetBlock('none'),
  notes: '',
  ssl: false,
  sslPortText: ''
})

/** 项目信息富文本：contenteditable 只在打开表单时写入一次，输入过程不重渲染以免光标跳动 */
const notesRef = ref<HTMLDivElement | null>(null)

function setNotesHtml(html: string): void {
  void nextTick(() => {
    if (notesRef.value) notesRef.value.innerHTML = html
  })
}

function syncNotes(): void {
  form.value.notes = notesRef.value?.innerHTML ?? ''
}

function execNotes(command: string): void {
  notesRef.value?.focus()
  document.execCommand(command, false)
  syncNotes()
}

const NOTES_BLOCK_SELECTOR = 'p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre'

/** 选区覆盖到的叶子块（不再包含其他块），按文档顺序返回；纯文本内容返回编辑器本身 */
function notesBlocks(range: Range): HTMLElement[] {
  const editor = notesRef.value
  if (!editor) return []
  const all = Array.from(editor.querySelectorAll<HTMLElement>(NOTES_BLOCK_SELECTOR))
  const leaves = all.filter((el) => !el.querySelector(NOTES_BLOCK_SELECTOR))
  const hit = leaves.filter((el) => range.intersectsNode(el))
  return hit.length ? hit : [editor]
}

function notesTextNode(block: HTMLElement): Text | null {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT)
  return walker.nextNode() as Text | null
}

function indentNotesBlock(block: HTMLElement): void {
  const text = notesTextNode(block)
  if (text) text.insertData(0, '\u00a0\u00a0\u00a0\u00a0')
  else block.textContent = '\u00a0\u00a0\u00a0\u00a0'
}

function outdentNotesBlock(block: HTMLElement): void {
  const text = notesTextNode(block)
  if (!text) return
  const match = /^(?:\u00a0| )[^\S\r\n]*/.exec(text.data)
  if (!match) return
  text.deleteData(0, Math.min(4, match[0].length))
}

/**
 * 编辑器内拦截 Tab：列表里缩进 / 反缩进；普通内容按段落整体加四个空格缩进
 * （多行选中时逐行处理，不覆盖选中的文字），Shift+Tab 去掉行首缩进。
 */
function onNotesKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab') return
  const editor = notesRef.value
  const selection = window.getSelection()
  if (!editor || !selection || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  if (!editor.contains(range.commonAncestorContainer)) return
  event.preventDefault()

  const inList =
    document.queryCommandState('insertUnorderedList') || document.queryCommandState('insertOrderedList')
  if (inList) {
    document.execCommand(event.shiftKey ? 'outdent' : 'indent')
    syncNotes()
    return
  }

  if (range.collapsed && !event.shiftKey) {
    document.execCommand('insertText', false, '\u00a0\u00a0\u00a0\u00a0')
    syncNotes()
    return
  }

  const blocks = notesBlocks(range)
  for (const block of blocks) {
    if (event.shiftKey) outdentNotesBlock(block)
    else indentNotesBlock(block)
  }
  // 重新选中受影响的整段，避免光标落到被改动的行首
  const next = document.createRange()
  next.setStart(blocks[0], 0)
  const last = blocks[blocks.length - 1]
  next.setEnd(last, last.childNodes.length)
  selection.removeAllRanges()
  selection.addRange(next)
  syncNotes()
}

/** 常用片段下拉：选中后追加到 extraConfig，不覆盖已有内容 */
const snippet = ref<RewriteRule | ''>('')
const SNIPPET_OPTIONS: RewriteRule[] = ['none', 'thinkphp', 'laravel', 'wordpress']

function insertSnippet(): void {
  const rule = snippet.value
  if (!rule) return
  const block = presetBlock(rule)
  form.value.extraConfig = form.value.extraConfig.trim()
    ? `${form.value.extraConfig.trimEnd()}\n\n${block}`
    : block
  snippet.value = ''
}

/** 列表里默认只显示关键列，项目目录 / index / HTTPS / Nginx 配置点开再看 */
const expandedId = ref('')

function toggleDetail(id: string): void {
  expandedId.value = expandedId.value === id ? '' : id
}

function openTasks(site: SiteConfig): void {
  tasksSite.value = site
}

function forwardToast(text: string, type: 'ok' | 'err'): void {
  emit('toast', text, type)
}

/** 分面筛选里的「不限」取值；PHP 版本 / Node 版本的空串本身有意义（静态站、未绑定） */
const ANY = '*'

const filter = ref('')
const facetPhp = ref(ANY)
const facetNode = ref(ANY)
const facetSsl = ref(ANY)
const facetSync = ref(ANY)

/** 筛选项按现有站点里的实际取值生成，避免列出没站点在用的版本 */
const phpFacets = computed(() =>
  [...new Set((state.value?.sites ?? []).map((site) => site.phpVersion))].sort()
)
const nodeFacets = computed(() =>
  [...new Set((state.value?.sites ?? []).map((site) => site.nodeVersion))].sort()
)

/** 项目信息是富文本，取值时先过滤再剥标签，只按纯文本参与匹配 */
function notesText(html: string): string {
  return sanitizeNotes(html)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
}

/** 关键词匹配的全部字段：站点名、域名、目录、PHP / Node 版本、端口、index、项目信息、协议与同步状态 */
function siteKeywords(site: SiteConfig): string[] {
  const sync = syncOf(site.id)
  const sslLabel = site.ssl ? 'https ssl 已启用' : 'http 未启用'
  return [
    site.name,
    ...site.domains,
    site.projectDir,
    site.publicDir,
    site.phpVersion || '纯静态',
    site.nodeVersion || '未绑定',
    String(site.port),
    site.indexFiles || defaultIndexFiles(Boolean(site.phpVersion)),
    notesText(site.notes),
    sslLabel,
    sync ? '开发同步 已开启' : '开发同步 未开启',
    sync?.localUrl ?? ''
  ]
}

const filteredSites = computed(() => {
  const keyword = filter.value.trim().toLowerCase()
  const sites = state.value?.sites ?? []
  return sites.filter((site) => {
    if (facetPhp.value !== ANY && site.phpVersion !== facetPhp.value) return false
    if (facetNode.value !== ANY && site.nodeVersion !== facetNode.value) return false
    if (facetSsl.value === 'on' && !site.ssl) return false
    if (facetSsl.value === 'off' && site.ssl) return false
    const syncing = Boolean(syncOf(site.id))
    if (facetSync.value === 'on' && !syncing) return false
    if (facetSync.value === 'off' && syncing) return false
    if (!keyword) return true
    return siteKeywords(site).some((value) => value.toLowerCase().includes(keyword))
  })
})

const hasFilter = computed(
  () =>
    Boolean(filter.value.trim()) ||
    facetPhp.value !== ANY ||
    facetNode.value !== ANY ||
    facetSsl.value !== ANY ||
    facetSync.value !== ANY
)

function clearFilters(): void {
  filter.value = ''
  facetPhp.value = ANY
  facetNode.value = ANY
  facetSsl.value = ANY
  facetSync.value = ANY
}

const hostsHint = computed(() => {
  const hosts = state.value?.hosts
  if (!hosts) return ''
  if (!hosts.writable) return `需要以管理员身份运行 DevDock 才能写入 hosts（可复制内容手动添加），已托管 ${hosts.managed.length} 个域名`
  return `hosts 可写，已托管 ${hosts.managed.length} 个域名`
})

const nginxHint = computed(() => {
  const info = state.value
  if (!info) return ''
  return `Nginx 监听 ${info.nginxPort} 端口${info.nginxPort === 80 ? '' : '（访问站点要带 :端口）'}；HTTPS 端口 ${info.sslPort}`
})

/** 新建站点默认端口跟随 Nginx HTTP 端口 */
function defaultSitePort(): string {
  return String(state.value?.nginxPort || 80)
}

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

async function load(): Promise<void> {
  error.value = ''
  busy.value = true
  try {
    state.value = await window.api.sitesList()
  } catch (err) {
    error.value = humanize(err)
  } finally {
    busy.value = false
  }
}

async function loadPhp(): Promise<void> {
  try {
    const snapshot = await window.api.getState()
    phpVersions.value = snapshot.installed.php
    wwwDir.value = snapshot.wwwDir
    if (!form.value.phpVersion) form.value.phpVersion = snapshot.active.php
  } catch {
    // 主状态读取失败不影响站点列表
  }
}

async function loadNode(): Promise<void> {
  try {
    const node = await window.api.nodeState()
    nodeVersions.value = node.versions.map((item) => item.version)
  } catch {
    // Node 状态读取失败时站点表单仍可用，只是不显示可选版本
  }
}

async function action(task: () => Promise<SitesState>, success: string): Promise<boolean> {
  error.value = ''
  busy.value = true
  try {
    state.value = await task()
    emit('toast', success, 'ok')
    return true
  } catch (err) {
    error.value = humanize(err)
    return false
  } finally {
    busy.value = false
  }
}

function resetForm(): void {
  const firstPhp = phpVersions.value[0] ?? ''
  editingId.value = ''
  form.value = {
    name: '',
    domainsText: '',
    projectDir: '',
    publicDir: '',
    portText: defaultSitePort(),
    phpVersion: firstPhp,
    nodeVersion: '',
    indexFiles: defaultIndexFiles(Boolean(firstPhp)),
    extraConfig: presetBlock('none'),
    notes: '',
    ssl: false,
    sslPortText: ''
  }
  snippet.value = ''
}

/** 切换 PHP / 纯静态时，index 顺序自动改成该模式的默认值 */
function onPhpVersionChange(): void {
  form.value.indexFiles = defaultIndexFiles(Boolean(form.value.phpVersion))
}

function startCreate(): void {
  resetForm()
  showForm.value = true
  setNotesHtml('')
}

/** 从新建 / 编辑表单返回站点列表；不会关闭整个站点管理面板 */
function cancelForm(): void {
  showForm.value = false
  resetForm()
}

function startEdit(id: string): void {
  const site = state.value?.sites.find((item) => item.id === id)
  if (!site) return
  editingId.value = site.id
  form.value = {
    name: site.name,
    domainsText: site.domains.join(', '),
    projectDir: site.projectDir,
    publicDir: site.publicDir,
    portText: String(site.port),
    phpVersion: site.phpVersion,
    nodeVersion: site.nodeVersion ?? '',
    indexFiles: site.indexFiles || defaultIndexFiles(Boolean(site.phpVersion)),
    extraConfig: site.extraConfig ?? '',
    notes: site.notes ?? '',
    ssl: site.ssl,
    sslPortText: site.sslPort ? String(site.sslPort) : ''
  }
  snippet.value = ''
  showForm.value = true
  setNotesHtml(site.notes ?? '')
}

async function pickProjectDir(): Promise<void> {
  try {
    const picked = await window.api.sitesPickRoot()
    if (picked) form.value.projectDir = picked
  } catch (err) {
    error.value = humanize(err)
  }
}

async function submit(): Promise<void> {
  const domains = form.value.domainsText
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (!domains.length) {
    error.value = '至少填写一个域名'
    return
  }
  // 端口输入框是 type="number"，Vue 会把 v-model 值转成数字，这里统一按字符串处理
  const port = Number(String(form.value.portText).trim())
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    error.value = '端口需为 1-65535 之间的整数（默认跟随 Nginx HTTP 端口）'
    return
  }
  // HTTPS 端口留空即跟随全局；填了只对该站点生效
  const sslPortText = String(form.value.sslPortText).trim()
  const sslPort = sslPortText ? Number(sslPortText) : undefined
  if (sslPort !== undefined && (!Number.isInteger(sslPort) || sslPort < 1 || sslPort > 65535)) {
    error.value = 'HTTPS 端口需为 1-65535 之间的整数，留空即跟随全局 HTTPS 端口'
    return
  }
  if (sslPort !== undefined && sslPort === port) {
    error.value = `HTTPS 端口不能与本站点 HTTP 端口（${port}）相同`
    return
  }
  const input: SiteInput = {
    id: editingId.value || undefined,
    name: form.value.name.trim(),
    domains,
    projectDir: form.value.projectDir.trim(),
    publicDir: form.value.publicDir.trim(),
    phpVersion: form.value.phpVersion,
    nodeVersion: form.value.nodeVersion,
    indexFiles: form.value.indexFiles,
    extraConfig: form.value.extraConfig,
    notes: notesRef.value?.innerHTML ?? form.value.notes,
    ssl: form.value.ssl,
    sslPort,
    port
  }
  const done = await action(() => window.api.sitesSave(input), editingId.value ? '站点已更新' : '站点已创建')
  if (done) {
    showForm.value = false
    resetForm()
    await loadPhp()
  }
}

async function remove(id: string): Promise<void> {
  const site = state.value?.sites.find((item) => item.id === id)
  if (!site) return
  if (!(await askConfirm(`删除站点「${site.name}」？不会删除站点目录与文件。`, { danger: true, okText: '删除' }))) return
  const done = await action(() => window.api.sitesRemove(id), '站点已删除')
  if (done && editingId.value === id) {
    showForm.value = false
    resetForm()
  }
}

async function open(id: string): Promise<void> {
  try {
    await window.api.sitesOpen(id)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function openRoot(id: string): Promise<void> {
  try {
    await window.api.sitesOpenRoot(id)
  } catch (err) {
    error.value = humanize(err)
  }
}

function syncOf(id: string) {
  return state.value?.syncs[id]
}

function hostOf(url: string): string {
  return url.replace(/^https?:\/\//, '')
}

/** 开启 / 关闭站点的开发同步（BrowserSync 代理站点、监听项目目录） */
async function toggleSync(id: string, event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const enabled = input.checked
  const done = await action(
    () => window.api.sitesSync(id, enabled),
    enabled ? '开发同步已开启' : '开发同步已关闭'
  )
  if (!done) input.checked = !enabled
}

/** 同步配置里的访问路径，统一补前导斜杠 */
function syncPath(id: string): string {
  const startPath = syncOf(id)?.startPath ?? ''
  if (!startPath) return ''
  return startPath.startsWith('/') ? startPath : `/${startPath}`
}

/** 打开同步地址：withPath 为 false 打开站点根，true 追加配置的访问路径 */
async function openSyncUrl(id: string, url: string, withPath: boolean): Promise<void> {
  const suffix = withPath ? syncPath(id) : ''
  try {
    await window.api.openUrl(`${url}${suffix}`)
  } catch (err) {
    error.value = humanize(err)
  }
}

async function copyAddress(url: string): Promise<void> {
  try {
    await window.api.copyText(url)
    emit('toast', '地址已复制', 'ok')
  } catch (err) {
    error.value = humanize(err)
  }
}

function openSyncConfig(id: string): void {
  const site = state.value?.sites.find((item) => item.id === id)
  if (!site) return
  syncFormSiteId.value = id
  syncFormSiteName.value = site.name
  syncFormRoot.value = site.projectDir
  syncForm.value = normalizeSyncConfig(site.syncConfig)
  syncError.value = ''
  if (!syncForm.value.watchFiles.length) syncForm.value.watchFiles = ['']
  if (!syncForm.value.ignored.length) syncForm.value.ignored = ['']
  syncFormOpen.value = true
}

function addWatch(): void {
  syncForm.value.watchFiles.push('')
}

function removeWatch(index: number): void {
  syncForm.value.watchFiles.splice(index, 1)
  if (!syncForm.value.watchFiles.length) syncForm.value.watchFiles.push('')
}

function addIgnored(): void {
  syncForm.value.ignored.push('')
}

function removeIgnored(index: number): void {
  syncForm.value.ignored.splice(index, 1)
  if (!syncForm.value.ignored.length) syncForm.value.ignored.push('')
}

async function submitSyncConfig(): Promise<void> {
  const config = normalizeSyncConfig(syncForm.value)
  syncError.value = ''
  if (syncPortHint.value) {
    syncError.value = `${syncPortHint.value}，请换一个端口或设为 0（自动分配）`
    return
  }
  busy.value = true
  try {
    state.value = await window.api.sitesSaveSyncConfig(syncFormSiteId.value, config)
    emit('toast', '同步配置已保存', 'ok')
    syncFormOpen.value = false
  } catch (err) {
    syncError.value = humanize(err)
  } finally {
    busy.value = false
  }
}

async function applyHosts(): Promise<void> {
  const done = await action(() => window.api.sitesApplyHosts(), 'hosts 已更新')
  if (!done) return
}

async function restoreHosts(): Promise<void> {
  if (!(await askConfirm('用最近的 hosts 备份覆盖当前 hosts？'))) return
  await action(() => window.api.sitesRestoreHosts(), 'hosts 已恢复')
}

async function copyHosts(): Promise<void> {
  try {
    const text = await window.api.sitesHostsPreview()
    if (!text) {
      error.value = '还没有站点，hosts 无需添加'
      return
    }
    await window.api.copyText(text)
    emit('toast', 'hosts 行已复制', 'ok')
  } catch (err) {
    error.value = humanize(err)
  }
}

onMounted(async () => {
  await load()
  await loadPhp()
  await loadNode()
})
</script>

<template>
  <div class="site-mask">
    <section class="site-panel">
      <header class="panel-head">
        <div>
          <h2>站点管理</h2>
          <span class="hint">{{ nginxHint }}</span>
        </div>
        <div class="head-actions">
          <button class="ghost tiny" :disabled="busy" @click="load">刷新</button>
          <button class="ghost tiny" @click="showForm ? cancelForm() : emit('close')">
            {{ showForm ? '返回列表' : '关闭' }}
          </button>
        </div>
      </header>

      <div class="hosts-bar">
        <span class="hosts-state" :class="{ ok: state?.hosts.writable }">
          {{ state?.hosts.path }} · {{ hostsHint }}
        </span>
        <span class="spacer" />
        <button class="ghost tiny" :disabled="busy" @click="applyHosts">写入 hosts</button>
        <button class="ghost tiny" :disabled="busy || !state?.hosts.backup" @click="restoreHosts">恢复 hosts</button>
        <button class="ghost tiny" :disabled="busy" @click="copyHosts">复制 hosts 行</button>
        <button class="primary tiny" :disabled="busy" @click="startCreate">新建站点</button>
      </div>

      <div v-if="error" class="error-bar">{{ error }}</div>

      <div class="panel-body">
        <div v-if="showForm" class="site-form">
          <h3>{{ editingId ? '编辑站点' : '新建站点' }}</h3>
          <div class="form-grid">
            <label>
              名称
              <input v-model="form.name" placeholder="留空用主域名" />
            </label>
            <label>
              域名（逗号或换行分隔）
              <textarea
                v-model="form.domainsText"
                class="domains"
                rows="3"
                placeholder="每行一个域名，也可用逗号分隔，例如 devdock.test, www.devdock.test"
              />
            </label>
            <label class="wide">
              项目目录
              <span class="row-inline">
                <input v-model="form.projectDir" :placeholder="`留空自动创建 ${wwwDir}\\<主域名>`" />
                <button class="ghost tiny" @click="pickProjectDir">选择</button>
              </span>
            </label>
            <label>
              网站子目录
              <input v-model="form.publicDir" placeholder="如 public；留空表示项目目录本身" />
            </label>
            <label>
              HTTP 端口
              <input v-model="form.portText" type="number" min="1" max="65535" :placeholder="defaultSitePort()" />
            </label>
            <label>
              PHP 版本
              <select v-model="form.phpVersion" @change="onPhpVersionChange">
                <option value="">不使用 PHP（纯静态）</option>
                <option v-for="version in phpVersions" :key="version" :value="version">{{ version }}</option>
              </select>
            </label>
            <label>
              Node 版本（可选，仅记录）
              <select v-model="form.nodeVersion">
                <option value="">不绑定</option>
                <option v-for="version in nodeVersions" :key="version" :value="version">{{ version }}</option>
              </select>
            </label>
            <label>
              index 文件（空格分隔）
              <input v-model="form.indexFiles" :placeholder="defaultIndexFiles(Boolean(form.phpVersion))" />
            </label>
            <label class="wide">
              <span class="row-inline">
                <span>Nginx 配置（写入 server {} 内）</span>
                <select v-model="snippet" @change="insertSnippet">
                  <option value="">插入常用片段…</option>
                  <option v-for="rule in SNIPPET_OPTIONS" :key="rule" :value="rule">
                    {{ REWRITE_PRESETS[rule].label }}
                  </option>
                </select>
              </span>
              <textarea
                v-model="form.extraConfig"
                rows="8"
                spellcheck="false"
                placeholder="location / { try_files $uri $uri/ =404; }"
              />
            </label>
            <div class="wide notes-field">
              <span class="field-label">项目信息（服务器、线上 / 测试域名等，可留空）</span>
              <div class="notes-toolbar">
                <button type="button" class="ghost tiny" title="加粗" @mousedown.prevent="execNotes('bold')"><b>B</b></button>
                <button type="button" class="ghost tiny" title="斜体" @mousedown.prevent="execNotes('italic')"><i>I</i></button>
                <button type="button" class="ghost tiny" title="下划线" @mousedown.prevent="execNotes('underline')"><u>U</u></button>
                <button type="button" class="ghost tiny" title="清除格式" @mousedown.prevent="execNotes('removeFormat')">清除格式</button>
              </div>
              <div
                ref="notesRef"
                class="notes-editor"
                contenteditable="true"
                spellcheck="false"
                data-placeholder="例如：生产服务器 1.2.3.4（root/端口）；线上域名 example.com；测试域名 test.example.com"
                @input="syncNotes"
                @keydown="onNotesKeydown"
              />
            </div>
            <label>
              HTTPS
              <span class="row-inline">
                <input v-model="form.ssl" type="checkbox" />
                <input
                  v-model="form.sslPortText"
                  type="number"
                  min="1"
                  max="65535"
                  :disabled="!form.ssl"
                  :placeholder="`留空跟随全局 ${state?.sslPort ?? 443}`"
                  aria-label="站点 HTTPS 端口"
                />
              </span>
            </label>
          </div>
          <p class="tip">
            端口为必填项，默认跟随 Nginx HTTP 端口；PHP 选择「不使用 PHP」时站点为纯静态，.php 请求直接返回 404。勾选 HTTPS 后自签证书启用，HTTPS 端口留空即跟随「Nginx 参数」里的全局端口（默认 443），填了就只对该站点生效，多个站点可以共用一个 HTTPS 端口。上面的配置会原样写入该站点 server 块内，可用于 location /、伪静态规则、额外 location、header 等；「插入常用片段」只是把模板追加到文本框，不会覆盖已写内容。保存前会跑 nginx -t 校验，写错时保留原配置并提示错误行。
          </p>
          <div class="form-actions">
            <button class="ghost tiny" @click="cancelForm">取消</button>
            <button class="primary" :disabled="busy" @click="submit">保存</button>
          </div>
        </div>

        <div v-else class="site-list">
          <div class="list-toolbar">
            <input
              v-model="filter"
              class="filter-input"
              type="search"
              placeholder="筛选：站点名 / 域名 / 目录 / PHP / Node / 端口 / index / 项目信息"
              aria-label="筛选站点"
            />
            <select v-model="facetPhp" class="filter-select" aria-label="按 PHP 版本筛选">
              <option :value="ANY">全部 PHP</option>
              <option v-for="version in phpFacets" :key="`php-${version}`" :value="version">
                {{ version || '纯静态' }}
              </option>
            </select>
            <select v-model="facetNode" class="filter-select" aria-label="按 Node 版本筛选">
              <option :value="ANY">全部 Node</option>
              <option v-for="version in nodeFacets" :key="`node-${version}`" :value="version">
                {{ version || '未绑定' }}
              </option>
            </select>
            <select v-model="facetSsl" class="filter-select" aria-label="按协议筛选">
              <option :value="ANY">全部协议</option>
              <option value="on">HTTPS</option>
              <option value="off">HTTP</option>
            </select>
            <select v-model="facetSync" class="filter-select" aria-label="按开发同步筛选">
              <option :value="ANY">同步不限</option>
              <option value="on">已开同步</option>
              <option value="off">未开同步</option>
            </select>
            <span class="muted">
              {{ hasFilter ? `${filteredSites.length} / ${state?.sites.length ?? 0} 个站点` : `共 ${state?.sites.length ?? 0} 个站点` }}
            </span>
            <button v-if="hasFilter" class="ghost tiny" @click="clearFilters">清除筛选</button>
          </div>
          <table v-if="state?.sites.length">
            <thead>
              <tr>
                <th class="name-col">站点</th>
                <th>域名</th>
                <th>端口</th>
                <th>PHP</th>
                <th>开发同步</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="site in filteredSites" :key="site.id">
              <tr>
                <td class="name-cell">
                  <button
                    class="row-toggle"
                    :aria-expanded="expandedId === site.id"
                    :title="expandedId === site.id ? '收起详情' : '展开详情'"
                    @click="toggleDetail(site.id)"
                  >
                    <span class="caret">{{ expandedId === site.id ? '▾' : '▸' }}</span>
                    {{ site.name }}
                  </button>
                </td>
                <td>{{ site.domains.join(', ') }}</td>
                <td>{{ site.port }}</td>
                <td>{{ site.phpVersion || '纯静态' }}</td>
                <td class="sync-cell">
                  <div class="sync-inline">
                    <label class="sync-toggle">
                      <input
                        type="checkbox"
                        :checked="Boolean(syncOf(site.id))"
                        :disabled="busy"
                        @change="toggleSync(site.id, $event)"
                      />
                      同步
                    </label>
                    <button
                      class="icon-btn"
                      title="开发同步配置"
                      aria-label="开发同步配置"
                      @click="openSyncConfig(site.id)"
                    >
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="3" />
                        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                      </svg>
                    </button>
                  </div>
                </td>
                <td class="actions">
                  <button class="ghost tiny" @click="open(site.id)">打开</button>
                  <button class="ghost tiny" @click="openRoot(site.id)">目录</button>
                  <button class="ghost tiny" @click="openTasks(site)">任务</button>
                  <button class="ghost tiny" @click="startEdit(site.id)">编辑</button>
                  <button class="danger tiny" :disabled="busy" @click="remove(site.id)">删除</button>
                </td>
              </tr>
              <tr v-if="expandedId === site.id" class="detail-row">
                <td colspan="6">
                  <div class="detail-grid">
                    <div class="detail-item wide">
                      <span class="detail-label">项目目录</span>
                      <span class="path">{{ site.projectDir }}</span>
                    </div>
                    <div class="detail-item">
                      <span class="detail-label">网站子目录</span>
                      <span>{{ site.publicDir || '（项目目录本身）' }}</span>
                    </div>
                    <div v-if="site.nodeVersion" class="detail-item">
                      <span class="detail-label">Node 版本</span>
                      <span>{{ site.nodeVersion }}</span>
                    </div>
                    <div class="detail-item">
                      <span class="detail-label">index 文件</span>
                      <span>{{ site.indexFiles || defaultIndexFiles(Boolean(site.phpVersion)) }}</span>
                    </div>
                    <div class="detail-item">
                      <span class="detail-label">HTTPS</span>
                      <span>{{ site.ssl ? `已启用（端口 ${site.sslPort ?? state?.sslPort ?? 443}）` : '未启用' }}</span>
                    </div>
                    <div v-if="site.notes.trim()" class="detail-item wide">
                      <span class="detail-label">项目信息</span>
                      <div class="detail-notes" v-html="sanitizeNotes(site.notes)" />
                    </div>
                    <div v-if="syncOf(site.id)" class="detail-item wide">
                      <span class="detail-label">开发同步地址</span>
                      <div class="sync-address">
                        <div class="address-row">
                          <button class="link" @click="openSyncUrl(site.id, syncOf(site.id)!.localUrl, false)">
                            {{ hostOf(syncOf(site.id)!.localUrl) }}
                          </button>
                          <span class="address-tag">本机</span>
                          <button
                            v-if="syncPath(site.id)"
                            class="ghost tiny"
                            :title="`打开 ${syncOf(site.id)!.localUrl}${syncPath(site.id)}`"
                            @click="openSyncUrl(site.id, syncOf(site.id)!.localUrl, true)"
                          >
                            带路径
                          </button>
                          <button class="ghost tiny" @click="copyAddress(syncOf(site.id)!.localUrl)">复制</button>
                        </div>
                        <div v-for="url in syncOf(site.id)!.lanUrls" :key="url" class="address-row">
                          <button class="link" @click="openSyncUrl(site.id, url, false)">{{ hostOf(url) }}</button>
                          <span class="address-tag">局域网</span>
                          <button
                            v-if="syncPath(site.id)"
                            class="ghost tiny"
                            :title="`打开 ${url}${syncPath(site.id)}`"
                            @click="openSyncUrl(site.id, url, true)"
                          >
                            带路径
                          </button>
                          <button class="ghost tiny" @click="copyAddress(url)">复制</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </td>
              </tr>
              </template>
            </tbody>
          </table>
          <p v-if="state?.sites.length && !filteredSites.length" class="empty">没有匹配的站点。</p>
          <p v-if="!state?.sites.length" class="empty">还没有站点，点右上角「新建站点」添加。</p>
        </div>
      </div>

      <footer class="panel-foot">
        <span class="muted">hosts 修改会先备份到 config/hosts.bak-*；没有管理员权限时可复制 hosts 行手动添加。</span>
      </footer>
    </section>
  </div>

  <div v-if="syncFormOpen" class="sync-mask">
    <div class="sync-dialog">
      <h3>开发同步配置 · {{ syncFormSiteName }}</h3>
      <div v-if="syncError" class="sync-error">{{ syncError }}</div>
      <div class="sync-form">
        <label>监听目录 / 文件</label>
        <div v-for="(item, index) in syncForm.watchFiles" :key="`watch-${index}`" class="row">
          <input
            v-model="syncForm.watchFiles[index]"
            :placeholder="`留空监听项目目录；也可填 ${syncFormRoot}\\dist 或相对路径`"
          />
          <button class="ghost tiny" @click="removeWatch(index)">-</button>
        </div>
        <button class="ghost tiny add" @click="addWatch">+ 添加监听目录</button>

        <label>忽略规则（glob）</label>
        <div v-for="(item, index) in syncForm.ignored" :key="`ignore-${index}`" class="row">
          <input v-model="syncForm.ignored[index]" placeholder="例如 **/cache/**" />
          <button class="ghost tiny" @click="removeIgnored(index)">-</button>
        </div>
        <button class="ghost tiny add" @click="addIgnored">+ 添加忽略规则</button>

        <label>多设备同步（ghostMode）</label>
        <div class="checks">
          <label><input v-model="syncForm.ghostMode.clicks" type="checkbox" /> 点击</label>
          <label><input v-model="syncForm.ghostMode.forms" type="checkbox" /> 表单</label>
          <label><input v-model="syncForm.ghostMode.scroll" type="checkbox" /> 滚动</label>
          <label><input v-model="syncForm.ghostMode.location" type="checkbox" /> 跳转</label>
        </div>

        <div class="grid-2">
          <label>
            端口（0 = 自动 3000 起）
            <input v-model.number="syncForm.port" type="number" min="0" max="65535" placeholder="0" />
            <span v-if="syncPortHint" class="sync-hint">{{ syncPortHint }}</span>
          </label>
          <label>
            访问路径
            <input v-model="syncForm.startPath" placeholder="例如 /index.php，留空访问根路径" />
          </label>
        </div>

        <label class="inline">
          <input v-model="syncForm.lan" type="checkbox" />
          允许局域网访问（监听 0.0.0.0）
        </label>
      </div>
      <div class="sync-actions">
        <button class="ghost tiny" @click="syncFormOpen = false">取消</button>
        <button class="primary" :disabled="busy" @click="submitSyncConfig">保存</button>
      </div>
    </div>
  </div>

  <SiteTasksDialog
    v-if="tasksSite"
    :site="tasksSite"
    @close="tasksSite = null"
    @toast="forwardToast"
  />
</template>

<style scoped>
.site-mask {
  position: fixed;
  inset: 0;
  z-index: 40;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.7);
}

.site-panel {
  width: min(1100px, 94vw);
  height: 82vh;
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

.hint {
  font-size: 12px;
  color: var(--muted);
}

.head-actions {
  display: flex;
  gap: 8px;
}

.hosts-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 20px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--muted);
}

.hosts-state.ok {
  color: var(--accent);
}

.spacer {
  flex: 1;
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
  overflow: auto;
  padding: 16px 20px;
}

.site-list table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.list-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.filter-input {
  width: min(340px, 100%);
  padding: 6px 10px;
  font-size: 12.5px;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  outline: none;
}

.filter-input:focus {
  border-color: var(--accent);
}

.filter-select {
  padding: 6px 8px;
  font-size: 12.5px;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--line);
  border-radius: 8px;
  outline: none;
}

.filter-select:focus {
  border-color: var(--accent);
}

.site-list th,
.site-list td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}

.site-list th {
  color: var(--muted);
  font-weight: 500;
  font-size: 12px;
}

.path {
  max-width: 280px;
  word-break: break-all;
  color: var(--code-text);
}

.name-col {
  width: 180px;
}

.name-cell {
  white-space: nowrap;
}

.row-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font-size: 12.5px;
  cursor: pointer;
}

.row-toggle:hover {
  color: var(--accent);
}

.caret {
  width: 12px;
  color: var(--muted);
  font-size: 11px;
  line-height: 1;
}

.detail-row td {
  background: rgba(255, 255, 255, 0.02);
  padding: 12px 14px 14px 26px;
}

.detail-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 24px;
}

.detail-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 12px;
}

.detail-item.wide {
  grid-column: span 2;
}

.detail-label {
  color: var(--muted);
  font-size: 11px;
}

.actions {
  display: flex;
  gap: 6px;
  white-space: nowrap;
}

.sync-cell {
  white-space: nowrap;
}

.sync-inline {
  display: flex;
  align-items: center;
  gap: 8px;
}

.sync-toggle {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.icon-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 3px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
}

.icon-btn:hover {
  color: var(--text);
  border-color: var(--line);
  background: rgba(255, 255, 255, 0.05);
}

.sync-address {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}

.address-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.address-tag {
  color: var(--muted);
  font-size: 11px;
}

.sync-address .link {
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
}

.sync-address .link:hover {
  text-decoration: underline;
}

.sync-mask {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.72);
}

.sync-dialog {
  width: min(560px, 92vw);
  max-height: 86vh;
  overflow: auto;
  padding: 20px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}

.sync-dialog h3 {
  margin: 0 0 14px;
  font-size: 15px;
}

.sync-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.sync-error {
  margin: 0 0 10px;
  padding: 8px 12px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
}

.sync-hint {
  font-size: 11px;
  color: var(--error-text);
  line-height: 1.4;
}

.sync-form > label {
  font-size: 11.5px;
  color: var(--muted);
  margin-top: 6px;
}

.sync-form .row {
  display: flex;
  gap: 6px;
}

.sync-form .row input {
  flex: 1;
  min-width: 0;
}

.sync-form .add {
  align-self: flex-start;
}

.sync-form .checks {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.sync-form .checks label,
.sync-form label.inline {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text);
}

.sync-form .grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.sync-form .grid-2 label {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 11.5px;
  color: var(--muted);
}

.sync-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.empty {
  color: var(--muted);
  font-size: 12.5px;
  padding: 24px 0;
}

.site-form h3 {
  margin: 0 0 14px;
  font-size: 14px;
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px 16px;
}

.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
}

.form-grid label.wide {
  grid-column: span 2;
}

.form-grid label.inline {
  flex-direction: row;
  align-items: center;
  gap: 8px;
}

.notes-field {
  grid-column: span 2;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
}

.notes-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
}

.notes-toolbar button {
  min-width: 28px;
}

.notes-editor {
  min-height: 110px;
  max-height: 220px;
  overflow: auto;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
  line-height: 1.7;
  outline: none;
}

.notes-editor:focus {
  border-color: var(--accent);
}

.notes-editor:empty::before {
  content: attr(data-placeholder);
  color: var(--muted);
  pointer-events: none;
}

.notes-editor p {
  margin: 0 0 4px;
}

.notes-editor ul,
.notes-editor ol {
  margin: 0 0 4px;
  padding-left: 20px;
}

.notes-editor a {
  color: var(--accent);
}

.detail-notes {
  font-size: 12.5px;
  line-height: 1.7;
  color: var(--text);
  word-break: break-word;
}

.detail-notes p {
  margin: 0 0 4px;
}

.detail-notes ul,
.detail-notes ol {
  margin: 0 0 4px;
  padding-left: 20px;
}

.detail-notes a {
  color: var(--accent);
}

.row-inline {
  display: flex;
  gap: 8px;
}

.form-grid textarea {
  font-family: 'Cascadia Mono', Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.6;
  padding: 8px 10px;
  resize: vertical;
  min-height: 88px;
}

/* 域名用普通字体，避免像代码块 */
.form-grid textarea.domains {
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.5;
  min-height: 64px;
  white-space: pre-wrap;
}

.row-inline input {
  flex: 1;
  min-width: 0;
}

.row-inline select {
  margin-left: auto;
}

.tip {
  margin: 14px 0 0;
  font-size: 11.5px;
  color: var(--muted);
}

.form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}

.panel-foot {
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
