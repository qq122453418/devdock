import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { loadMockSources, type ApiMockSources } from './api-client'
import type {
  ApiCollection,
  ApiEnvironment,
  ApiExample,
  ApiKeyValue,
  ApiRequest,
  MockHit,
  MockStartInput,
  MockStatus
} from '../../shared/types'

const DEFAULT_PORT = 3211
const MAX_HITS = 200
const MAX_DELAY = 10000
const VARIABLE_PATTERN = /\{\{\s*([\w.-]+)\s*\}\}/g
const KEY_SEPARATOR = '\u0001'

interface MockCandidate {
  method: string
  host: string
  path: string
  regex: RegExp
  request: ApiRequest
  collection: ApiCollection
}

interface MockIndex {
  all: MockCandidate[]
  byHost: Map<string, MockCandidate[]>
  byCollectionHost: Map<string, MockCandidate[]>
  collectionIds: Set<string>
  collections: Array<{
    id: string
    name: string
    requestCount: number
    targets: Array<{ host: string; requestCount: number }>
  }>
  skipped: Array<{ id: string; name: string; collection: string; reason: string }>
  duplicates: Array<{
    method: string
    host: string
    path: string
    requests: Array<{ id: string; name: string; collectionId: string; collection: string }>
  }>
  routeCount: number
}

let server: Server | null = null
let port = DEFAULT_PORT
let environment: { id: string; name: string } | null = null
let startedAt = 0
let hits: MockHit[] = []

function keyOf(...parts: string[]): string {
  return parts.join(KEY_SEPARATOR)
}

function normalizePort(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_PORT
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('Mock 端口需要是 1-65535 的整数')
  }
  return parsed
}

function listen(httpServer: Server, value: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    httpServer.once('error', onError)
    httpServer.listen(value, '127.0.0.1', () => {
      httpServer.off('error', onError)
      resolve()
    })
  })
}

function normalizePath(value: string): string {
  let path = value.trim()
  if (!path) return '/'
  if (!path.startsWith('/')) path = `/${path}`
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return path
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 解析渲染后的请求 URL：绝对地址取 host + path，相对路径 host 为空 */
function parseUrl(value: string): { host: string; path: string } | null {
  const url = value.trim()
  if (!url) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      return { host: parsed.host.toLowerCase(), path: normalizePath(parsed.pathname) }
    } catch {
      return null
    }
  }
  if (url.startsWith('/')) return { host: '', path: normalizePath(url) }
  return { host: '', path: normalizePath(`/${url}`) }
}

function isPlaceholder(segment: string): boolean {
  return /^\{[^}]+\}$/.test(segment) || /^:[^/]+$/.test(segment) || /\{\{[^}]+\}\}/.test(segment)
}

function canonicalPath(path: string): string {
  return path
    .split('/')
    .map((segment) => (isPlaceholder(segment) ? '{}' : segment))
    .join('/')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileSegment(segment: string): string {
  if (/^\{[^}]+\}$/.test(segment) || /^:[^/]+$/.test(segment)) return '([^/]+)'
  return segment
    .split(/(\{\{[^}]+\}\})/g)
    .map((part) => (/^\{\{[^}]+\}\}$/.test(part) ? '([^/]+)' : escapeRegExp(part)))
    .join('')
}

function compilePath(path: string): RegExp {
  const body = path
    .split('/')
    .map((segment) => compileSegment(segment))
    .join('/')
  return new RegExp(`^${body}/?$`)
}

function resolveEnvironment(
  environments: ApiEnvironment[],
  ref: string | null | undefined
): ApiEnvironment | undefined {
  const value = (ref ?? '').trim()
  if (!value) return undefined
  return environments.find((item) => item.id === value || item.name === value)
}

function buildVariables(
  globals: ApiKeyValue[],
  collection: ApiCollection,
  environment: ApiEnvironment | undefined
): Record<string, string> {
  const map: Record<string, string> = {}
  for (const item of globals) if (item.enabled && item.key) map[item.key] = item.value
  for (const item of collection.variables) if (item.enabled && item.key) map[item.key] = item.value
  for (const item of environment?.variables ?? []) {
    if (item.enabled && item.key) map[item.key] = item.value
  }
  return map
}

