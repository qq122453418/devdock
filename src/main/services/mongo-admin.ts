import { MongoClient } from 'mongodb'
import { getSettings } from '../store'
import { manager } from './process-manager'
import { isInstalled, resolveActive } from './runtime-manager'
import type {
  MongoCollectionInfo,
  MongoDocuments,
  MongoOverview
} from '../../shared/types'

/** 系统库不在面板里展示 */
const SYSTEM_DBS = new Set(['admin', 'config', 'local'])

/** 管理面板当前操作的版本；为空时跟随默认版本 */
let selectedVersion: string | null = null

function targetVersion(): string {
  if (selectedVersion && isInstalled('mongodb', selectedVersion)) return selectedVersion
  return resolveActive('mongodb')
}

function portOf(version: string): number {
  const { ports, mongoPorts } = getSettings()
  return mongoPorts[version] ?? ports.mongodb
}

function requireRunning(): { version: string; port: number } {
  const version = targetVersion()
  if (!version) throw new Error('MongoDB 还没有安装任何版本')
  if (!manager.isVersionRunning('mongodb', version)) throw new Error(`请先启动 MongoDB ${version}`)
  return { version, port: portOf(version) }
}

/** 面板操作都是短连接：避免长连接在服务重启后失效 */
async function withClient<T>(port: number, fn: (client: MongoClient) => Promise<T>): Promise<T> {
  const client = new MongoClient(`mongodb://127.0.0.1:${port}`, {
    serverSelectionTimeoutMS: 3000,
    connectTimeoutMS: 3000
  })
  try {
    await client.connect()
    return await fn(client)
  } finally {
    await client.close().catch(() => undefined)
  }
}

function checkName(value: string, label: string): string {
  const text = value.trim()
  if (!text || text.includes('\0') || text.includes('..') || text.startsWith('$')) {
    throw new Error(`${label}不合法`)
  }
  return text
}

function clampLimit(value: number | undefined): number {
  const limit = Number(value)
  if (!Number.isFinite(limit)) return 20
  return Math.min(100, Math.max(1, Math.round(limit)))
}

/** 文档转 JSON：ObjectId / Date 等 BSON 类型转成可读字符串 */
function stringifyDoc(doc: unknown): string {
  return JSON.stringify(
    doc,
    (_key, value) => {
      if (value && typeof value === 'object' && typeof value.toHexString === 'function') {
        return value.toHexString()
      }
      if (value && typeof value === 'object' && typeof value._bsontype === 'string') {
        return String(value)
      }
      return value
    },
    2
  )
}

export async function mongoOverview(): Promise<MongoOverview> {
  const version = targetVersion()
  if (!version) {
    return {
      installed: false,
      running: false,
      port: getSettings().ports.mongodb,
      version: '',
      reachable: false
    }
  }
  const port = portOf(version)
  const running = manager.isVersionRunning('mongodb', version)
  let reachable = false
  if (running) {
    try {
      await withClient(port, (client) => client.db('admin').command({ ping: 1 }))
      reachable = true
    } catch {
      reachable = false
    }
  }
  return { installed: true, running, port, version, reachable }
}

/** 切换管理面板操作的版本（主面板版本列表的「管理」入口） */
export async function selectMongo(version: string): Promise<MongoOverview> {
  if (!isInstalled('mongodb', version)) throw new Error(`MongoDB ${version} 尚未安装`)
  selectedVersion = version
  return mongoOverview()
}

export async function listDatabases(): Promise<string[]> {
  const { port } = requireRunning()
  return withClient(port, async (client) => {
    const result = await client.db('admin').admin().listDatabases({ nameOnly: true })
    return result.databases
      .map((item) => item.name)
      .filter((name) => !SYSTEM_DBS.has(name))
      .sort((a, b) => a.localeCompare(b))
  })
}

export async function listCollections(database: string): Promise<MongoCollectionInfo[]> {
  const name = checkName(database, '数据库名')
  const { port } = requireRunning()
  return withClient(port, async (client) => {
    const collections = await client.db(name).listCollections({}, { nameOnly: true }).toArray()
    const items: MongoCollectionInfo[] = []
    for (const collection of collections) {
      const count = await client
        .db(name)
        .collection(collection.name)
        .estimatedDocumentCount()
        .catch(() => 0)
      items.push({ name: collection.name, count })
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  })
}

export async function listDocuments(
  database: string,
  collection: string,
  limit?: number
): Promise<MongoDocuments> {
  return runFind(database, collection, {}, limit)
}

export async function queryDocuments(
  database: string,
  collection: string,
  filter: string,
  limit?: number
): Promise<MongoDocuments> {
  const text = (filter ?? '').trim()
  let parsed: Record<string, unknown> = {}
  if (text) {
    try {
      const value = JSON.parse(text)
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('筛选条件必须是 JSON 对象')
      }
      parsed = value as Record<string, unknown>
    } catch (error) {
      throw new Error(
        error instanceof Error && error.message === '筛选条件必须是 JSON 对象'
          ? error.message
          : `筛选条件不是合法 JSON：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return runFind(database, collection, parsed, limit)
}

async function runFind(
  database: string,
  collection: string,
  filter: Record<string, unknown>,
  limit?: number
): Promise<MongoDocuments> {
  const dbName = checkName(database, '数据库名')
  const collectionName = checkName(collection, '集合名')
  const max = clampLimit(limit)
  const { port } = requireRunning()
  return withClient(port, async (client) => {
    const docs = await client
      .db(dbName)
      .collection(collectionName)
      .find(filter)
      .limit(max + 1)
      .toArray()
    const truncated = docs.length > max
    return {
      documents: docs.slice(0, max).map(stringifyDoc),
      truncated
    }
  })
}
