import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { runInContext, createContext } from 'node:vm'
import { apiClientDir } from '../paths'
import type {
  ApiAssertion,
  ApiAssertionResult,
  ApiAuth,
  ApiBody,
  ApiBodyMode,
  ApiCollection,
  ApiCookie,
  ApiEnvironment,
  ApiExample,
  ApiExtractRule,
  ApiFolder,
  ApiHistoryEntry,
  ApiKeyValue,
  ApiMethod,
  ApiNode,
  ApiRequest,
  ApiRequestDraft,
  ApiRunInput,
  ApiRunResult,
  ApiScriptLog,
  ApiSendInput,
  ApiSendResult,
  ApiState
} from '../../shared/types'

const MAX_HISTORY = 200
const MAX_COOKIES = 500
const MAX_RESPONSE_BYTES = 20 * 1024 * 1024
const MAX_REQUEST_TEXT = 5 * 1024 * 1024
const MAX_REQUESTS_PER_RUN = 200
const MAX_RUN_MS = 5 * 60_000
const SCRIPT_TIMEOUT_MS = 2000
const DEFAULT_TIMEOUT_MS = 30_000
const REDIRECT_LIMIT = 10
const SECRET_KEY = /pass|token|secret|authorization|api[-_]?key|cookie/i

const collectionsFile = join(apiClientDir, 'collections.json')
const environmentsFile = join(apiClientDir, 'environments.json')
const historyFile = join(apiClientDir, 'history.json')
const cookiesFile = join(apiClientDir, 'cookies.json')

const METHODS: ApiMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const BODY_MODES: ApiBodyMode[] = ['none', 'json', 'text', 'xml', 'form-urlencoded', 'form-data', 'binary']

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isInteger(num)) return fallback
  return Math.min(Math.max(num, min), max)
}

function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    try {
      renameSync(file, `${file}.bad-${Date.now()}`)
    } catch {
      /* 忽略备份失败 */
    }
    return fallback
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(apiClientDir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

function normalizeKeyValues(raw: unknown, limit = 300): ApiKeyValue[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, limit).map((item) => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    return {
      id: text(value.id) || newId('kv'),
      key: text(value.key),
      value: text(value.value),
      enabled: bool(value.enabled, true),
      secret: value.secret === true
    }
  })
}

function normalizeBody(raw: unknown): ApiBody {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const mode = BODY_MODES.includes(value.mode as ApiBodyMode) ? (value.mode as ApiBodyMode) : 'none'
  return {
    mode,
    text: text(value.text),
    params: normalizeKeyValues(value.params),
    filePath: text(value.filePath)
  }
}

const AUTH_TYPES = ['none', 'bearer', 'basic', 'apikey'] as const
const ASSERTION_TYPES = ['status', 'json', 'header', 'text', 'time'] as const
const OPERATORS = ['eq', 'neq', 'contains', 'exists', 'lt', 'gt'] as const
const EXTRACT_TYPES = ['json', 'header', 'cookie'] as const

function normalizeAuth(raw: unknown): ApiAuth {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const type = AUTH_TYPES.includes(value.type as (typeof AUTH_TYPES)[number])
    ? (value.type as ApiAuth['type'])
    : 'none'
  return {
    type,
    token: text(value.token),
    username: text(value.username),
    password: text(value.password),
    key: text(value.key),
    value: text(value.value),
    in: value.in === 'query' ? 'query' : 'header'
  }
}

function normalizeAssertions(raw: unknown): ApiAssertion[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 100).map((item) => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    return {
      id: text(value.id) || newId('as'),
      type: ASSERTION_TYPES.includes(value.type as (typeof ASSERTION_TYPES)[number])
        ? (value.type as ApiAssertion['type'])
        : 'status',
      target: text(value.target),
      operator: OPERATORS.includes(value.operator as (typeof OPERATORS)[number])
        ? (value.operator as ApiAssertion['operator'])
        : 'eq',
      value: text(value.value),
      enabled: bool(value.enabled, true)
    }
  })
}

function normalizeExtract(raw: unknown): ApiExtractRule[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 100).map((item) => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    return {
      id: text(value.id) || newId('ex'),
      name: text(value.name),
      type: EXTRACT_TYPES.includes(value.type as (typeof EXTRACT_TYPES)[number])
        ? (value.type as ApiExtractRule['type'])
        : 'json',
      path: text(value.path),
      enabled: bool(value.enabled, true)
    }
  })
}

function normalizeExamples(raw: unknown): ApiExample[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 20).map((item) => {
    const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const headers = Array.isArray(value.headers)
      ? value.headers.slice(0, 100).map((header) => {
          const entry = (header && typeof header === 'object' ? header : {}) as Record<string, unknown>
          return { name: text(entry.name), value: text(entry.value) }
        })
      : []
    return {
      id: text(value.id) || newId('eg'),
      name: text(value.name, '示例'),
      status: int(value.status, 200, 0, 999),
      headers,
      body: text(value.body).slice(0, 200_000),
      at: Number(value.at) || Date.now()
    }
  })
}

function normalizeRequest(raw: unknown, fallbackName = '未命名请求'): ApiRequest {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    id: text(value.id) || newId('req'),
    name: text(value.name, fallbackName).slice(0, 80) || fallbackName,
    method: METHODS.includes(value.method as ApiMethod) ? (value.method as ApiMethod) : 'GET',
    url: text(value.url),
    params: normalizeKeyValues(value.params),
    headers: normalizeKeyValues(value.headers),
    body: normalizeBody(value.body),
    auth: normalizeAuth(value.auth),
    description: text(value.description).slice(0, 100_000),
    assertions: normalizeAssertions(value.assertions),
    extract: normalizeExtract(value.extract),
    examples: normalizeExamples(value.examples),
    preScript: text(value.preScript).slice(0, 20_000),
    postScript: text(value.postScript).slice(0, 20_000),
    followRedirects: bool(value.followRedirects, true),
    verifyTls: bool(value.verifyTls, true),
    timeoutMs: int(value.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 300_000)
  }
}

function normalizeNode(raw: unknown, depth: number): ApiNode | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (value.type === 'request') return { type: 'request', request: normalizeRequest(value.request) }
  if (value.type === 'folder') {
    return { type: 'folder', folder: normalizeFolder(value.folder, depth + 1) }
  }
  // 兼容直接存放请求对象
  if (value.url !== undefined || value.method !== undefined) {
    return { type: 'request', request: normalizeRequest(value) }
  }
  return null
}

function normalizeFolder(raw: unknown, depth = 0): ApiFolder {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    id: text(value.id) || newId('fd'),
    name: text(value.name, '未命名目录').slice(0, 80) || '未命名目录',
    description: text(value.description).slice(0, 20_000),
    preScript: text(value.preScript).slice(0, 20_000),
    postScript: text(value.postScript).slice(0, 20_000),
    children: depth >= 8
      ? []
      : Array.isArray(value.children)
        ? value.children
            .slice(0, 500)
            .map((item) => normalizeNode(item, depth))
            .filter((item): item is ApiNode => item !== null)
        : []
  }
}

function normalizeCollection(raw: unknown): ApiCollection {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    id: text(value.id) || newId('col'),
    name: text(value.name, '未命名集合').slice(0, 80) || '未命名集合',
    description: text(value.description).slice(0, 50_000),
    variables: normalizeKeyValues(value.variables),
    preScript: text(value.preScript).slice(0, 20_000),
    postScript: text(value.postScript).slice(0, 20_000),
    children: Array.isArray(value.children)
      ? value.children
          .slice(0, 500)
          .map((item) => normalizeNode(item, 0))
          .filter((item): item is ApiNode => item !== null)
      : [],
    createdAt: Number(value.createdAt) || Date.now(),
    updatedAt: Number(value.updatedAt) || Date.now()
  }
}

function normalizeEnvironment(raw: unknown): ApiEnvironment {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    id: text(value.id) || newId('env'),
    name: text(value.name, '未命名环境').slice(0, 80) || '未命名环境',
    variables: normalizeKeyValues(value.variables)
  }
}

function normalizeCookie(raw: unknown): ApiCookie | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const domain = text(value.domain).trim()
  const name = text(value.name).trim()
  if (!domain || !name) return null
  const expiresAt = Number(value.expiresAt)
  return {
    domain,
    name,
    value: text(value.value),
    path: text(value.path, '/') || '/',
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
    httpOnly: value.httpOnly === true,
    secure: value.secure === true,
    sameSite: typeof value.sameSite === 'string' ? value.sameSite : undefined,
    hostOnly: value.hostOnly !== false
  }
}

function normalizeHistory(raw: unknown): ApiHistoryEntry[] {
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, MAX_HISTORY)
    .map((item) => {
      const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      return {
        id: text(value.id) || newId('hs'),
        at: Number(value.at) || Date.now(),
        request: normalizeRequest(value.request),
        status: int(value.status, 0, 0, 999),
        statusText: text(value.statusText),
        durationMs: Number(value.durationMs) || 0,
        size: Number(value.size) || 0,
        url: text(value.url),
        error: text(value.error) || undefined
      }
    })
}

