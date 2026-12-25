import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { aiAgentConfigFile } from '../paths'
import { dispatch, listCommandInfo } from '../commands'
import { redactCommandArgs } from '../commands/registry'
import type { CommandInfo, ControlResult } from '../../shared/control'
import type {
  AgentChatItem,
  AgentEvent,
  AgentSendResult,
  AgentState,
  AgentToolView,
  AiAgentConfigPatch,
  AiAgentConfigState
} from '../../shared/types'
import { BUILTIN_AGENT_ID, isTrustedSession, scopesForPreset } from './control-auth'
import { cancelConfirmationsFor, requestConfirmation } from './control-confirm'

const AGENT_LABEL = '内置 AI 助手'
/** 最多连续调用工具 10 轮，避免模型死循环 */
const MAX_STEPS = 10
const MAX_TOOL_RESULT_CHARS = 16000
const MAX_WIRE_MESSAGES = 60
const MAX_DISPLAY_ITEMS = 40
const REQUEST_TIMEOUT_MS = 120_000

const SYSTEM_PROMPT = `你是 DevDock（Windows 本地 PHP / MySQL / Nginx / Redis / MongoDB / PostgreSQL 开发环境管理工具）的内置 AI 助手。
规则：
1. 需要了解环境或执行操作时调用提供的工具；工具就是 DevDock 的命令，参数必须符合对应的 JSON Schema。
2. 不确定版本号、端口、运行状态、站点或任务时，先用查询类工具确认，不要编造。
3. 删除版本 / 站点 / 任务 / 数据库等危险操作会弹出 DevDock 窗口由用户确认；用户拒绝或超时时如实告知并停止，不要重试绕过。
4. 写操作前用一句话说明将要做什么；完成后用简洁中文总结结果，不要整段复述 JSON 工具输出。
5. 安装、导入导出等长任务会返回 jobId，需要继续调用 job_get 轮询到结束（或失败 / 取消）再汇报。
6. 回答使用简洁的 Markdown（小标题、列表、表格或行内代码），便于在聊天抽屉里阅读；不要在代码块里贴大段 JSON。
7. 判断服务是否启动成功只看启动命令的返回结果或 service.status，不要用 port.inspect 检查端口是否被占用；服务启动成功后端口由该服务自己监听属于正常现象。port.inspect / port.kill 只用于启动失败且报错明确提示端口被占用时；port.inspect 返回 protected=true 时禁止调用 port.kill，应改用 service.stop / service.restart 或告知用户，不要反复重试结束进程。
8. 始终使用中文回答。`

interface StoredAgentConfig {
  baseUrl: string
  apiKey: string
  model: string
}

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: WireToolCall[]
  tool_call_id?: string
}

interface ParsedToolCall {
  id: string
  name: string
  arguments: string
}

interface CompletionResult {
  content: string
  toolCalls: ParsedToolCall[]
}

interface ActiveRun {
  id: string
  itemId: string
  controller: AbortController
}

interface ChatCompletionMessage {
  content?: unknown
  tool_calls?: unknown
}

interface ChatCompletionChoice {
  delta?: ChatCompletionMessage
  message?: ChatCompletionMessage
}

interface ChatCompletionChunk {
  error?: { message?: unknown }
  choices?: ChatCompletionChoice[]
}

interface StreamToolCallPart {
  index?: unknown
  id?: unknown
  function?: { name?: unknown; arguments?: unknown }
}

let wire: WireMessage[] = []
let display: AgentChatItem[] = []
let activeRun: ActiveRun | null = null
let notifier: ((event: AgentEvent) => void) | null = null

/** 由 IPC 注册：把流式事件推给界面 */
export function setAgentNotifier(fn: ((event: AgentEvent) => void) | null): void {
  notifier = fn
}

function emit(event: AgentEvent): void {
  try {
    notifier?.(event)
  } catch {
    // 推送失败不影响对话循环
  }
}

// ---------- 配置 ----------

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/\/+$/, '')
}

function normalizeConfig(raw: unknown): StoredAgentConfig {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const baseUrl = normalizeBaseUrl(value.baseUrl)
  const apiKey = typeof value.apiKey === 'string' ? value.apiKey.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim().slice(0, 100) : ''
  return {
    baseUrl: /^https?:\/\//i.test(baseUrl) ? baseUrl : '',
    apiKey,
    model
  }
}