function resolveText(value: string, variables: Record<string, string>): string {
  return (value ?? '').replace(VARIABLE_PATTERN, (raw, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name) ? variables[name] : raw
  )
}

/** 返回渲染后仍未解析的变量名 */
function missingVariables(value: string): string[] {
  const matches = value.match(/\{\{\s*([\w.-]+)\s*\}\}/g) ?? []
  return [...new Set(matches.map((item) => item.replace(/[{}\s]/g, '')))]
}

function buildIndex(sources: ApiMockSources, environment?: ApiEnvironment): MockIndex {
  const all: MockCandidate[] = []
  const byHost = new Map<string, MockCandidate[]>()
  const byCollectionHost = new Map<string, MockCandidate[]>()
  const collectionIds = new Set<string>()
  const collections: MockIndex['collections'] = []
  const skipped: MockIndex['skipped'] = []

  const push = (map: Map<string, MockCandidate[]>, key: string, item: MockCandidate): void => {
    const list = map.get(key) ?? []
    list.push(item)
    map.set(key, list)
  }

  for (const collection of sources.collections) {
    collectionIds.add(collection.id)
    const variables = buildVariables(sources.globals, collection, environment)
    const targets = new Map<string, number>()
    let requestCount = 0

    const visit = (nodes: typeof collection.children): void => {
      for (const node of nodes) {
        if (node.type === 'folder') {
          visit(node.folder.children)
          continue
        }
        const request = node.request
        if (!request.url.trim()) {
          skipped.push({
            id: request.id,
            name: request.name,
            collection: collection.name,
            reason: '未填写 URL'
          })
          continue
        }

        const rendered = resolveText(request.url, variables)
        const missing = missingVariables(rendered)
        if (missing.length) {
          skipped.push({
            id: request.id,
            name: request.name,
            collection: collection.name,
            reason: `缺少变量 ${missing.join('、')}`
          })
          continue
        }

        const parsed = parseUrl(rendered)
        if (!parsed) {
          skipped.push({
            id: request.id,
            name: request.name,
            collection: collection.name,
            reason: '无法解析 URL'
          })
          continue
        }

        const host = parsed.host
        const candidate: MockCandidate = {
          method: request.method.toUpperCase(),
          host,
          path: parsed.path,
          regex: compilePath(parsed.path),
          request,
          collection
        }
        all.push(candidate)
        push(byHost, keyOf(host), candidate)
        push(byCollectionHost, keyOf(collection.id, host), candidate)
        targets.set(host, (targets.get(host) ?? 0) + 1)
        requestCount++
      }
    }
    visit(collection.children)

    collections.push({
      id: collection.id,
      name: collection.name,
      requestCount,
      targets: [...targets.entries()].map(([host, count]) => ({
        host,
        requestCount: count
      }))
    })
  }

  const groups = new Map<string, MockCandidate[]>()
  for (const candidate of all) {
    const key = keyOf(candidate.method, candidate.host, canonicalPath(candidate.path))
    const list = groups.get(key) ?? []
    list.push(candidate)
    groups.set(key, list)
  }
  const duplicates = [...groups.values()]
    .filter((list) => list.length > 1)
    .map((list) => ({
      method: list[0].method,
      host: list[0].host,
      path: list[0].path,
      requests: list.map((item) => ({
        id: item.request.id,
        name: item.request.name,
        collectionId: item.collection.id,
        collection: item.collection.name
      }))
    }))

  return {
    all,
    byHost,
    byCollectionHost,
    collectionIds,
    collections,
    skipped,
    duplicates,
    routeCount: groups.size
  }
}

function restPath(segments: string[], skip: number): string {
  return normalizePath(`/${segments.slice(skip).join('/')}`)
}

function pickCandidate(
  list: MockCandidate[],
  requestRef: string | null
): MockCandidate | undefined {
  if (!list.length) return undefined
  const raw = (requestRef ?? '').trim()
  if (!raw) return list[0]
  return (
    list.find((item) => item.request.id === raw) ??
    list.find((item) => item.request.name === raw) ??
    list[0]
  )
}