export function loadCollections(): ApiCollection[] {
  const raw = readJson<{ collections?: unknown }>(collectionsFile, { collections: [] })
  return Array.isArray(raw.collections)
    ? raw.collections.slice(0, 200).map(normalizeCollection)
    : []
}

function saveCollections(list: ApiCollection[]): void {
  writeJson(collectionsFile, { version: 1, collections: list.slice(0, 200) })
}

interface EnvironmentFile {
  environments: ApiEnvironment[]
  globals: ApiKeyValue[]
}

function loadEnvironmentFile(): EnvironmentFile {
  const raw = readJson<{ environments?: unknown; globals?: unknown }>(environmentsFile, {
    environments: [],
    globals: []
  })
  return {
    environments: Array.isArray(raw.environments)
      ? raw.environments.slice(0, 100).map(normalizeEnvironment)
      : [],
    globals: normalizeKeyValues(raw.globals)
  }
}

function saveEnvironmentFile(file: EnvironmentFile): void {
  writeJson(environmentsFile, {
    version: 1,
    environments: file.environments,
    globals: file.globals
  })
}

export function loadCookies(): ApiCookie[] {
  const raw = readJson<{ cookies?: unknown }>(cookiesFile, { cookies: [] })
  return Array.isArray(raw.cookies)
    ? raw.cookies
        .slice(0, MAX_COOKIES)
        .map(normalizeCookie)
        .filter((item): item is ApiCookie => item !== null)
        .filter((item) => !item.expiresAt || item.expiresAt > Date.now())
    : []
}

function saveCookies(cookies: ApiCookie[]): void {
  writeJson(cookiesFile, { version: 1, cookies: cookies.slice(0, MAX_COOKIES) })
}

export function loadHistory(): ApiHistoryEntry[] {
  const raw = readJson<{ entries?: unknown }>(historyFile, { entries: [] })
  return normalizeHistory(raw.entries)
}

function saveHistory(entries: ApiHistoryEntry[]): void {
  writeJson(historyFile, { version: 1, entries: entries.slice(0, MAX_HISTORY) })
}

export function apiState(): ApiState {
  const env = loadEnvironmentFile()
  return {
    collections: loadCollections(),
    environments: env.environments,
    globals: env.globals,
    history: loadHistory(),
    cookies: loadCookies()
  }
}

export interface ApiMockSources {
  collections: ApiCollection[]
  environments: ApiEnvironment[]
  globals: ApiKeyValue[]
}

/** Mock 服务只需要集合与环境，不读取历史与 Cookie */
export function loadMockSources(): ApiMockSources {
  const env = loadEnvironmentFile()
  return {
    collections: loadCollections(),
    environments: env.environments,
    globals: env.globals
  }
}

/** 命令读到的 secret 是 ***；回写时保留已有值，避免把密钥覆盖成 *** */
function mergeKeyValues(incoming: ApiKeyValue[], existing?: ApiKeyValue[]): ApiKeyValue[] {
  if (!existing?.length) return incoming
  return incoming.map((item) => {
    if (item.value !== '***') return item
    const match = existing.find((entry) => entry.id === item.id) ?? existing.find((entry) => entry.key === item.key)
    return match ? { ...item, value: match.value } : item
  })
}

function mergeRequestSecrets(incoming: ApiRequest, existing?: ApiRequest): ApiRequest {
  if (!existing) return incoming
  return {
    ...incoming,
    params: mergeKeyValues(incoming.params, existing.params),
    headers: mergeKeyValues(incoming.headers, existing.headers),
    body: {
      ...incoming.body,
      params: mergeKeyValues(incoming.body.params, existing.body.params)
    },
    auth: {
      ...incoming.auth,
      token: incoming.auth.token === '***' ? existing.auth.token : incoming.auth.token,
      password: incoming.auth.password === '***' ? existing.auth.password : incoming.auth.password,
      value: incoming.auth.value === '***' ? existing.auth.value : incoming.auth.value
    },
    examples: incoming.examples.map((example) => {
      if (example.body) return example
      const match = existing.examples.find((entry) => entry.id === example.id)
      return match ? { ...example, body: match.body } : example
    })
  }
}

function findRequestInNodes(nodes: ApiNode[], id: string): ApiRequest | undefined {
  for (const node of nodes) {
    if (node.type === 'request' && node.request.id === id) return node.request
    if (node.type === 'folder') {
      const found = findRequestInNodes(node.folder.children, id)
      if (found) return found
    }
  }
  return undefined
}

function mergeNodesSecrets(incoming: ApiNode[], existing: ApiNode[]): ApiNode[] {
  return incoming.map((node) => {
    if (node.type === 'request') {
      const match = existing.find(
        (entry): entry is { type: 'request'; request: ApiRequest } =>
          entry.type === 'request' && entry.request.id === node.request.id
      )
      return { type: 'request', request: mergeRequestSecrets(node.request, match?.request) }
    }
    const match = existing.find(
      (entry): entry is { type: 'folder'; folder: ApiFolder } =>
        entry.type === 'folder' && entry.folder.id === node.folder.id
    )
    return {
      type: 'folder',
      folder: {
        ...node.folder,
        children: mergeNodesSecrets(node.folder.children, match?.folder.children ?? [])
      }
    }
  })
}

function nodeIdentifier(node: ApiNode): string {
  return node.type === 'folder' ? node.folder.id : node.request.id
}

function findFolderNode(nodes: ApiNode[], id: string): ApiFolder | null {
  for (const node of nodes) {
    if (node.type !== 'folder') continue
    if (node.folder.id === id) return node.folder
    const found = findFolderNode(node.folder.children, id)
    if (found) return found
  }
  return null
}

function findNodeById(nodes: ApiNode[], id: string): ApiNode | null {
  for (const node of nodes) {
    if (nodeIdentifier(node) === id) return node
    if (node.type === 'folder') {
      const found = findNodeById(node.folder.children, id)
      if (found) return found
    }
  }
  return null
}

function detachNode(nodes: ApiNode[], id: string): ApiNode | null {
  const index = nodes.findIndex((node) => nodeIdentifier(node) === id)
  if (index >= 0) return nodes.splice(index, 1)[0]
  for (const node of nodes) {
    if (node.type !== 'folder') continue
    const found = detachNode(node.folder.children, id)
    if (found) return found
  }
  return null
}

/** 把目录 / 请求移动到目标集合的目标目录；targetIndex 省略时追加到末尾 */
export function moveNode(
  sourceCollectionId: string,
  nodeId: string,
  targetCollectionId: string,
  targetParentId: string,
  targetIndex?: number
): ApiState {
  const list = loadCollections()
  const source = list.find((item) => item.id === sourceCollectionId)
  const target = list.find((item) => item.id === targetCollectionId)
  if (!source) throw new Error('源集合不存在')
  if (!target) throw new Error('目标集合不存在')
  const node = findNodeById(source.children, nodeId)
  if (!node) throw new Error('节点不存在')
  const targetFolder = targetParentId ? findFolderNode(target.children, targetParentId) : null
  if (targetParentId && !targetFolder) throw new Error('目标目录不存在')
  if (node.type === 'folder' && targetParentId && containsFolder(node.folder, targetParentId)) {
    throw new Error('不能把目录移动到自身或子目录中')
  }
  const detached = detachNode(source.children, nodeId)
  if (!detached) throw new Error('节点不存在')
  const children = targetFolder ? targetFolder.children : target.children
  const index =
    targetIndex === undefined
      ? children.length
      : Math.max(0, Math.min(targetIndex, children.length))
  children.splice(index, 0, detached)
  source.updatedAt = Date.now()
  if (target !== source) target.updatedAt = Date.now()
  saveCollections(list)
  return apiState()
}

export function reorderCollections(ids: string[]): ApiState {
  const list = loadCollections()
  const byId = new Map(list.map((item) => [item.id, item]))
  const next: ApiCollection[] = []
  for (const id of ids) {
    const collection = byId.get(id)
    if (!collection) continue
    next.push(collection)
    byId.delete(id)
  }
  for (const collection of list) {
    if (byId.has(collection.id)) next.push(collection)
  }
  saveCollections(next)
  return apiState()
}

function copyName(base: string, taken: Set<string>): string {
  const matched = base.match(/^(.*?) 副本(?: (\d+))?$/)
  const root = matched ? matched[1] : base
  let index = matched ? Number(matched[2] ?? 1) + 1 : 1
  const build = (value: number): string => (value > 1 ? `${root} 副本 ${value}` : `${root} 副本`)
  let candidate = build(index)
  while (taken.has(candidate)) candidate = build(++index)
  return candidate
}

/** 深拷贝节点并为所有层级重新生成 id */
function cloneNodeDeep(node: ApiNode): ApiNode {
  const copy = JSON.parse(JSON.stringify(node)) as ApiNode
  const regenerate = (item: ApiNode): void => {
    if (item.type === 'folder') {
      item.folder.id = newId('fd')
      item.folder.children.forEach(regenerate)
      return
    }
    const request = item.request
    request.id = newId('req')
    request.params = request.params.map((kv) => ({ ...kv, id: newId('kv') }))
    request.headers = request.headers.map((kv) => ({ ...kv, id: newId('kv') }))
    request.body.params = request.body.params.map((kv) => ({ ...kv, id: newId('kv') }))
    request.assertions = request.assertions.map((rule) => ({ ...rule, id: newId('as') }))
    request.extract = request.extract.map((rule) => ({ ...rule, id: newId('ex') }))
    request.examples = request.examples.map((example) => ({ ...example, id: newId('eg') }))
  }
  regenerate(copy)
  return copy
}