function readConfig(): StoredAgentConfig {
  if (!existsSync(aiAgentConfigFile)) return { baseUrl: '', apiKey: '', model: '' }
  try {
    return normalizeConfig(JSON.parse(readFileSync(aiAgentConfigFile, 'utf8')))
  } catch {
    return { baseUrl: '', apiKey: '', model: '' }
  }
}

function persistConfig(config: StoredAgentConfig): void {
  mkdirSync(dirname(aiAgentConfigFile), { recursive: true })
  const temp = `${aiAgentConfigFile}.tmp`
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, aiAgentConfigFile)
}

function configStateOf(config: StoredAgentConfig): AiAgentConfigState {
  return { baseUrl: config.baseUrl, model: config.model, hasApiKey: Boolean(config.apiKey) }
}

/** 界面读取：只返回 hasApiKey，不回显 apiKey 明文 */
export function agentConfigState(): AiAgentConfigState {
  return configStateOf(readConfig())
}

export function saveAgentConfig(patch: AiAgentConfigPatch): AiAgentConfigState {
  const current = readConfig()
  const next: StoredAgentConfig = { ...current }
  if (patch.baseUrl !== undefined) {
    const baseUrl = normalizeBaseUrl(patch.baseUrl)
    if (baseUrl && !/^https?:\/\//i.test(baseUrl)) {
      throw new Error('Base URL 需以 http:// 或 https:// 开头')
    }
    next.baseUrl = baseUrl
  }
  if (patch.model !== undefined) next.model = patch.model.trim().slice(0, 100)
  if (patch.clearApiKey) next.apiKey = ''
  else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim()
  persistConfig(next)
  return configStateOf(next)
}

// ---------- 会话状态 ----------

export function agentState(): AgentState {
  return {
    items: display.map((item) => ({ ...item, tools: item.tools.map((tool) => ({ ...tool })) })),
    busy: Boolean(activeRun)
  }
}

export function clearAgent(): AgentState {
  if (activeRun) {
    activeRun.controller.abort()
    cancelConfirmationsFor(BUILTIN_AGENT_ID)
  }
  wire = []
  display = []
  return agentState()
}

export function cancelAgent(): boolean {
  if (!activeRun) return false
  activeRun.controller.abort()
  cancelConfirmationsFor(BUILTIN_AGENT_ID)
  return true
}

function trimWire(): void {
  if (wire.length <= MAX_WIRE_MESSAGES) return
  // 从最早的用户消息开始保留，避免把 assistant.tool_calls 与 tool 结果切开
  let cut = wire.length - MAX_WIRE_MESSAGES
  while (cut < wire.length && wire[cut].role !== 'user') cut++
  if (cut < wire.length) wire = wire.slice(cut)
}

function trimDisplay(): void {
  if (display.length > MAX_DISPLAY_ITEMS) display = display.slice(-MAX_DISPLAY_ITEMS)
}

// ---------- 工具集 ----------

function toToolName(command: string): string {
  return command.replace(/\./g, '_')
}

function agentScopes(): string[] {
  return scopesForPreset('standard')
}

/** 工具集 = 命令注册表按 standard 档 scope 过滤（不含 db:write，也没有 shell / exec） */
function agentCommands(): CommandInfo[] {
  const scopes = agentScopes()
  return listCommandInfo().filter((command) => command.scopes.every((scope) => scopes.includes(scope)))
}

function buildTools(): Array<Record<string, unknown>> {
  return agentCommands().map((command) => ({
    type: 'function',
    function: {
      name: toToolName(command.name),
      description: command.summary,
      parameters: command.inputSchema
    }
  }))
}

function executeTool(
  command: string,
  args: Record<string, unknown>
): Promise<ControlResult> {
  return dispatch(command, args, {
    source: 'agent',
    token: AGENT_LABEL,
    scopes: agentScopes(),
    allowDestructive: isTrustedSession(BUILTIN_AGENT_ID),
    requestConfirmation: (request) =>
      requestConfirmation({
        ...request,
        tokenId: BUILTIN_AGENT_ID,
        tokenLabel: AGENT_LABEL
      })
  })
}