/**
 * 路由优先级：
 *   /<集合ID>/<host>/<path> > /<集合ID>/<path> > /<host>/<path> > /<path>。
 * host 来自请求 URL 渲染后的地址；相对路径请求 host 为空。
 */
function resolveCandidate(
  index: MockIndex,
  method: string,
  path: string,
  requestRef: string | null
): MockCandidate | undefined {
  const segments = path.split('/').filter(Boolean)
  const first = segments[0]

  if (first && index.collectionIds.has(first)) {
    if (segments.length >= 2) {
      const host = segments[1].toLowerCase()
      const rest = restPath(segments, 2)
      const list = (index.byCollectionHost.get(keyOf(first, host)) ?? []).filter(
        (item) => item.method === method && item.regex.test(rest)
      )
      if (list.length) return pickCandidate(list, requestRef)
    }
    const rest = restPath(segments, 1)
    const list = (index.byCollectionHost.get(keyOf(first, '')) ?? []).filter(
      (item) => item.method === method && item.regex.test(rest)
    )
    return pickCandidate(list, requestRef)
  }

  if (segments.length >= 1) {
    const host = segments[0].toLowerCase()
    const rest = restPath(segments, 1)
    const list = (index.byHost.get(keyOf(host)) ?? []).filter(
      (item) => item.method === method && item.regex.test(rest)
    )
    if (list.length) return pickCandidate(list, requestRef)
  }

  const list = (index.byHost.get(keyOf('')) ?? []).filter(
    (item) => item.method === method && item.regex.test(path)
  )
  return pickCandidate(list, requestRef)
}

function pickExample(request: ApiRequest, value: string | null): ApiExample | undefined {
  const examples = request.examples ?? []
  if (!examples.length) return undefined
  const raw = (value ?? '').trim()
  if (!raw) return examples[0]
  if (/^\d+$/.test(raw)) return examples[Number(raw) - 1] ?? examples[0]
  return examples.find((item) => item.name === raw) ?? examples[0]
}

function overrideStatus(value: string | null, fallback: number): number {
  const parsed = Number((value ?? '').trim())
  if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) return fallback || 200
  return parsed
}

function clampDelay(value: string | null): number {
  const parsed = Number((value ?? '').trim())
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.min(MAX_DELAY, Math.round(parsed))
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase())
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function record(entry: Omit<MockHit, 'at'>): void {
  hits.unshift({ at: Date.now(), ...entry })
  if (hits.length > MAX_HITS) hits.length = MAX_HITS
}

function activeEnvironment(sources: ApiMockSources): ApiEnvironment | undefined {
  return environment ? resolveEnvironment(sources.environments, environment.id) : undefined
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const started = Date.now()
  const method = (req.method ?? 'GET').toUpperCase()
  const search = new URL(req.url ?? '/', 'http://mock.local')
  const path = normalizePath(decodePath(search.pathname))
  const cors: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*'
  }

  if (method === 'OPTIONS') {
    res.writeHead(204, cors)
    res.end()
    record({ method, path, status: 204, durationMs: Date.now() - started, note: '预检' })
    return
  }

  const sources = loadMockSources()
  const environmentNow = activeEnvironment(sources)
  const index = buildIndex(sources, environmentNow)
  const candidate = resolveCandidate(index, method, path, search.searchParams.get('__request'))

  if (!candidate) {
    res.writeHead(404, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        error: 'NOT_FOUND',
        message:
          '没有匹配的 Mock 路由；请把 baseURL 指向对应 host 地址 /<host>/，请求路径保持不变',
        method,
        path
      })
    )
    record({ method, path, status: 404, durationMs: Date.now() - started, note: '未命中路由' })
    return
  }

  const example = pickExample(candidate.request, search.searchParams.get('__example'))
  if (!example) {
    res.writeHead(404, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        error: 'NOT_FOUND',
        message: `请求「${candidate.request.name}」还没有示例响应`
      })
    )
    record({
      method,
      path,
      status: 404,
      durationMs: Date.now() - started,
      request: candidate.request.name,
      collection: candidate.collection.name,
      note: '无示例'
    })
    return
  }

  const delay = clampDelay(search.searchParams.get('__delay'))
  if (delay > 0) await sleep(delay)

  const status = overrideStatus(search.searchParams.get('__status'), example.status)
  const variables = buildVariables(sources.globals, candidate.collection, environmentNow)
  const headers: Record<string, string> = { ...cors }
  for (const item of example.headers) {
    const name = resolveText(item.name, variables).trim()
    if (!name || hasHeader(headers, name)) continue
    if (/^(content-length|transfer-encoding|connection)$/i.test(name)) continue
    headers[name] = resolveText(item.value, variables)
  }
  if (!hasHeader(headers, 'content-type')) {
    headers['Content-Type'] = 'application/json; charset=utf-8'
  }
  headers['X-Mock-Request'] = encodeURIComponent(candidate.request.name)
  headers['X-Mock-Collection'] = encodeURIComponent(candidate.collection.name)

  res.writeHead(status, headers)
  res.end(resolveText(example.body, variables))
  record({
    method,
    path,
    status,
    durationMs: Date.now() - started,
    request: candidate.request.name,
    collection: candidate.collection.name
  })
}