export function duplicateCollection(collectionId: string): ApiState {
  const list = loadCollections()
  const index = list.findIndex((item) => item.id === collectionId)
  if (index < 0) throw new Error('集合不存在')
  const source = list[index]
  const copy: ApiCollection = {
    ...source,
    id: newId('col'),
    name: copyName(source.name, new Set(list.map((item) => item.name))),
    variables: source.variables.map((item) => ({ ...item, id: newId('kv') })),
    children: source.children.map(cloneNodeDeep),
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  list.splice(index + 1, 0, copy)
  saveCollections(list)
  return apiState()
}

function findNodeContainer(nodes: ApiNode[], id: string): ApiNode[] | null {
  if (nodes.some((node) => nodeIdentifier(node) === id)) return nodes
  for (const node of nodes) {
    if (node.type !== 'folder') continue
    const found = findNodeContainer(node.folder.children, id)
    if (found) return found
  }
  return null
}

export function duplicateNode(collectionId: string, nodeId: string): ApiState {
  const list = loadCollections()
  const collection = list.find((item) => item.id === collectionId)
  if (!collection) throw new Error('集合不存在')
  const container = findNodeContainer(collection.children, nodeId)
  if (!container) throw new Error('节点不存在')
  const index = container.findIndex((node) => nodeIdentifier(node) === nodeId)
  const source = container[index]
  const copy = cloneNodeDeep(source)
  const names = new Set(
    container.map((node) => (node.type === 'folder' ? node.folder.name : node.request.name))
  )
  if (copy.type === 'folder') copy.folder.name = copyName(copy.folder.name, names)
  else copy.request.name = copyName(copy.request.name, names)
  container.splice(index + 1, 0, copy)
  collection.updatedAt = Date.now()
  saveCollections(list)
  return apiState()
}

export function saveCollection(collection: ApiCollection): ApiState {
  const list = loadCollections()
  const existing = list.find((item) => item.id === collection.id)
  const merged = existing
    ? {
        ...collection,
        variables: mergeKeyValues(collection.variables, existing.variables),
        children: mergeNodesSecrets(collection.children, existing.children)
      }
    : collection
  const next = normalizeCollection({ ...merged, updatedAt: Date.now() })
  const index = list.findIndex((item) => item.id === next.id)
  if (index >= 0) list[index] = next
  else list.unshift(next)
  saveCollections(list)
  return apiState()
}

export function saveFolder(collectionId: string, folder: ApiFolder, parentId?: string): ApiState {
  const list = loadCollections()
  const collection = list.find((item) => item.id === collectionId)
  if (!collection) throw new Error('集合不存在')
  const next = normalizeFolder({ ...folder, id: folder.id || newId('fd') })
  if (upsertFolder(collection.children, next, parentId)) {
    collection.updatedAt = Date.now()
    saveCollections(list)
    return apiState()
  }
  // 未找到旧节点：作为新目录放入目标父级
  insertNode(collection.children, { type: 'folder', folder: next }, parentId)
  collection.updatedAt = Date.now()
  saveCollections(list)
  return apiState()
}

export function saveRequest(collectionId: string, request: ApiRequest, folderId?: string): ApiState {
  const list = loadCollections()
  const collection = list.find((item) => item.id === collectionId)
  if (!collection) throw new Error('集合不存在')
  const existing = request.id ? findRequestInNodes(collection.children, request.id) : undefined
  const next = normalizeRequest({
    ...mergeRequestSecrets(request, existing),
    id: request.id || newId('req')
  })
  if (upsertRequest(collection.children, next)) {
    collection.updatedAt = Date.now()
    saveCollections(list)
    return apiState()
  }
  insertNode(collection.children, { type: 'request', request: next }, folderId)
  collection.updatedAt = Date.now()
  saveCollections(list)
  return apiState()
}

export function removeNode(id: string): ApiState {
  const list = loadCollections()
  const index = list.findIndex((item) => item.id === id)
  if (index >= 0) {
    list.splice(index, 1)
    saveCollections(list)
    return apiState()
  }
  for (const collection of list) {
    if (removeFromChildren(collection.children, id)) {
      collection.updatedAt = Date.now()
      saveCollections(list)
      return apiState()
    }
  }
  throw new Error('节点不存在')
}

export function saveEnvironment(environment: ApiEnvironment | null, globals?: ApiKeyValue[]): ApiState {
  const file = loadEnvironmentFile()
  if (environment) {
    const current = file.environments.find((item) => item.id === environment.id)
    const next = normalizeEnvironment({
      ...environment,
      variables: mergeKeyValues(environment.variables, current?.variables)
    })
    const index = file.environments.findIndex((item) => item.id === next.id)
    if (index >= 0) file.environments[index] = next
    else file.environments.unshift(next)
  }
  if (globals) file.globals = normalizeKeyValues(mergeKeyValues(globals, file.globals))
  saveEnvironmentFile(file)
  return apiState()
}

export function removeEnvironment(id: string): ApiState {
  const file = loadEnvironmentFile()
  const next = file.environments.filter((item) => item.id !== id)
  if (next.length === file.environments.length) throw new Error('环境不存在')
  file.environments = next
  saveEnvironmentFile(file)
  return apiState()
}

export function clearHistory(): ApiState {
  saveHistory([])
  return apiState()
}

export function removeCookie(domain: string, name: string): ApiState {
  saveCookies(loadCookies().filter((item) => !(item.domain === domain && item.name === name)))
  return apiState()
}

export function clearCookies(): ApiState {
  saveCookies([])
  return apiState()
}

function upsertFolder(nodes: ApiNode[], folder: ApiFolder, parentId?: string): boolean {
  for (const node of nodes) {
    if (node.type === 'folder') {
      if (node.folder.id === folder.id) {
        node.folder = { ...folder, children: node.folder.children }
        return true
      }
      if (upsertFolder(node.folder.children, folder, parentId)) return true
    }
  }
  return false
}

function upsertRequest(nodes: ApiNode[], request: ApiRequest): boolean {
  for (const node of nodes) {
    if (node.type === 'request' && node.request.id === request.id) {
      node.request = request
      return true
    }
    if (node.type === 'folder' && upsertRequest(node.folder.children, request)) return true
  }
  return false
}

function insertNode(nodes: ApiNode[], node: ApiNode, parentId?: string): void {
  if (!parentId) {
    nodes.push(node)
    return
  }
  for (const item of nodes) {
    if (item.type === 'folder') {
      if (item.folder.id === parentId) {
        item.folder.children.push(node)
        return
      }
      if (containsFolder(item.folder, parentId)) {
        insertNode(item.folder.children, node, parentId)
        return
      }
    }
  }
  nodes.push(node)
}

function containsFolder(folder: ApiFolder, id: string): boolean {
  if (folder.id === id) return true
  return folder.children.some((node) => node.type === 'folder' && containsFolder(node.folder, id))
}

function removeFromChildren(nodes: ApiNode[], id: string): boolean {
  const index = nodes.findIndex((node) =>
    node.type === 'folder' ? node.folder.id === id : node.request.id === id
  )
  if (index >= 0) {
    nodes.splice(index, 1)
    return true
  }
  return nodes.some((node) => node.type === 'folder' && removeFromChildren(node.folder.children, id))
}

// ---------- 变量 ----------

const VARIABLE_PATTERN = /\{\{\s*([\w.-]+)\s*\}\}/g

function buildVariables(
  globals: ApiKeyValue[],
  collection: ApiCollection | undefined,
  environment: ApiEnvironment | undefined,
  runtime: Record<string, string>
): Record<string, string> {
  const map: Record<string, string> = {}
  for (const item of globals) if (item.enabled && item.key) map[item.key] = item.value
  for (const item of collection?.variables ?? []) if (item.enabled && item.key) map[item.key] = item.value
  for (const item of environment?.variables ?? []) if (item.enabled && item.key) map[item.key] = item.value
  for (const [key, value] of Object.entries(runtime)) map[key] = value
  return map
}

function resolveText(value: string, variables: Record<string, string>, missing: Set<string>): string {
  return value.replace(VARIABLE_PATTERN, (raw, name: string) => {
    if (Object.prototype.hasOwnProperty.call(variables, name)) return variables[name]
    missing.add(name)
    return raw
  })
}

function resolveKeyValues(
  list: ApiKeyValue[],
  variables: Record<string, string>,
  missing: Set<string>
): ApiKeyValue[] {
  return list.map((item) => ({
    ...item,
    key: resolveText(item.key, variables, missing),
    value: resolveText(item.value, variables, missing)
  }))
}

// ---------- 脚本沙箱 ----------

interface MutableRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

interface ResponseView {
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
  cookies: ApiCookie[]
}

function setHeader(map: Record<string, string>, name: string, value: string): void {
  const existing = Object.keys(map).find((key) => key.toLowerCase() === name.toLowerCase())
  map[existing ?? name] = value
}

function removeHeader(map: Record<string, string>, name: string): void {
  const existing = Object.keys(map).find((key) => key.toLowerCase() === name.toLowerCase())
  if (existing) delete map[existing]
}

function headersToMap(list: ApiKeyValue[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const item of list) {
    if (!item.enabled || !item.key.trim()) continue
    setHeader(map, item.key.trim(), item.value)
  }
  return map
}

function mapToHeaders(map: Record<string, string>): ApiKeyValue[] {
  return Object.entries(map).map(([key, value]) => ({
    id: newId('kv'),
    key,
    value,
    enabled: true
  }))
}

function serialize(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function executeScript(
  code: string,
  variables: Record<string, string>,
  logs: ApiScriptLog[],
  assertions: ApiAssertionResult[],
  request?: MutableRequest,
  response?: ResponseView
): void {
  if (!code.trim()) return
  const log = (level: ApiScriptLog['level'], args: unknown[]): void => {
    logs.push({ level, text: args.map(serialize).join(' ') })
  }
  let requestObject: Record<string, unknown> | undefined
  if (request) {
    requestObject = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: request.body
    }
    requestObject.setUrl = (value: unknown) => {
      request.url = String(value)
      requestObject!.url = request.url
    }
    requestObject.setHeader = (name: unknown, value: unknown) => {
      setHeader(request.headers, String(name), String(value))
    }
    requestObject.removeHeader = (name: unknown) => {
      removeHeader(request.headers, String(name))
    }
    requestObject.setBody = (value: unknown) => {
      request.body = String(value)
      requestObject!.body = request.body
    }
  }
  const responseObject = response
    ? {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        cookies: response.cookies,
        text: () => response.body,
        json: () => JSON.parse(response.body) as unknown
      }
    : undefined
  const sandbox: Record<string, unknown> = {
    request: requestObject,
    response: responseObject,
    vars: {
      get: (name: unknown) => variables[String(name)] ?? '',
      set: (name: unknown, value: unknown) => {
        const key = String(name).trim()
        if (key) variables[key] = String(value)
      },
      unset: (name: unknown) => {
        delete variables[String(name)]
      },
      all: () => ({ ...variables })
    },
    assert: (condition: unknown, message?: unknown) => {
      assertions.push({
        id: newId('as'),
        type: 'script',
        target: 'script',
        operator: 'eq',
        expected: 'true',
        actual: String(Boolean(condition)),
        passed: Boolean(condition),
        message: message === undefined ? undefined : String(message)
      })
    },
    console: {
      log: (...args: unknown[]) => log('log', args),
      warn: (...args: unknown[]) => log('warn', args),
      error: (...args: unknown[]) => log('error', args)
    }
  }
  const context = createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })
  runInContext(`"use strict";\n${code}`, context, {
    timeout: SCRIPT_TIMEOUT_MS,
    filename: 'devdock-api-script.js'
  })
}

