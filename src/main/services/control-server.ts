import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { app } from 'electron'
import { controlFile, homeDir } from '../paths'
import { getSettings, setNotice } from '../store'
import { registerAllCommands, dispatch } from '../commands'
import { allScopes, isTrustedSession, resolveToken, type AuthIdentity } from './control-auth'
import { cancelPendingConfirmations, requestConfirmation as askConfirmation } from './control-confirm'
import { handleMcp } from './mcp-server'
import { getJob, onJobProgress } from './jobs'
import type { CommandErrorCode, ControlFile } from '../../shared/control'

const MAX_BODY_BYTES = 2 * 1024 * 1024

let server: Server | null = null
let info: ControlFile | null = null

function isLocal(address: string | undefined): boolean {
  if (!address) return false
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function bearerToken(req: IncomingMessage): string {
  const header = req.headers.authorization
  if (!header) return ''
  const match = header.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

function sameToken(expected: string, actual: string): boolean {
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** control.json 里的本地 token 视为完全信任（等价于操作界面），GUI 发放的 token 按档位 */
function authenticate(req: IncomingMessage): AuthIdentity | null {
  if (!info) return null
  const token = bearerToken(req)
  if (!token) return null
  if (sameToken(info.token, token)) {
    return { id: 'local-cli', label: 'local-cli', preset: 'trusted', scopes: allScopes(), trusted: true }
  }
  return resolveToken(token)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text)
  })
  res.end(text)
}

function sendError(res: ServerResponse, status: number, code: CommandErrorCode, message: string): void {
  sendJson(res, status, { ok: false, error: { code, message } })
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

interface RpcBody {
  id?: unknown
  method?: unknown
  params?: unknown
  options?: {
    dryRun?: unknown
    confirm?: unknown
    wait?: unknown
    timeoutSec?: unknown
  }
}

async function handleRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const identity = authenticate(req)
  if (!identity) {
    sendError(res, 401, 'FORBIDDEN', '缺少或错误的访问 token')
    return
  }
  let body: RpcBody
  try {
    body = JSON.parse(await readBody(req)) as RpcBody
  } catch (error) {
    sendError(res, 400, 'INVALID_ARGUMENT', error instanceof Error ? error.message : '请求体不是合法 JSON')
    return
  }
  if (!body || typeof body !== 'object' || typeof body.method !== 'string') {
    sendError(res, 400, 'INVALID_ARGUMENT', '缺少 method')
    return
  }
  // 只有 control.json 的本地 CLI token 能走 CLI 语义（--confirm 防手滑）；
  // GUI 发放的 AI token 即使直接调 /rpc 也按 MCP 处理，危险操作必须回到界面确认。
  const local = identity.label === 'local-cli'
  const source = local && req.headers['x-devdock-source'] !== 'mcp' ? 'cli' : 'mcp'
  const options = body.options ?? {}
  const result = await dispatch(body.method, body.params ?? {}, {
    source,
    token: identity.label,
    scopes: identity.scopes,
    allowDestructive: identity.trusted || isTrustedSession(identity.id),
    requestConfirmation: (request) =>
      askConfirmation({
        ...request,
        tokenId: identity.id,
        tokenLabel: identity.label
      }),
    dryRun: options.dryRun === true,
    confirm: typeof options.confirm === 'string' ? options.confirm : undefined,
    wait: options.wait !== false,
    timeoutSec: typeof options.timeoutSec === 'number' ? options.timeoutSec : undefined
  })
  sendJson(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result })
}

async function handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const identity = authenticate(req)
  if (!identity) {
    sendError(res, 401, 'FORBIDDEN', '缺少或错误的访问 token')
    return
  }
  let body: unknown
  try {
    body = JSON.parse(await readBody(req))
  } catch (error) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: error instanceof Error ? error.message : 'Parse error' }
    })
    return
  }
  const result = await handleMcp(body, identity)
  if (result.body === null) {
    res.writeHead(result.status, { 'cache-control': 'no-store' })
    res.end()
    return
  }
  sendJson(res, result.status, result.body)
}

