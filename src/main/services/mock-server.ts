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
  path: string
  regex: RegExp
  request: ApiRequest
  collection: ApiCollection
}

interface MockIndex {
  all: MockCandidate[]
  byCollection: Map<string, MockCandidate[]>
  byRequest: Map<string, MockCandidate>
  collectionIds: Set<string>
  collections: Array<{
    id: string
    name: string
    requestCount: number
    requests: Array<{ id: string; name: string; method: string; path: string }>
  }>
  skipped: Array<{ id: string; name: string; collection: string; reason: string }>
  duplicates: Array<{
    method: string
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

/** 取请求 URL 的 path：忽略协议、host、query 与 hash */
function pathOf(url: string): string {
  let value = (url ?? '').trim().split('#')[0].split('?')[0]
  if (!value) return ''
  const scheme = value.match(/^[a-z][a-z0-9+.-]*:\/\//i)
  if (scheme) {
    const rest = value.slice(scheme[0].length)
    const slash = rest.indexOf('/')
    value = slash >= 0 ? rest.slice(slash) : '/'
  } else {
    value = value.replace(/^\{\{[^}]+\}\}/, '')
  }
  return normalizePath(value)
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

function buildIndex(sources: ApiMockSources): MockIndex {
  const all: MockCandidate[] = []
  const byCollection = new Map<string, MockCandidate[]>()
  const byRequest = new Map<string, MockCandidate>()
  const collectionIds = new Set<string>()
  const collections: MockIndex['collections'] = []
  const skipped: MockIndex['skipped'] = []

  for (const collection of sources.collections) {
    collectionIds.add(collection.id)
    const requests: Array<{ id: string; name: string; method: string; path: string }> = []
    const visit = (nodes: typeof collection.children): void => {
      for (const node of nodes) {
        if (node.type === 'folder') {
          visit(node.folder.children)
          continue
        }
        const request = node.request
        const path = pathOf(request.url)
        if (!path) {
          skipped.push({
            id: request.id,
            name: request.name,
            collection: collection.name,
            reason: '未填写 URL'
          })
          continue
        }
        const candidate: MockCandidate = {
          method: request.method.toUpperCase(),
          path,
          regex: compilePath(path),
          request,
          collection
        }
        all.push(candidate)
        requests.push({
          id: request.id,
          name: request.name,
          method: candidate.method,
          path
        })
        const list = byCollection.get(collection.id) ?? []
        list.push(candidate)
        byCollection.set(collection.id, list)
        byRequest.set(keyOf(collection.id, request.id), candidate)
      }
    }
    visit(collection.children)
    collections.push({
      id: collection.id,
      name: collection.name,
      requestCount: requests.length,
      requests
    })
  }

  const groups = new Map<string, MockCandidate[]>()
  for (const candidate of all) {
    const key = keyOf(candidate.method, canonicalPath(candidate.path))
    const list = groups.get(key) ?? []
    list.push(candidate)
    groups.set(key, list)
  }
  const duplicates = [...groups.values()]
    .filter((list) => list.length > 1)
    .map((list) => ({
      method: list[0].method,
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
    byCollection,
    byRequest,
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
 * 路由优先级：/<集合ID>/<请求ID>/原路径 > /<集合ID>/原路径 > 原路径。
 * 第一段是集合 ID 时只在该集合内匹配，避免前缀与原路径互相误命中。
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
      const direct = index.byRequest.get(keyOf(first, segments[1]))
      if (direct) {
        const rest = restPath(segments, 2)
        return direct.method === method && direct.regex.test(rest) ? direct : undefined
      }
    }
    const rest = restPath(segments, 1)
    const list = (index.byCollection.get(first) ?? []).filter(
      (item) => item.method === method && item.regex.test(rest)
    )
    return pickCandidate(list, requestRef)
  }

  const list = index.all.filter((item) => item.method === method && item.regex.test(path))
  return pickCandidate(list, requestRef)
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
  const index = buildIndex(sources)
  const candidate = resolveCandidate(index, method, path, search.searchParams.get('__request'))
  const activeEnvironment = environment
    ? resolveEnvironment(sources.environments, environment.id)
    : undefined

  if (!candidate) {
    res.writeHead(404, { ...cors, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        error: 'NOT_FOUND',
        message: '没有匹配的 Mock 路由；同名接口可用 /<集合ID>/ 或 /<集合ID>/<请求ID>/ 前缀指定',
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
  const variables = buildVariables(sources.globals, candidate.collection, activeEnvironment)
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
  const activeEnvironment = resolveEnvironment(sources.environments, input.environment)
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
  environment = activeEnvironment
    ? { id: activeEnvironment.id, name: activeEnvironment.name }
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

export function mockStatus(): MockStatus {
  const index = buildIndex(loadMockSources())
  const base = `http://127.0.0.1:${port}`
  return {
    running: Boolean(server),
    port,
    url: base,
    environment: environment ? { id: environment.id, name: environment.name } : null,
    routeCount: index.routeCount,
    requestCount: index.all.length,
    collections: index.collections.map((item) => ({
      ...item,
      baseUrl: `${base}/${item.id}`,
      requests: item.requests.map((request) => ({
        ...request,
        url: `${base}/${item.id}/${request.id}${request.path}`
      }))
    })),
    skipped: index.skipped,
    duplicates: index.duplicates.map((item) => ({
      method: item.method,
      path: item.path,
      requests: item.requests.map((request) => ({
        id: request.id,
        name: request.name,
        collection: request.collection,
        url: `${base}/${request.collectionId}/${request.id}${item.path}`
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