// ---------- 断言 / 提取 ----------

function getJsonPath(root: unknown, path: string): unknown {
  const body = path.trim().replace(/^\$\.?/, '')
  if (!body) return root
  const tokens: Array<string | number> = []
  const pattern = /([^.[\]]+)|\[(\d+)\]|\[["']([^"']+)["']\]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(body))) {
    if (match[2] !== undefined) tokens.push(Number(match[2]))
    else tokens.push(match[1] ?? match[3])
  }
  let current: unknown = root
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined
    if (typeof token === 'number') {
      if (!Array.isArray(current)) return undefined
      current = current[token]
    } else {
      if (typeof current !== 'object') return undefined
      current = (current as Record<string, unknown>)[token]
    }
  }
  return current
}

function headerValue(headers: Array<{ name: string; value: string }>, name: string): string | undefined {
  const target = name.trim().toLowerCase()
  const hits = headers.filter((item) => item.name.toLowerCase() === target)
  return hits.length ? hits.map((item) => item.value).join(', ') : undefined
}

function compare(
  actual: unknown,
  operator: ApiAssertion['operator'],
  expected: string
): boolean {
  const hasActual = actual !== undefined && actual !== null
  const actualText = hasActual ? (typeof actual === 'object' ? JSON.stringify(actual) : String(actual)) : ''
  switch (operator) {
    case 'exists':
      return hasActual
    case 'eq':
      return actualText === expected
    case 'neq':
      return actualText !== expected
    case 'contains':
      return actualText.includes(expected)
    case 'lt': {
      const left = Number(actualText)
      const right = Number(expected)
      return Number.isFinite(left) && Number.isFinite(right) && left < right
    }
    case 'gt': {
      const left = Number(actualText)
      const right = Number(expected)
      return Number.isFinite(left) && Number.isFinite(right) && left > right
    }
    default:
      return false
  }
}

function evaluateAssertions(
  assertions: ApiAssertion[],
  status: number,
  headers: Array<{ name: string; value: string }>,
  body: string,
  durationMs: number,
  results: ApiAssertionResult[]
): void {
  let json: unknown
  let jsonParsed = false
  for (const assertion of assertions) {
    if (!assertion.enabled) continue
    let actual: unknown
    if (assertion.type === 'status') actual = status
    else if (assertion.type === 'time') actual = durationMs
    else if (assertion.type === 'header') actual = headerValue(headers, assertion.target)
    else if (assertion.type === 'text') actual = body
    else {
      if (!jsonParsed) {
        jsonParsed = true
        try {
          json = JSON.parse(body)
        } catch {
          json = undefined
        }
      }
      actual = json === undefined ? undefined : getJsonPath(json, assertion.target)
    }
    results.push({
      id: assertion.id,
      type: assertion.type,
      target: assertion.target,
      operator: assertion.operator,
      expected: assertion.value,
      actual: actual === undefined ? '（无）' : typeof actual === 'object' ? JSON.stringify(actual) : String(actual),
      passed: compare(actual, assertion.operator, assertion.value)
    })
  }
}

function applyExtract(
  rules: ApiExtractRule[],
  status: number,
  headers: Array<{ name: string; value: string }>,
  body: string,
  cookies: ApiCookie[],
  variables: Record<string, string>,
  extracted: Record<string, string>
): void {
  let json: unknown
  let parsed = false
  for (const rule of rules) {
    if (!rule.enabled || !rule.name.trim()) continue
    let value: unknown
    if (rule.type === 'json') {
      if (!parsed) {
        parsed = true
        try {
          json = JSON.parse(body)
        } catch {
          json = undefined
        }
      }
      value = json === undefined ? undefined : getJsonPath(json, rule.path)
    } else if (rule.type === 'header') {
      value = headerValue(headers, rule.path)
    } else {
      value = cookies.find((item) => item.name === rule.path)?.value
    }
    if (value === undefined || value === null) continue
    const result = typeof value === 'object' ? JSON.stringify(value) : String(value)
    variables[rule.name.trim()] = result
    extracted[rule.name.trim()] = result
  }
}

// ---------- Cookie ----------

function parseSetCookie(line: string, requestUrl: URL, now = Date.now()): ApiCookie | null {
  const parts = line.split(';').map((part) => part.trim()).filter(Boolean)
  const first = parts.shift()
  if (!first) return null
  const equals = first.indexOf('=')
  if (equals <= 0) return null
  const name = first.slice(0, equals).trim()
  const value = first.slice(equals + 1)
  if (!name) return null
  let domain = requestUrl.hostname.toLowerCase()
  let hostOnly = true
  let path = '/'
  let expiresAt: number | undefined
  let httpOnly = false
  let secure = false
  let sameSite: string | undefined
  let expired = false
  for (const part of parts) {
    const [rawKey, ...rest] = part.split('=')
    const key = rawKey.trim().toLowerCase()
    const item = rest.join('=').trim()
    if (key === 'domain' && item) {
      domain = item.replace(/^\./, '').toLowerCase()
      hostOnly = false
    } else if (key === 'path' && item) path = item
    else if (key === 'expires') {
      const time = Date.parse(item)
      if (Number.isFinite(time)) expiresAt = time
    } else if (key === 'max-age') {
      const seconds = Number(item)
      if (Number.isFinite(seconds)) {
        if (seconds <= 0) expired = true
        else expiresAt = now + seconds * 1000
      }
    } else if (key === 'httponly') httpOnly = true
    else if (key === 'secure') secure = true
    else if (key === 'samesite') sameSite = item
  }
  if (expired) return null
  return {
    domain,
    name,
    value,
    path,
    expiresAt,
    httpOnly,
    secure,
    sameSite,
    hostOnly
  }
}

