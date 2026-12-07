import { app } from 'electron'
import { dispatch, listCommandInfo } from '../commands'
import { isTrustedSession, type AuthIdentity } from './control-auth'
import { requestConfirmation as askConfirmation } from './control-confirm'

const PROTOCOL_VERSION = '2024-11-05'
const LOG_KINDS = ['nginx', 'php', 'mysql', 'redis', 'mongodb', 'postgresql'] as const

interface RpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

function toolName(command: string): string {
  return command.replace(/\./g, '_')
}

function hasScopes(scopes: string[], required: string[]): boolean {
  return required.every((scope) => scopes.includes(scope))
}

function optionsOf(identity: AuthIdentity) {
  return {
    source: 'mcp' as const,
    token: identity.label,
    scopes: identity.scopes,
    allowDestructive: identity.trusted || isTrustedSession(identity.id),
    requestConfirmation: (request: {
      command: string
      target: string
      risk: string
      args: unknown
    }) =>
      askConfirmation({
        ...request,
        tokenId: identity.id,
        tokenLabel: identity.label
      })
  }
}

function errorResult(id: unknown, code: number, message: string): { status: number; body: unknown } {
  return {
    status: 200,
    body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
  }
}

function textResult(id: unknown, result: unknown): { status: number; body: unknown } {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, result } }
}

/**
 * MCP Streamable HTTP 的 JSON-RPC 处理：initialize / tools / resources。
 * 不提供通用 exec，tool 完全由命令注册表生成并按 token scope 过滤。
 */
export async function handleMcp(
  body: unknown,
  identity: AuthIdentity
): Promise<{ status: number; body: unknown | null }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return errorResult(null, -32600, 'Invalid Request')
  }
  const request = body as RpcRequest
  if (typeof request.method !== 'string') {
    return errorResult(request.id, -32600, 'Invalid Request')
  }
  const method = request.method
  const id = request.id

  // 通知不需要响应
  if (id === undefined) return { status: 202, body: null }

  const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<
    string,
    unknown
  >
  const opts = optionsOf(identity)

  switch (method) {
    case 'initialize':
      return textResult(id, {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false }
        },
        serverInfo: { name: 'devdock', title: 'DevDock', version: app.getVersion() }
      })

    case 'ping':
      return textResult(id, {})

    case 'tools/list': {
      const tools = listCommandInfo()
        .filter((command) => hasScopes(identity.scopes, command.scopes))
        .map((command) => ({
          name: toolName(command.name),
          description: command.summary,
          inputSchema: command.inputSchema,
          annotations: {
            title: command.name,
            readOnlyHint: command.risk === 'read',
            destructiveHint: command.risk === 'destructive',
            idempotentHint: command.risk === 'read'
          }
        }))
      return textResult(id, { tools })
    }

    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : ''
      const command = listCommandInfo().find((item) => toolName(item.name) === name)
      if (!command) {
        return textResult(id, {
          content: [{ type: 'text', text: `未知工具：${name}` }],
          isError: true
        })
      }
      const args = (params.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {}) as Record<string, unknown>
      const result = await dispatch(command.name, args, opts)
      return textResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: !result.ok
      })
    }

    case 'resources/list': {
      const resources: Array<Record<string, unknown>> = []
      if (hasScopes(identity.scopes, ['system:read'])) {
        resources.push({
          uri: 'devdock://status',
          name: 'DevDock 状态',
          description: '四服务状态、端口、默认版本与安装列表',
          mimeType: 'application/json'
        })
      }
      if (hasScopes(identity.scopes, ['task:read'])) {
        resources.push({
          uri: 'devdock://tasks',
          name: '站点任务',
          description: '站点定时任务 / 队列进程的配置与运行状态',
          mimeType: 'application/json'
        })
      }
      if (hasScopes(identity.scopes, ['api:read'])) {
        resources.push({
          uri: 'devdock://apis',
          name: '接口集合',
          description: '接口调试集合、环境、全局变量与最近历史（secret 变量脱敏）',
          mimeType: 'application/json'
        })
      }
      if (hasScopes(identity.scopes, ['log:read'])) {
        for (const kind of LOG_KINDS) {
          resources.push({
            uri: `devdock://logs/${kind}`,
            name: `${kind} 日志`,
            description: `${kind} 最近 300 行日志`,
            mimeType: 'text/plain'
          })
        }
      }
      return textResult(id, { resources })
    }

    case 'resources/read': {
      const uri = typeof params.uri === 'string' ? params.uri : ''
      if (uri === 'devdock://status') {
        if (!hasScopes(identity.scopes, ['system:read'])) {
          return errorResult(id, -32001, '当前 token 没有 system:read 权限')
        }
        const result = await dispatch('system.status', {}, opts)
        return textResult(id, {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(result.ok ? result.data : result, null, 2)
            }
          ]
        })
      }
      if (uri === 'devdock://tasks') {
        if (!hasScopes(identity.scopes, ['task:read'])) {
          return errorResult(id, -32001, '当前 token 没有 task:read 权限')
        }
        const result = await dispatch('task.list', {}, opts)
        return textResult(id, {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(result.ok ? result.data : result, null, 2)
            }
          ]
        })
      }
      if (uri === 'devdock://apis') {
        if (!hasScopes(identity.scopes, ['api:read'])) {
          return errorResult(id, -32001, '当前 token 没有 api:read 权限')
        }
        const result = await dispatch('api.list', {}, opts)
        return textResult(id, {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(result.ok ? result.data : result, null, 2)
            }
          ]
        })
      }
      const match = uri.match(/^devdock:\/\/logs\/([a-z]+)$/)
      if (match && (LOG_KINDS as readonly string[]).includes(match[1])) {
        if (!hasScopes(identity.scopes, ['log:read'])) {
          return errorResult(id, -32001, '当前 token 没有 log:read 权限')
        }
        const result = await dispatch('log.read', { kind: match[1], lines: 300 }, opts)
        return textResult(id, {
          contents: [
            {
              uri,
              mimeType: 'text/plain',
              text: result.ok ? (result.data as { text: string }).text : JSON.stringify(result.error)
            }
          ]
        })
      }
      return errorResult(id, -32002, `未知资源：${uri}`)
    }

    default:
      return errorResult(id, -32601, `未知方法：${method}`)
  }
}
