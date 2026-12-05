import { readFileSync } from 'node:fs'
import {
  apiState,
  collectionDocs,
  findRequest,
  importCurl,
  importOpenapiAndSave,
  loadCollections,
  maskRequest,
  maskedState,
  removeEnvironment,
  removeNode,
  run,
  saveCollection,
  saveEnvironment,
  saveFolder,
  saveRequest,
  send
} from '../services/api-client'
import type {
  ApiCollection,
  ApiEnvironment,
  ApiFolder,
  ApiKeyValue,
  ApiRequest,
  ApiSendInput
} from '../../shared/types'
import { invalidArgument, notFound, type CommandDefinition } from './types'

interface NodeRef {
  ref: string
  collection?: string
}

function findNodeName(id: string): string {
  for (const collection of loadCollections()) {
    if (collection.id === id) return collection.name
    const walk = (nodes: typeof collection.children): string | null => {
      for (const node of nodes) {
        if (node.type === 'folder') {
          if (node.folder.id === id) return node.folder.name
          const child = walk(node.folder.children)
          if (child) return child
        } else if (node.request.id === id) {
          return node.request.name
        }
      }
      return null
    }
    const name = walk(collection.children)
    if (name) return name
  }
  return id
}

const VARIABLES_SCHEMA = {
  type: 'object' as const,
  description: '临时变量，键值对；优先级高于环境与集合变量'
}