// ---------- 模型调用 ----------

function collectToolCalls(raw: unknown): ParsedToolCall[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item, index) => {
      const value = item as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
      return {
        id: typeof value.id === 'string' && value.id ? value.id : `call_${index}`,
        name: typeof value.function?.name === 'string' ? value.function.name : '',
        arguments:
          typeof value.function?.arguments === 'string' ? value.function.arguments : ''
      }
    })
    .filter((call) => call.name)
}

function parseChunk(payload: string): ChatCompletionChunk | null {
  try {
    const parsed = JSON.parse(payload) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as ChatCompletionChunk) : null
  } catch {
    return null
  }
}

function chunkError(chunk: ChatCompletionChunk): Error | null {
  if (!chunk.error) return null
  const message =
    typeof chunk.error.message === 'string' ? chunk.error.message : JSON.stringify(chunk.error)
  return new Error(`模型返回错误：${message}`)
}

async function requestCompletion(
  config: StoredAgentConfig,
  messages: WireMessage[],
  tools: Array<Record<string, unknown>>,
  outerSignal: AbortSignal,
  onDelta: (text: string) => void
): Promise<CompletionResult> {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, REQUEST_TIMEOUT_MS)
  const onAbort = (): void => controller.abort()
  if (outerSignal.aborted) controller.abort()
  else outerSignal.addEventListener('abort', onAbort, { once: true })

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`
    let response: Response
    try {
      response = await fetch(`${config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: config.model,
          messages,
          tools,
          tool_choice: 'auto',
          stream: true
        })
      })
    } catch (error) {
      if (timedOut) throw new Error('模型响应超时（120 秒）')
      if (outerSignal.aborted) throw new Error('已停止')
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`无法连接模型端点：${message}`)
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '')
      const snippet = body.replace(/\s+/g, ' ').trim().slice(0, 300)
      throw new Error(`模型请求失败（HTTP ${response.status}）${snippet ? `：${snippet}` : ''}`)
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.body || contentType.includes('application/json')) {
      const chunk = parseChunk(await response.text())
      const failure = chunk ? chunkError(chunk) : null
      if (failure) throw failure
      const message = chunk?.choices?.[0]?.message
      const content = typeof message?.content === 'string' ? message.content : ''
      if (content) onDelta(content)
      return { content, toolCalls: collectToolCalls(message?.tool_calls) }
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let content = ''
    const calls = new Map<number, ParsedToolCall>()
    const handleLine = (rawLine: string): void => {
      const line = rawLine.trim()
      if (!line.startsWith('data:')) return
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') return
      const chunk = parseChunk(payload)
      if (!chunk) return
      const failure = chunkError(chunk)
      if (failure) throw failure
      const delta = chunk.choices?.[0]?.delta
      if (!delta) return
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content
        onDelta(delta.content)
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const rawPart of delta.tool_calls as StreamToolCallPart[]) {
          const index = typeof rawPart.index === 'number' ? rawPart.index : calls.size
          const current = calls.get(index) ?? { id: '', name: '', arguments: '' }
          if (typeof rawPart.id === 'string' && rawPart.id) current.id = rawPart.id
          if (typeof rawPart.function?.name === 'string') current.name += rawPart.function.name
          if (typeof rawPart.function?.arguments === 'string') {
            current.arguments += rawPart.function.arguments
          }
          calls.set(index, current)
        }
      }
    }
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        handleLine(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
      }
    }
    if (buffer.trim()) handleLine(buffer)
    const toolCalls = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call]) => ({ ...call, id: call.id || `call_${index}` }))
      .filter((call) => call.name)
    return { content, toolCalls }
  } catch (error) {
    if (timedOut) throw new Error('模型响应超时（120 秒）')
    if (outerSignal.aborted) throw new Error('已停止')
    throw error
  } finally {
    clearTimeout(timer)
    outerSignal.removeEventListener('abort', onAbort)
  }
}

// ---------- 对话循环 ----------

function finishItem(runId: string, item: AgentChatItem): void {
  item.pending = false
  emit({ type: 'done', runId, item })
}