function closeServer(): void {
  const active = server
  server = null
  environment = null
  startedAt = 0
  if (active) {
    ;(active as Server & { closeAllConnections?: () => void }).closeAllConnections?.()
    active.close()
  }
}

export async function startMock(input: MockStartInput = {}): Promise<MockStatus> {
  closeServer()
  const nextPort = normalizePort(input.port)
  const sources = loadMockSources()
  const environmentNow = resolveEnvironment(sources.environments, input.environment)
  const httpServer = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: 'INTERNAL', message: String(error) }))
      } else {
        res.end()
      }
    })
  })

  try {
    await listen(httpServer, nextPort)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EADDRINUSE') {
      throw new Error(`Mock 端口 ${nextPort} 已被占用，请换一个端口`)
    }
    if (code === 'EACCES') {
      throw new Error(`没有权限监听 Mock 端口 ${nextPort}`)
    }
    throw error
  }

  server = httpServer
  port = nextPort
  environment = environmentNow
    ? { id: environmentNow.id, name: environmentNow.name }
    : null
  startedAt = Date.now()
  hits = []
  return mockStatus()
}

export function stopMock(): MockStatus {
  closeServer()
  return mockStatus()
}

/** 应用退出时调用，不构建状态 */
export function stopMockServer(): void {
  closeServer()
}

export function mockStatus(environmentRef?: string): MockStatus {
  const sources = loadMockSources()
  const current = environment
    ? resolveEnvironment(sources.environments, environment.id)
    : resolveEnvironment(sources.environments, environmentRef)
  const index = buildIndex(sources, current)
  const base = `http://127.0.0.1:${port}`
  return {
    running: Boolean(server),
    port,
    url: base,
    environment: current ? { id: current.id, name: current.name } : null,
    routeCount: index.routeCount,
    requestCount: index.all.length,
    collections: index.collections.map((item) => ({
      id: item.id,
      name: item.name,
      baseUrl: `${base}/${item.id}`,
      requestCount: item.requestCount,
      targets: item.targets.map((target) => ({
        host: target.host,
        requestCount: target.requestCount,
        baseUrl: target.host ? `${base}/${target.host}` : `${base}/${item.id}`,
        scopedBaseUrl: target.host ? `${base}/${item.id}/${target.host}` : `${base}/${item.id}`
      }))
    })),
    skipped: index.skipped,
    duplicates: index.duplicates.map((item) => ({
      method: item.method,
      host: item.host,
      path: item.path,
      requests: item.requests.map((request) => ({
        id: request.id,
        name: request.name,
        collection: request.collection
      }))
    })),
    startedAt: server ? startedAt : undefined,
    hits: hits.slice(0, 50)
  }
}

export function mockHits(lines?: number): MockHit[] {
  const value = Number(lines)
  const limit =
    Number.isFinite(value) && value > 0 ? Math.min(MAX_HITS, Math.trunc(value)) : 50
  return hits.slice(0, limit)
}

export function clearMockHits(): MockStatus {
  hits = []
  return mockStatus()
}