function cookieMatches(cookie: ApiCookie, url: URL): boolean {
  if (cookie.expiresAt && cookie.expiresAt <= Date.now()) return false
  if (cookie.secure && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  if (cookie.hostOnly) {
    if (host !== cookie.domain) return false
  } else if (host !== cookie.domain && !host.endsWith(`.${cookie.domain}`)) {
    return false
  }
  const path = cookie.path || '/'
  return url.pathname === path || url.pathname.startsWith(path.endsWith('/') ? path : `${path}/`)
}

function mergeCookies(jar: ApiCookie[], incoming: ApiCookie[]): ApiCookie[] {
  const next = [...jar]
  for (const cookie of incoming) {
    const index = next.findIndex(
      (item) => item.domain === cookie.domain && item.name === cookie.name && item.path === cookie.path
    )
    if (index >= 0) next[index] = cookie
    else next.push(cookie)
  }
  return next
    .filter((item) => !item.expiresAt || item.expiresAt > Date.now())
    .slice(-MAX_COOKIES)
}

// ---------- HTTP ----------

interface RawResponse {
  status: number
  statusText: string
  url: string
  headers: Array<{ name: string; value: string }>
  text: string
  base64: string
  binary: boolean
  truncated: boolean
  size: number
}

interface CookieJar {
  items: ApiCookie[]
}

function decodeBody(buffer: Buffer, encoding: string): Buffer {
  const value = encoding.toLowerCase()
  if (value.includes('gzip')) return gunzipSync(buffer)
  if (value.includes('deflate')) return inflateSync(buffer)
  if (value.includes('br')) return brotliDecompressSync(buffer)
  return buffer
}

function isBinaryType(contentType: string, buffer: Buffer): boolean {
  const type = contentType.toLowerCase()
  if (!type) return buffer.includes(0)
  if (/^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql|problem\+json)|image\/svg)/.test(type)) {
    return false
  }
  return /^(image|audio|video|font)\/|application\/(octet-stream|zip|pdf|gzip|x-7z|wasm|vnd\.)/.test(type)
}

function performRequest(
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: Buffer | undefined,
  options: { followRedirects: boolean; verifyTls: boolean; timeoutMs: number },
  jar: CookieJar
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const controller = new AbortController()
    const started = Date.now()
    const deadline = started + options.timeoutMs
    let settled = false
    const finish = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    const attempt = (target: URL, currentMethod: string, currentBody: Buffer | undefined, redirects: number): void => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        finish(new Error('请求超时'))
        return
      }
      const lib = target.protocol === 'https:' ? httpsRequest : httpRequest
      const cookies = jar.items.filter((cookie) => cookieMatches(cookie, target))
      const finalHeaders = { ...headers }
      if (cookies.length) {
        const cookieHeader = cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
        const existing = Object.keys(finalHeaders).find((key) => key.toLowerCase() === 'cookie')
        if (existing) finalHeaders[existing] = `${finalHeaders[existing]}; ${cookieHeader}`
        else finalHeaders.Cookie = cookieHeader
      }
      if (currentBody && !Object.keys(finalHeaders).some((key) => key.toLowerCase() === 'content-length')) {
        finalHeaders['Content-Length'] = String(currentBody.length)
      }
      const req = lib(
        target,
        {
          method: currentMethod,
          headers: finalHeaders,
          rejectUnauthorized: options.verifyTls,
          signal: controller.signal
        },
        (res) => {
          const chunks: Buffer[] = []
          let total = 0
          let truncated = false
          res.on('data', (chunk: Buffer) => {
            if (truncated) return
            total += chunk.length
            if (total > MAX_RESPONSE_BYTES) {
              const keep = Math.max(0, MAX_RESPONSE_BYTES - (total - chunk.length))
              if (keep > 0) chunks.push(chunk.subarray(0, keep))
              truncated = true
              res.destroy()
              return
            }
            chunks.push(chunk)
          })
          const complete = (): void => {
            if (settled) return
            const headersList: Array<{ name: string; value: string }> = []
            for (let index = 0; index < res.rawHeaders.length; index += 2) {
              headersList.push({ name: res.rawHeaders[index], value: res.rawHeaders[index + 1] })
            }
            const setCookies = headersList
              .filter((item) => item.name.toLowerCase() === 'set-cookie')
              .map((item) => parseSetCookie(item.value, target))
              .filter((item): item is ApiCookie => item !== null)
            if (setCookies.length) jar.items = mergeCookies(jar.items, setCookies)
            const status = res.statusCode ?? 0
            const location = res.headers.location
            if (
              options.followRedirects &&
              status >= 300 &&
              status < 400 &&
              typeof location === 'string' &&
              redirects < REDIRECT_LIMIT
            ) {
              let next: URL
              try {
                next = new URL(location, target)
              } catch {
                reject(new Error(`重定向地址无效：${location}`))
                return
              }
              const nextMethod =
                status === 303 || ((status === 301 || status === 302) && currentMethod !== 'GET' && currentMethod !== 'HEAD')
                  ? 'GET'
                  : currentMethod
              attempt(next, nextMethod, nextMethod === currentMethod ? currentBody : undefined, redirects + 1)
              return
            }
            settled = true
            let raw: Buffer = Buffer.concat(chunks)
            const encoding = String(res.headers['content-encoding'] ?? '')
            try {
              raw = decodeBody(raw, encoding)
            } catch {
              /* 解压失败时保留原始内容 */
            }
            const contentType = String(res.headers['content-type'] ?? '')
            const binary = isBinaryType(contentType, raw)
            resolve({
              status,
              statusText: res.statusMessage ?? '',
              url: target.toString(),
              headers: headersList,
              text: binary ? '' : raw.toString('utf8').replace(/^\uFEFF/, ''),
              base64: binary ? raw.toString('base64') : '',
              binary,
              truncated,
              size: raw.length
            })
          }
          res.on('end', complete)
          res.on('close', () => {
            if (settled) return
            complete()
          })
          res.on('error', (error) => finish(error))
        }
      )
      req.setTimeout(Math.max(1, remaining), () => {
        req.destroy(new Error('请求超时'))
      })
      req.on('error', (error) => finish(error))
      if (currentBody) req.write(currentBody)
      req.end()
    }
    attempt(url, method, body, 0)
  })
}

// ---------- 请求组装 ----------

interface SendScope {
  collection?: ApiCollection
  folders?: ApiFolder[]
  environment?: ApiEnvironment
  globals: ApiKeyValue[]
  runtime: Record<string, string>
}

function applyAuth(
  request: ApiRequest,
  headers: Record<string, string>,
  query: URLSearchParams,
  variables: Record<string, string>,
  missing: Set<string>
): void {
  const auth = request.auth
  const resolve = (value: string): string => resolveText(value, variables, missing)
  if (auth.type === 'bearer' && auth.token.trim()) {
    setHeader(headers, 'Authorization', `Bearer ${resolve(auth.token)}`)
  } else if (auth.type === 'basic') {
    const token = Buffer.from(`${resolve(auth.username)}:${resolve(auth.password)}`).toString('base64')
    setHeader(headers, 'Authorization', `Basic ${token}`)
  } else if (auth.type === 'apikey' && auth.key.trim()) {
    if (auth.in === 'query') query.set(resolve(auth.key), resolve(auth.value))
    else setHeader(headers, resolve(auth.key), resolve(auth.value))
  }
}