/** SSE：任务进度流；CLI 用它替代 1 秒轮询 */
function handleEvents(req: IncomingMessage, res: ServerResponse): void {
  if (!authenticate(req)) {
    sendError(res, 401, 'FORBIDDEN', '缺少或错误的访问 token')
    return
  }
  const parsed = new URL(req.url ?? '/events', 'http://127.0.0.1')
  const jobId = parsed.searchParams.get('jobId') ?? ''
  if (jobId && !getJob(jobId)) {
    sendError(res, 404, 'NOT_FOUND', `任务不存在：${jobId}`)
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive'
  })
  res.write(': connected\n\n')

  const send = (job: unknown): void => {
    try {
      res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`)
    } catch {
      // 客户端断开时忽略
    }
  }
  const current = jobId ? getJob(jobId) : null
  if (current) send(current)

  const unsubscribe = onJobProgress((job) => {
    if (!jobId || job.id === jobId) send(job)
  })
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n')
    } catch {
      // 忽略断开后的写入
    }
  }, 15_000)
  const cleanup = (): void => {
    clearInterval(keepAlive)
    unsubscribe()
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
}

async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isLocal(req.socket.remoteAddress)) {
    sendError(res, 403, 'FORBIDDEN', '只允许本机访问')
    return
  }
  const url = (req.url ?? '/').split('?')[0]
  if (req.method === 'GET' && url === '/health') {
    sendJson(res, 200, {
      ok: true,
      data: {
        pid: process.pid,
        version: app.getVersion(),
        startedAt: info?.startedAt ?? 0,
        homeDir
      }
    })
    return
  }
  if (req.method === 'GET' && url === '/events') {
    handleEvents(req, res)
    return
  }
  if (req.method === 'POST' && url === '/rpc') {
    await handleRpc(req, res)
    return
  }
  if (req.method === 'POST' && url === '/mcp') {
    await handleMcpHttp(req, res)
    return
  }
  sendError(res, 404, 'NOT_FOUND', `未知路径：${req.method} ${url}`)
}

function writeControlFile(value: ControlFile): void {
  writeFileSync(controlFile, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

function listenOn(httpServer: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    httpServer.once('error', onError)
    httpServer.listen(port, '127.0.0.1', () => {
      httpServer.off('error', onError)
      resolve()
    })
  })
}

/** 启动本地控制服务：只绑 127.0.0.1，优先使用设置里的固定端口，启动后写 config/control.json */
export async function startControlServer(): Promise<ControlFile> {
  if (server && info) return info
  registerAllCommands()
  const startedAt = Date.now()
  const token = randomBytes(32).toString('hex')
  const preferredPort = getSettings().preferences.controlPort
  const httpServer = createServer((req, res) => {
    void handler(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendError(res, 500, 'INTERNAL', error instanceof Error ? error.message : String(error))
      } else {
        res.end()
      }
    })
  })
  let fallback = false
  try {
    await listenOn(httpServer, preferredPort)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    await listenOn(httpServer, 0)
    fallback = true
  }
  const address = httpServer.address()
  const port = typeof address === 'object' && address ? address.port : 0
  if (!port) {
    httpServer.close()
    throw new Error('控制服务未能分配端口')
  }
  info = {
    port,
    token,
    pid: process.pid,
    version: app.getVersion(),
    startedAt,
    url: `http://127.0.0.1:${port}`
  }
  writeControlFile(info)
  server = httpServer
  if (fallback) {
    setNotice(`控制服务端口 ${preferredPort} 已被占用，本次改用 ${port}；可在设置中修改控制服务端口`)
  }
  return info
}

/** 端口设置变更后重启控制服务；端口未变化时不会调用 */
export async function restartControlServer(): Promise<ControlFile> {
  stopControlServer()
  return startControlServer()
}

/** 退出前关闭服务并清理 control.json，避免 CLI 连到已退出的端口 */
export function stopControlServer(): void {
  cancelPendingConfirmations()
  if (server) {
    server.close()
    server = null
  }
  info = null
  try {
    unlinkSync(controlFile)
  } catch {
    // 文件不存在时忽略
  }
}

export function controlServerInfo(): ControlFile | null {
  return info
}