async function runAgent(run: ActiveRun, item: AgentChatItem): Promise<void> {
  const { id: runId, controller } = run
  const toolMap = new Map(agentCommands().map((command) => [toToolName(command.name), command]))
  const tools = buildTools()
  let steps = 0

  try {
    while (true) {
      if (controller.signal.aborted) throw new Error('已停止')
      if (steps >= MAX_STEPS) throw new Error(`工具调用超过 ${MAX_STEPS} 轮，已停止`)
      steps++

      const config = readConfig()
      const messages: WireMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }, ...wire]
      const completion = await requestCompletion(config, messages, tools, controller.signal, (delta) => {
        item.text += delta
        emit({ type: 'delta', runId, itemId: item.id, text: delta })
      })

      if (!completion.toolCalls.length) {
        if (completion.content && !item.text) {
          item.text = completion.content
          emit({ type: 'delta', runId, itemId: item.id, text: completion.content })
        }
        wire.push({ role: 'assistant', content: completion.content })
        trimWire()
        finishItem(runId, item)
        return
      }

      wire.push({
        role: 'assistant',
        content: completion.content || null,
        tool_calls: completion.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments }
        }))
      })

      for (const call of completion.toolCalls) {
        if (controller.signal.aborted) throw new Error('已停止')
        const command = toolMap.get(call.name)
        let args: Record<string, unknown> = {}
        let parseError = ''
        try {
          const parsed: unknown = call.arguments.trim() ? JSON.parse(call.arguments) : {}
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>
          } else {
            parseError = '工具参数必须是 JSON 对象'
          }
        } catch {
          parseError = '工具参数不是合法 JSON'
        }

        const tool: AgentToolView = {
          id: call.id,
          command: command?.name ?? call.name,
          args: redactCommandArgs(parseError ? {} : args),
          status: 'running',
          message: '执行中…'
        }
        item.tools.push(tool)
        emit({ type: 'tool-start', runId, itemId: item.id, tool: { ...tool } })

        const startedAt = Date.now()
        let payload: ControlResult
        if (parseError) {
          payload = { ok: false, error: { code: 'INVALID_ARGUMENT', message: parseError } }
        } else if (!command) {
          payload = { ok: false, error: { code: 'NOT_FOUND', message: `未知工具：${call.name}` } }
        } else {
          payload = await executeTool(command.name, args)
        }
        tool.durationMs = Date.now() - startedAt
        if (payload.ok) {
          tool.status = 'ok'
          tool.message = '完成'
        } else {
          tool.status = 'error'
          tool.message = payload.error.message
        }
        emit({ type: 'tool-end', runId, itemId: item.id, tool: { ...tool } })

        const resultText = JSON.stringify(payload)
        wire.push({
          role: 'tool',
          tool_call_id: call.id,
          content:
            resultText.length > MAX_TOOL_RESULT_CHARS
              ? `${resultText.slice(0, MAX_TOOL_RESULT_CHARS)}…[结果过长已截断]`
              : resultText
        })
      }
      trimWire()
    }
  } catch (error) {
    const aborted = controller.signal.aborted
    item.pending = false
    item.error = aborted ? '已停止' : error instanceof Error ? error.message : String(error)
    emit({ type: 'error', runId, item })
  } finally {
    if (activeRun?.id === runId) activeRun = null
  }
}

export function sendAgentMessage(text: string): AgentSendResult {
  const content = text.trim()
  if (!content) throw new Error('请输入内容')
  if (activeRun) throw new Error('AI 助手正在处理上一条消息，请稍候或先停止')
  const config = readConfig()
  if (!config.baseUrl || !config.model) {
    throw new Error('请先在 AI 助手设置里配置模型端点（Base URL 与模型）')
  }

  const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 10)}`
  const item: AgentChatItem = {
    id: `msg_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
    role: 'assistant',
    text: '',
    tools: [],
    pending: true
  }
  display.push(
    {
      id: `msg_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      role: 'user',
      text: content,
      tools: []
    },
    item
  )
  trimDisplay()
  wire.push({ role: 'user', content })
  trimWire()

  const run: ActiveRun = { id: runId, itemId: item.id, controller: new AbortController() }
  activeRun = run
  void runAgent(run, item)
  return { runId, items: agentState().items }
}