function buildBody(
  request: ApiRequest,
  headers: Record<string, string>,
  variables: Record<string, string>,
  missing: Set<string>
): Buffer | undefined {
  const mode = request.body.mode
  if (mode === 'none') return undefined
  const hasHeader = (name: string): boolean =>
    Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())
  if (mode === 'binary') {
    if (!request.body.filePath) throw new Error('请选择要上传的文件')
    const buffer = readFileSync(request.body.filePath)
    if (!hasHeader('content-type')) setHeader(headers, 'Content-Type', 'application/octet-stream')
    return buffer
  }
  if (mode === 'form-data') {
    const boundary = `----DevDock${randomBytes(8).toString('hex')}`
    const parts: Buffer[] = []
    for (const item of request.body.params) {
      if (!item.enabled || !item.key.trim()) continue
      const key = resolveText(item.key, variables, missing)
      if (key === '__file' && item.value) {
        const buffer = readFileSync(item.value)
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${basename(item.value)}"\r\nContent-Type: application/octet-stream\r\n\r\n`
          ),
          buffer,
          Buffer.from('\r\n')
        )
        continue
      }
      const value = resolveText(item.value, variables, missing)
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
      )
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`))
    setHeader(headers, 'Content-Type', `multipart/form-data; boundary=${boundary}`)
    return Buffer.concat(parts)
  }
  const raw = resolveText(request.body.text, variables, missing)
  if (raw.length > MAX_REQUEST_TEXT) throw new Error('请求体超过 5MB，请改用文件上传')
  if (mode === 'form-urlencoded') {
    const params = new URLSearchParams()
    for (const item of request.body.params) {
      if (!item.enabled || !item.key.trim()) continue
      params.append(resolveText(item.key, variables, missing), resolveText(item.value, variables, missing))
    }
    if (!hasHeader('content-type')) setHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded')
    return Buffer.from(params.toString())
  }
  if (!hasHeader('content-type')) {
    if (mode === 'json') setHeader(headers, 'Content-Type', 'application/json')
    else if (mode === 'xml') setHeader(headers, 'Content-Type', 'application/xml')
    else setHeader(headers, 'Content-Type', 'text/plain; charset=utf-8')
  }
  return Buffer.from(raw)
}

function appendHistory(entry: ApiHistoryEntry): void {
  const history = loadHistory()
  history.unshift(entry)
  saveHistory(history)
}

export interface SendResultContext {
  requestId: string
  historyId: string
}

export async function sendRequest(
  rawRequest: ApiRequest,
  scope: SendScope,
  options: { saveHistory?: boolean } = {}
): Promise<ApiSendResult> {
  const request = normalizeRequest(rawRequest)
  const variables = buildVariables(scope.globals, scope.collection, scope.environment, scope.runtime)
  const missing = new Set<string>()
  const logs: ApiScriptLog[] = []
  const assertionResults: ApiAssertionResult[] = []
  const extracted: Record<string, string> = {}
  const mutable: MutableRequest = {
    method: request.method,
    url: request.url,
    headers: headersToMap(request.headers),
    body: request.body.text
  }
  const started = Date.now()

  try {
    const preScripts = [
      scope.collection?.preScript ?? '',
      ...(scope.folders ?? []).map((folder) => folder.preScript),
      request.preScript
    ]
    for (const code of preScripts) {
      executeScript(code, variables, logs, assertionResults, mutable)
    }
    request.url = mutable.url
    request.headers = mapToHeaders(mutable.headers)
    if (['json', 'text', 'xml', 'form-urlencoded'].includes(request.body.mode)) {
      request.body.text = mutable.body
    }

    const urlText = resolveText(request.url.trim(), variables, missing)
    if (!urlText) throw new Error('请填写请求 URL')
    let url: URL
    try {
      url = new URL(urlText)
    } catch {
      throw new Error('URL 格式不正确，请以 http:// 或 https:// 开头')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('只支持 http / https 请求')
    }
    for (const item of request.params) {
      if (!item.enabled || !item.key.trim()) continue
      url.searchParams.append(
        resolveText(item.key, variables, missing),
        resolveText(item.value, variables, missing)
      )
    }
    const headers = headersToMap(
      resolveKeyValues(
        request.headers.filter((item) => item.enabled && item.key.trim()),
        variables,
        missing
      )
    )
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'accept')) {
      setHeader(headers, 'Accept', '*/*')
    }
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'user-agent')) {
      setHeader(headers, 'User-Agent', 'DevDock-API/1.0')
    }
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'accept-encoding')) {
      setHeader(headers, 'Accept-Encoding', 'gzip, deflate, br')
    }
    applyAuth(request, headers, url.searchParams, variables, missing)
    const body = buildBody(request, headers, variables, missing)
    const jar: CookieJar = { items: loadCookies() }
    const raw = await performRequest(
      url,
      request.method,
      headers,
      body,
      {
        followRedirects: request.followRedirects,
        verifyTls: request.verifyTls,
        timeoutMs: request.timeoutMs
      },
      jar
    )
    saveCookies(jar.items)

    const responseHeaders = raw.headers.filter((item) => item.name.toLowerCase() !== 'set-cookie')
    const durationMs = Date.now() - started
    const responseView: ResponseView = {
      status: raw.status,
      statusText: raw.statusText,
      headers: Object.fromEntries(responseHeaders.map((item) => [item.name.toLowerCase(), item.value])),
      body: raw.text,
      cookies: jar.items.filter((item) => cookieMatches(item, new URL(raw.url)))
    }
    const postScripts = [
      request.postScript,
      ...[...(scope.folders ?? [])].reverse().map((folder) => folder.postScript),
      scope.collection?.postScript ?? ''
    ]
    for (const code of postScripts) {
      executeScript(code, variables, logs, assertionResults, undefined, responseView)
    }
    evaluateAssertions(
      request.assertions,
      raw.status,
      responseHeaders,
      raw.text,
      durationMs,
      assertionResults
    )
    applyExtract(
      request.extract,
      raw.status,
      responseHeaders,
      raw.text,
      responseView.cookies,
      variables,
      extracted
    )
    for (const [key, value] of Object.entries(extracted)) scope.runtime[key] = value

    const result: ApiSendResult = {
      ok: raw.status >= 200 && raw.status < 400 && !assertionResults.some((item) => !item.passed),
      status: raw.status,
      statusText: raw.statusText,
      url: raw.url,
      durationMs,
      size: raw.size,
      headers: responseHeaders,
      body: raw.binary ? raw.base64 : raw.text,
      binary: raw.binary,
      truncated: raw.truncated,
      contentType: String(raw.headers.find((item) => item.name.toLowerCase() === 'content-type')?.value ?? ''),
      assertions: assertionResults,
      extracted,
      logs,
      cookies: responseView.cookies,
      missingVariables: [...missing]
    }
    if (options.saveHistory !== false) {
      appendHistory({
        id: newId('hs'),
        at: Date.now(),
        request: normalizeRequest(request),
        status: result.status,
        statusText: result.statusText,
        durationMs: result.durationMs,
        size: result.size,
        url: result.url
      })
    }
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const durationMs = Date.now() - started
    if (options.saveHistory !== false) {
      appendHistory({
        id: newId('hs'),
        at: Date.now(),
        request: normalizeRequest(request),
        status: 0,
        statusText: '',
        durationMs,
        size: 0,
        url: request.url,
        error: message
      })
    }
    return {
      ok: false,
      status: 0,
      statusText: '',
      url: request.url,
      durationMs,
      size: 0,
      headers: [],
      body: '',
      binary: false,
      truncated: false,
      contentType: '',
      assertions: assertionResults,
      extracted,
      logs,
      cookies: [],
      missingVariables: [...missing],
      error: message
    }
  }
}

function maskKeyValues(list: ApiKeyValue[]): ApiKeyValue[] {
  return list.map((item) => ({ ...item, value: item.secret ? '***' : item.value }))
}

export function maskRequest(request: ApiRequest): ApiRequest {
  return {
    ...request,
    params: maskKeyValues(request.params),
    headers: request.headers.map((item) => ({
      ...item,
      value: SECRET_KEY.test(item.key) ? '***' : item.value
    })),
    auth: {
      ...request.auth,
      token: request.auth.token ? '***' : '',
      password: request.auth.password ? '***' : '',
      value: request.auth.value ? '***' : ''
    },
    examples: request.examples.map((example) => ({ ...example, body: '' }))
  }
}

function maskCollection(collection: ApiCollection): ApiCollection {
  const walk = (nodes: ApiNode[]): ApiNode[] =>
    nodes.map((node) =>
      node.type === 'folder'
        ? { type: 'folder', folder: { ...node.folder, children: walk(node.folder.children) } }
        : { type: 'request', request: maskRequest(node.request) }
    )
  return {
    ...collection,
    variables: maskKeyValues(collection.variables),
    children: walk(collection.children)
  }
}

export interface ApiMaskedState {
  collections: ApiCollection[]
  environments: ApiEnvironment[]
  globals: ApiKeyValue[]
  history: ApiHistoryEntry[]
  cookies: ApiCookie[]
}

export function maskedState(): ApiMaskedState {
  const state = apiState()
  return {
    collections: state.collections.map(maskCollection),
    environments: state.environments.map((env) => ({
      ...env,
      variables: maskKeyValues(env.variables)
    })),
    globals: maskKeyValues(state.globals),
    history: state.history.map((entry) => ({
      ...entry,
      request: maskRequest(entry.request)
    })),
    cookies: state.cookies
  }
}

// ---------- 查找 ----------

interface ResolvedRequest {
  collection?: ApiCollection
  folders: ApiFolder[]
  request: ApiRequest
}

export function findRequest(ref: string, collectionId?: string): ResolvedRequest {
  const value = ref.trim()
  if (!value) throw new Error('缺少请求标识')
  const collections = loadCollections().filter((item) => !collectionId || item.id === collectionId)
  const matches: ResolvedRequest[] = []
  const walk = (collection: ApiCollection, nodes: ApiNode[], folders: ApiFolder[]): void => {
    for (const node of nodes) {
      if (node.type === 'folder') walk(collection, node.folder.children, [...folders, node.folder])
      else if (node.request.id === value || node.request.name === value) {
        matches.push({ collection, folders, request: node.request })
      }
    }
  }
  for (const collection of collections) walk(collection, collection.children, [])
  if (!matches.length) throw new Error(`请求不存在：${value}`)
  if (matches.length > 1) throw new Error('存在多个同名请求，请改用请求 id')
  return matches[0]
}

function resolveEnvironment(environmentId?: string): ApiEnvironment | undefined {
  if (!environmentId) return undefined
  const file = loadEnvironmentFile()
  return file.environments.find(
    (item) => item.id === environmentId || item.name === environmentId
  )
}

export function send(input: ApiSendInput): Promise<ApiSendResult> {
  const envFile = loadEnvironmentFile()
  const environment = resolveEnvironment(input.environmentId)
  const runtime = { ...(input.variables ?? {}) }
  if (input.request) {
    const collection = input.collectionId
      ? loadCollections().find((item) => item.id === input.collectionId)
      : undefined
    return sendRequest(
      input.request,
      { collection, folders: [], environment, globals: envFile.globals, runtime },
      { saveHistory: input.saveHistory }
    )
  }
  if (!input.ref) throw new Error('缺少 ref 或 request')
  const resolved = findRequest(input.ref, input.collectionId)
  return sendRequest(
    resolved.request,
    {
      collection: resolved.collection,
      folders: resolved.folders,
      environment,
      globals: envFile.globals,
      runtime
    },
    { saveHistory: input.saveHistory }
  )
}

function flattenRequests(
  nodes: ApiNode[],
  folders: ApiFolder[],
  out: Array<{ request: ApiRequest; folders: ApiFolder[] }>
): void {
  for (const node of nodes) {
    if (node.type === 'folder') flattenRequests(node.folder.children, [...folders, node.folder], out)
    else out.push({ request: node.request, folders })
  }
}

export async function run(input: ApiRunInput): Promise<ApiRunResult> {
  const collection = loadCollections().find((item) => item.id === input.collectionId || item.name === input.collectionId)
  if (!collection) throw new Error('集合不存在')
  const envFile = loadEnvironmentFile()
  const environment = resolveEnvironment(input.environmentId)
  const runtime = { ...(input.variables ?? {}) }
  const requests: Array<{ request: ApiRequest; folders: ApiFolder[] }> = []
  flattenRequests(collection.children, [], requests)
  const stopOnFailure = input.stopOnFailure !== false
  const started = Date.now()
  const items: ApiRunResult['items'] = []
  let passed = 0
  let failed = 0
  let stopped = false
  for (const entry of requests.slice(0, MAX_REQUESTS_PER_RUN)) {
    if (Date.now() - started > MAX_RUN_MS) {
      stopped = true
      break
    }
    const result = await sendRequest(
      entry.request,
      { collection, folders: entry.folders, environment, globals: envFile.globals, runtime },
      { saveHistory: true }
    )
    const failedAssertions = result.assertions.filter((item) => !item.passed).length
    const itemFailed = failedAssertions > 0 || !result.ok
    if (itemFailed) failed++
    else passed++
    items.push({
      requestId: entry.request.id,
      name: entry.request.name,
      ok: !itemFailed,
      status: result.status,
      durationMs: result.durationMs,
      passed: result.assertions.length - failedAssertions,
      failed: failedAssertions,
      error: result.error
    })
    if (itemFailed && stopOnFailure) {
      stopped = true
      break
    }
  }
  return { total: requests.length, passed, failed, stopped, items }
}

// ---------- cURL 导入 ----------

function splitCurl(text: string): string[] {
  const source = text.replace(/\\\r?\n/g, ' ').replace(/\^\r?\n/g, ' ')
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (quote) {
      if (char === quote) {
        quote = null
      } else if (char === '\\' && quote === '"' && index + 1 < source.length) {
        current += source[++index]
      } else {
        current += char
      }
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (char === '\\' && index + 1 < source.length) {
      current += source[++index]
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  return tokens
}

function parseHeaderLine(line: string): { name: string; value: string } | null {
  const index = line.indexOf(':')
  if (index <= 0) return null
  return { name: line.slice(0, index).trim(), value: line.slice(index + 1).trim() }
}

export function importCurl(source: string): ApiRequestDraft {
  const tokens = splitCurl(source.trim())
  if (!tokens.length) throw new Error('请粘贴 curl 命令')
  if (tokens[0].toLowerCase() === 'curl') tokens.shift()
  const warnings: string[] = []
  let method = ''
  let url = ''
  const headers: ApiKeyValue[] = []
  const form: ApiKeyValue[] = []
  const data: string[] = []
  let basic: { username: string; password: string } | null = null
  let insecure = false
  let follow = false
  const takeValue = (token: string, index: number): [string, number] => {
    const equals = token.indexOf('=')
    if (equals > 0 && token.startsWith('--')) return [token.slice(equals + 1), index]
    if (token.length > 2 && token[0] === '-' && token[1] !== '-') return [token.slice(2), index]
    const next = tokens[index + 1]
    if (next === undefined) throw new Error(`参数 ${token} 缺少值`)
    return [next, index + 1]
  }
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token.startsWith('-')) {
      if (!url) url = token
      else warnings.push(`忽略多余参数：${token}`)
      continue
    }
    const flag = token.split('=')[0]
    if (['-X', '--request'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      method = value.toUpperCase()
      index = next
    } else if (['-H', '--header'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      const header = parseHeaderLine(value)
      if (header) headers.push({ id: newId('kv'), key: header.name, value: header.value, enabled: true })
      index = next
    } else if (['-d', '--data', '--data-raw', '--data-binary', '--data-ascii'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      data.push(value)
      index = next
    } else if (['-F', '--form'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      const equals = value.indexOf('=')
      if (equals > 0) {
        form.push({
          id: newId('kv'),
          key: value.slice(0, equals),
          value: value.slice(equals + 1).replace(/^@/, ''),
          enabled: true
        })
      }
      index = next
    } else if (['-u', '--user'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      const [username, ...rest] = value.split(':')
      basic = { username, password: rest.join(':') }
      index = next
    } else if (['--url'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      url = value
      index = next
    } else if (['-b', '--cookie'].includes(flag)) {
      const [value, next] = takeValue(token, index)
      if (!value.includes('=') || value.includes(';')) {
        warnings.push('--cookie 文件暂不支持，已忽略')
      } else {
        headers.push({ id: newId('kv'), key: 'Cookie', value, enabled: true })
      }
      index = next
    } else if (['-k', '--insecure'].includes(flag)) {
      insecure = true
    } else if (['-L', '--location'].includes(flag)) {
      follow = true
    } else if (token === '--compressed') {
      // Accept-Encoding 由发送引擎自动处理
    } else {
      warnings.push(`暂不支持的参数：${token}`)
    }
  }
  if (!url) throw new Error('curl 命令里没有找到 URL')
  const headerMap = headersToMap(headers)
  const contentType = Object.entries(headerMap).find(([key]) => key.toLowerCase() === 'content-type')?.[1] ?? ''
  let bodyText = data.join('&')
  let mode: ApiBodyMode = 'none'
  if (form.length) mode = 'form-data'
  else if (data.length) {
    mode = /json/i.test(contentType) ? 'json' : /x-www-form-urlencoded/i.test(contentType) ? 'form-urlencoded' : 'text'
    if (mode === 'form-urlencoded') {
      for (const pair of bodyText.split('&')) {
        const equals = pair.indexOf('=')
        if (equals > 0) {
          form.push({
            id: newId('kv'),
            key: decodeURIComponent(pair.slice(0, equals)),
            value: decodeURIComponent(pair.slice(equals + 1)),
            enabled: true
          })
        }
      }
      bodyText = ''
    }
  }
  if (!method) method = data.length || form.length ? 'POST' : 'GET'
  const request = normalizeRequest({
    name: (() => {
      try {
        const parsed = new URL(url)
        return `${parsed.pathname === '/' ? parsed.hostname : parsed.pathname}`
      } catch {
        return '导入的请求'
      }
    })(),
    method,
    url,
    headers,
    body: { mode, text: bodyText, params: form, filePath: '' },
    auth: basic
      ? { type: 'basic', username: basic.username, password: basic.password }
      : undefined,
    followRedirects: follow,
    verifyTls: !insecure
  })
  return { request, warnings }
}

// ---------- OpenAPI 导入 ----------

function sampleFromSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 6) return null
  const value = schema as Record<string, unknown>
  if (value.example !== undefined) return value.example
  if (Array.isArray(value.enum) && value.enum.length) return value.enum[0]
  const type = text(value.type)
  if (type === 'object' || value.properties) {
    const result: Record<string, unknown> = {}
    const props = (value.properties && typeof value.properties === 'object'
      ? value.properties
      : {}) as Record<string, unknown>
    for (const [key, item] of Object.entries(props)) result[key] = sampleFromSchema(item, depth + 1)
    return result
  }
  if (type === 'array') return [sampleFromSchema(value.items, depth + 1)]
  if (type === 'integer' || type === 'number') return 0
  if (type === 'boolean') return false
  return ''
}

function pickJsonExample(content: unknown): unknown {
  if (!content || typeof content !== 'object') return undefined
  const map = content as Record<string, unknown>
  const entry = (map['application/json'] ?? Object.values(map)[0]) as Record<string, unknown> | undefined
  if (!entry) return undefined
  if (entry.example !== undefined) return entry.example
  if (entry.examples && typeof entry.examples === 'object') {
    const first = Object.values(entry.examples as Record<string, unknown>)[0] as
      | Record<string, unknown>
      | undefined
    if (first?.value !== undefined) return first.value
  }
  return sampleFromSchema(entry.schema)
}

export function importOpenapi(source: string, fallbackName = '导入的接口'): ApiCollection {
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(source) as Record<string, unknown>
  } catch {
    throw new Error('只支持 JSON 格式的 OpenAPI / Swagger；YAML 请先转换为 JSON')
  }
  const isV3 = typeof doc.openapi === 'string' && doc.openapi.startsWith('3')
  const isV2 = doc.swagger === '2.0'
  if (!isV3 && !isV2) throw new Error('不是 OpenAPI 3 或 Swagger 2 文档')
  const info = (doc.info && typeof doc.info === 'object' ? doc.info : {}) as Record<string, unknown>
  const collection: ApiCollection = normalizeCollection({
    name: text(info.title, fallbackName),
    description: [text(info.description), text(info.version) ? `版本：${info.version}` : '']
      .filter(Boolean)
      .join('\n\n'),
    variables: [],
    children: []
  })
  let baseUrl = ''
  if (isV3) {
    const servers = Array.isArray(doc.servers) ? doc.servers : []
    const first = (servers[0] && typeof servers[0] === 'object' ? servers[0] : {}) as Record<string, unknown>
    baseUrl = text(first.url)
  } else {
    const schemes = Array.isArray(doc.schemes) ? doc.schemes : ['http']
    const host = text(doc.host)
    const basePath = text(doc.basePath)
    baseUrl = host ? `${text(schemes[0], 'http')}://${host}${basePath}` : basePath
  }
  baseUrl = baseUrl.replace(/\/$/, '')
  if (baseUrl) {
    collection.variables.push({
      id: newId('kv'),
      key: 'baseUrl',
      value: baseUrl,
      enabled: true
    })
  }
  const folders = new Map<string, ApiFolder>()
  const folderFor = (tag: string): ApiFolder => {
    const key = tag || '默认'
    let folder = folders.get(key)
    if (!folder) {
      folder = normalizeFolder({ name: key })
      folders.set(key, folder)
      collection.children.push({ type: 'folder', folder })
    }
    return folder
  }
  const paths = (doc.paths && typeof doc.paths === 'object' ? doc.paths : {}) as Record<string, unknown>
  const addedVariables = new Set(collection.variables.map((item) => item.key))
  for (const [rawPath, rawItem] of Object.entries(paths)) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as Record<string, unknown>
    const itemParams = Array.isArray(item.parameters) ? item.parameters : []
    for (const methodKey of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']) {
      const operation = item[methodKey]
      if (!operation || typeof operation !== 'object') continue
      const op = operation as Record<string, unknown>
      const tags = Array.isArray(op.tags) ? op.tags : []
      const tag = typeof tags[0] === 'string' ? tags[0] : '默认'
      const params: ApiKeyValue[] = []
      const headers: ApiKeyValue[] = []
      let requestBody: ApiBody = normalizeBody(undefined)
      const consumeParam = (rawParam: unknown): void => {
        if (!rawParam || typeof rawParam !== 'object') return
        const param = rawParam as Record<string, unknown>
        const where = text(param.in)
        const name = text(param.name)
        if (!name) return
        const schema = (param.schema && typeof param.schema === 'object' ? param.schema : {}) as Record<
          string,
          unknown
        >
        const example =
          param.example !== undefined
            ? param.example
            : schema.example !== undefined
              ? schema.example
              : schema.default !== undefined
                ? schema.default
                : param.default
        if (where === 'path' && !addedVariables.has(name)) {
          collection.variables.push({
            id: newId('kv'),
            key: name,
            value: example === undefined ? '' : String(example),
            enabled: true
          })
          addedVariables.add(name)
        } else if (where === 'query') {
          params.push({
            id: newId('kv'),
            key: name,
            value: example === undefined ? '' : String(example),
            enabled: true
          })
        } else if (where === 'header') {
          headers.push({
            id: newId('kv'),
            key: name,
            value: example === undefined ? '' : String(example),
            enabled: true
          })
        }
      }
      itemParams.forEach(consumeParam)
      if (Array.isArray(op.parameters)) op.parameters.forEach(consumeParam)
      const requestBodyRaw = op.requestBody
      if (requestBodyRaw && typeof requestBodyRaw === 'object') {
        const body = requestBodyRaw as Record<string, unknown>
        const example = pickJsonExample(body.content)
        if (example !== undefined) {
          requestBody = normalizeBody({
            mode: 'json',
            text: typeof example === 'string' ? example : JSON.stringify(example, null, 2)
          })
        }
      }
      if (isV2) {
        const bodyParam = [...itemParams, ...(Array.isArray(op.parameters) ? op.parameters : [])].find(
          (param) =>
            param &&
            typeof param === 'object' &&
            (param as Record<string, unknown>).in === 'body'
        ) as Record<string, unknown> | undefined
        if (bodyParam) {
          const sample = sampleFromSchema(bodyParam.schema)
          requestBody = normalizeBody({ mode: 'json', text: JSON.stringify(sample, null, 2) })
        }
      }
      const examples: ApiExample[] = []
      const responses = (op.responses && typeof op.responses === 'object' ? op.responses : {}) as Record<
        string,
        unknown
      >
      for (const [statusKey, rawResponse] of Object.entries(responses)) {
        const status = Number(statusKey)
        if (!Number.isInteger(status) || status < 200 || status >= 400) continue
        const response = (rawResponse && typeof rawResponse === 'object' ? rawResponse : {}) as Record<
          string,
          unknown
        >
        let sample: unknown = isV2 ? response.examples : pickJsonExample(response.content)
        if (isV2 && sample && typeof sample === 'object') {
          const map = sample as Record<string, unknown>
          sample = map['application/json'] ?? Object.values(map)[0]
        }
        if (sample === undefined) continue
        examples.push({
          id: newId('eg'),
          name: `${status} 示例`,
          status,
          headers: [{ name: 'Content-Type', value: 'application/json' }],
          body: typeof sample === 'string' ? sample : JSON.stringify(sample, null, 2),
          at: Date.now()
        })
        break
      }
      const description = [text(op.summary), text(op.description)].filter(Boolean).join('\n\n')
      const request = normalizeRequest({
        name: text(op.summary, text(op.operationId, `${methodKey.toUpperCase()} ${rawPath}`)),
        method: methodKey.toUpperCase(),
        url: `${baseUrl ? '{{baseUrl}}' : ''}${rawPath.replace(/\{([^}]+)\}/g, '{{$1}}')}`,
        params,
        headers,
        body: requestBody,
        description,
        examples
      })
      folderFor(tag).children.push({ type: 'request', request })
    }
  }
  collection.children = collection.children.filter(
    (node) => node.type !== 'folder' || node.folder.children.length
  )
  return collection
}