export const apiCommands: CommandDefinition<any, any>[] = [
  {
    name: 'api.list',
    summary: '列出接口集合、环境、全局变量、最近历史与 Cookie；敏感值脱敏为 ***',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => maskedState()
  },
  {
    name: 'api.get',
    summary: '按 id / 名称读取单个接口请求（含所在集合与目录）；敏感值脱敏',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '请求 id 或名称' },
        collection: { type: 'string', description: '限定集合 id 或名称，重名时使用' }
      },
      required: ['ref']
    },
    handler: (input: NodeRef) => {
      const collectionId = input.collection
        ? loadCollections().find(
            (item) => item.id === input.collection || item.name === input.collection
          )?.id
        : undefined
      const found = findRequest(input.ref, collectionId)
      return {
        collection: found.collection
          ? { id: found.collection.id, name: found.collection.name }
          : null,
        folders: found.folders.map((folder) => ({ id: folder.id, name: folder.name })),
        request: maskRequest(found.request)
      }
    }
  },
  {
    name: 'api.docs',
    summary: '把集合渲染成 Markdown 接口文档；secret 变量与敏感请求头脱敏',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: '集合 id 或名称' }
      },
      required: ['collection']
    },
    handler: (input: { collection: string }) => collectionDocs(input.collection)
  },
  {
    name: 'api.send',
    summary:
      '发送一次 HTTP 请求；可传已保存请求的 ref，或直接传内联 request。支持环境与临时变量，返回状态、响应头、Body、断言、提取与脚本日志',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '已保存请求的 id 或名称；与 request 二选一' },
        request: {
          type: 'object',
          description:
            '内联请求对象，字段同 ApiRequest：method / url / params / headers / body / auth / assertions / extract / preScript / postScript / followRedirects / verifyTls / timeoutMs'
        },
        collectionId: { type: 'string', description: '请求所在集合 id；ref 重名时或内联请求需要集合变量时使用' },
        environment: { type: 'string', description: '环境 id 或名称' },
        variables: VARIABLES_SCHEMA,
        saveHistory: { type: 'boolean', description: '是否写入历史，默认 true' }
      }
    },
    handler: (input: {
      ref?: string
      request?: ApiRequest
      collectionId?: string
      environment?: string
      variables?: Record<string, string>
      saveHistory?: boolean
    }) => {
      if (!input.ref && !input.request) throw invalidArgument('请提供 ref 或 request')
      const payload: ApiSendInput = {
        ref: input.ref,
        request: input.request,
        collectionId: input.collectionId,
        environmentId: input.environment,
        variables: input.variables,
        saveHistory: input.saveHistory
      }
      return send(payload)
    }
  },
  {
    name: 'api.run',
    summary: '按集合顺序批量运行请求；断言失败默认停止，可使用上一个请求提取的变量',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'string', description: '集合 id 或名称' },
        environment: { type: 'string', description: '环境 id 或名称' },
        variables: VARIABLES_SCHEMA,
        stopOnFailure: { type: 'boolean', description: '断言失败 / 请求失败时停止，默认 true' }
      },
      required: ['collection']
    },
    handler: (input: {
      collection: string
      environment?: string
      variables?: Record<string, string>
      stopOnFailure?: boolean
    }) =>
      run({
        collectionId: input.collection,
        environmentId: input.environment,
        variables: input.variables,
        stopOnFailure: input.stopOnFailure
      })
  },
  {
    name: 'api.saveCollection',
    summary: '新增或更新接口集合；同名集合不会自动覆盖，请按 id 更新',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        collection: { type: 'object', description: '完整集合对象；省略 id 时新建' }
      },
      required: ['collection']
    },
    handler: (input: { collection: ApiCollection }) => saveCollection(input.collection)
  },
  {
    name: 'api.saveFolder',
    summary: '在集合内新增或更新目录；parentId 用于指定父目录',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        collectionId: { type: 'string', description: '集合 id' },
        folder: { type: 'object', description: '目录对象；省略 id 时新建' },
        parentId: { type: 'string', description: '父目录 id；省略时放在集合根' }
      },
      required: ['collectionId', 'folder']
    },
    handler: (input: { collectionId: string; folder: ApiFolder; parentId?: string }) =>
      saveFolder(input.collectionId, input.folder, input.parentId)
  },
  {
    name: 'api.saveRequest',
    summary: '在集合内新增或更新请求；folderId 用于指定所属目录',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        collectionId: { type: 'string', description: '集合 id' },
        request: {
          type: 'object',
          description:
            '请求对象；method / url / params / headers / body / auth / assertions / extract / preScript / postScript 等字段同 ApiRequest'
        },
        folderId: { type: 'string', description: '所属目录 id；省略时放在集合根' }
      },
      required: ['collectionId', 'request']
    },
    handler: (input: { collectionId: string; request: ApiRequest; folderId?: string }) =>
      saveRequest(input.collectionId, input.request, input.folderId)
  },
  {
    name: 'api.saveEnvironment',
    summary: '新增或更新环境；也可只传 globals 更新全局变量',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        environment: { type: 'object', description: '环境对象；省略 id 时新建' },
        globals: { type: 'array', items: { type: 'object' }, description: '全局变量列表（ApiKeyValue）' }
      }
    },
    handler: (input: { environment?: ApiEnvironment; globals?: ApiKeyValue[] }) =>
      saveEnvironment(input.environment ?? null, input.globals)
  },
  {
    name: 'api.removeNode',
    summary: '删除集合、目录或请求；需要 confirm 与节点名称一致',
    scopes: ['api:write'],
    risk: 'destructive',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '集合 / 目录 / 请求 id' }
      },
      required: ['id']
    },
    confirmTarget: (input: { id: string }) => findNodeName(input.id),
    handler: (input: { id: string }) => {
      if (!input.id.trim()) throw invalidArgument('缺少节点 id')
      return removeNode(input.id)
    }
  },
  {
    name: 'api.removeEnvironment',
    summary: '删除环境；需要 confirm 与环境名称一致',
    scopes: ['api:write'],
    risk: 'destructive',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '环境 id' }
      },
      required: ['id']
    },
    confirmTarget: (input: { id: string }) => {
      const env = apiState().environments.find((item) => item.id === input.id)
      if (!env) throw notFound(`环境不存在：${input.id}`)
      return env.name
    },
    handler: (input: { id: string }) => removeEnvironment(input.id)
  },
  {
    name: 'api.importCurl',
    summary: '解析 cURL 命令，返回请求草稿（不自动保存）',
    scopes: ['api:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '完整的 curl 命令' }
      },
      required: ['text']
    },
    handler: (input: { text: string }) => importCurl(input.text)
  },
  {
    name: 'api.importOpenapi',
    summary: '导入 OpenAPI 3 / Swagger 2 JSON，生成带说明与示例的新集合',
    scopes: ['api:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'OpenAPI JSON 文本；与 path 二选一' },
        path: { type: 'string', description: 'OpenAPI JSON 文件路径；与 text 二选一' },
        name: { type: 'string', description: '集合名称，默认取文档 title' }
      }
    },
    handler: (input: { text?: string; path?: string; name?: string }) => {
      const text = input.text ?? (input.path ? readFileSync(input.path, 'utf8') : '')
      if (!text.trim()) throw invalidArgument('请提供 OpenAPI JSON 文本或文件路径')
      return importOpenapiAndSave(text, input.name)
    }
  }
]