export function importOpenapiAndSave(source: string, fallbackName?: string): ApiState {
  const collection = importOpenapi(source, fallbackName)
  const list = loadCollections()
  list.unshift(collection)
  saveCollections(list)
  return apiState()
}

// ---------- 文档 ----------

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function displayValue(value: string, secret?: boolean): string {
  return secret && value ? '***' : value
}

function requestMarkdown(request: ApiRequest): string[] {
  const lines: string[] = []
  lines.push(`#### ${request.name}`, '')
  lines.push(`\`${request.method}\` \`${request.url || '（未填写 URL）'}\``, '')
  if (request.description.trim()) lines.push(request.description.trim(), '')
  const params = request.params.filter((item) => item.enabled && item.key)
  if (params.length) {
    lines.push('**Query 参数**', '', '| 参数 | 值 |', '|---|---|')
    for (const item of params) lines.push(`| ${escapeCell(item.key)} | ${escapeCell(displayValue(item.value, item.secret))} |`)
    lines.push('')
  }
  const headers = request.headers.filter((item) => item.enabled && item.key)
  if (headers.length) {
    lines.push('**请求头**', '', '| 名称 | 值 |', '|---|---|')
    for (const item of headers) lines.push(`| ${escapeCell(item.key)} | ${escapeCell(displayValue(item.value, item.secret))} |`)
    lines.push('')
  }
  if (request.auth.type !== 'none') {
    lines.push(`**认证**：${request.auth.type}`, '')
  }
  if (request.body.mode !== 'none') {
    lines.push(`**请求体**（${request.body.mode}）`, '')
    if (request.body.text) lines.push('```', request.body.text, '```', '')
    if (request.body.params.some((item) => item.enabled && item.key)) {
      lines.push('| 字段 | 值 |', '|---|---|')
      for (const item of request.body.params.filter((entry) => entry.enabled && entry.key)) {
        lines.push(`| ${escapeCell(item.key)} | ${escapeCell(displayValue(item.value, item.secret))} |`)
      }
      lines.push('')
    }
  }
  for (const example of request.examples) {
    lines.push(`**响应示例（${example.status}）**`, '')
    lines.push('```', example.body.slice(0, 5000), '```', '')
  }
  return lines
}

export function collectionMarkdown(collection: ApiCollection): string {
  const lines: string[] = [`# ${collection.name}`, '']
  if (collection.description.trim()) lines.push(collection.description.trim(), '')
  const vars = collection.variables.filter((item) => item.enabled && item.key)
  if (vars.length) {
    lines.push('## 变量', '', '| 名称 | 默认值 |', '|---|---|')
    for (const item of vars) lines.push(`| ${escapeCell(item.key)} | ${escapeCell(displayValue(item.value, item.secret))} |`)
    lines.push('')
  }
  const walk = (nodes: ApiNode[], depth: number): void => {
    for (const node of nodes) {
      if (node.type === 'folder') {
        lines.push(`${'#'.repeat(Math.min(depth + 2, 6))} ${node.folder.name}`, '')
        if (node.folder.description.trim()) lines.push(node.folder.description.trim(), '')
        walk(node.folder.children, depth + 1)
      } else {
        lines.push(...requestMarkdown(node.request))
      }
    }
  }
  walk(collection.children, 0)
  return lines.join('\n').trimEnd() + '\n'
}

export function findCollection(ref: string): ApiCollection {
  const value = ref.trim()
  const collection = loadCollections().find(
    (item) => item.id === value || item.name === value
  )
  if (!collection) throw new Error(`集合不存在：${ref}`)
  return collection
}

export function collectionDocs(ref: string): { markdown: string } {
  return { markdown: collectionMarkdown(findCollection(ref)) }
}

export function exportDocsToFile(ref: string, file: string): string {
  const markdown = collectionMarkdown(findCollection(ref))
  writeFileSync(file, markdown, 'utf8')
  return file
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}
