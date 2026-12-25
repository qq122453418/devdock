import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { controlTokensFile } from '../paths'
import type { CommandScope } from '../commands/types'
import type {
  AiPreset,
  AiTokenCreateInput,
  AiTokenCreated,
  AiTokenInfo,
  AiTrustedMode,
  AiTrustedState
} from '../../shared/types'

const READ_SCOPES: CommandScope[] = [
  'system:read',
  'service:read',
  'version:read',
  'site:read',
  'task:read',
  'db:read',
  'log:read',
  'config:read',
  'env:read',
  'api:read'
]

/** 内置 AI 助手（P45）的固定身份 id：不写入 token 文件，档位固定 standard */
export const BUILTIN_AGENT_ID = 'builtin-agent'

const PRESET_SCOPES: Record<AiPreset, CommandScope[]> = {
  readonly: [...READ_SCOPES],
  standard: [
    ...READ_SCOPES,
    'service:write',
    'version:write',
    'site:write',
    'task:write',
    'config:write',
    'env:write',
    'api:write'
  ],
  trusted: [
    ...READ_SCOPES,
    'service:write',
    'version:write',
    'site:write',
    'task:write',
    'db:write',
    'config:write',
    'env:write',
    'api:write'
  ]
}

interface StoredToken extends AiTokenInfo {
  tokenHash: string
}

interface TokenFile {
  tokens: StoredToken[]
}

export interface AuthIdentity {
  /** GUI 发放的 token id；本地 CLI token 固定为 local-cli */
  id: string
  label: string
  preset: AiPreset
  scopes: string[]
  trusted: boolean
}

let cache: StoredToken[] | null = null
let lastPersistAt = 0
/** token id → 信任到期时间；只存在内存，SESSION 表示直到应用重启 */
const trustedUntil = new Map<string, number>()

const SESSION = -1

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function isPreset(value: unknown): value is AiPreset {
  return value === 'readonly' || value === 'standard' || value === 'trusted'
}

function sanitizeToken(raw: unknown): StoredToken | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.tokenHash !== 'string' || !value.tokenHash) return null
  if (typeof value.id !== 'string' || !value.id) return null
  if (!isPreset(value.preset)) return null
  const preset = value.preset
  const createdAt = Number(value.createdAt)
  const expiresAt = value.expiresAt === undefined ? undefined : Number(value.expiresAt)
  const lastUsedAt = value.lastUsedAt === undefined ? undefined : Number(value.lastUsedAt)
  return {
    id: value.id,
    name: typeof value.name === 'string' ? value.name.slice(0, 40) : 'token',
    preset,
    scopes: [...PRESET_SCOPES[preset]],
    prefix: typeof value.prefix === 'string' ? value.prefix : '',
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
    lastUsedAt: Number.isFinite(lastUsedAt) ? lastUsedAt : undefined,
    tokenHash: value.tokenHash
  }
}

function load(): StoredToken[] {
  if (cache) return cache
  if (!existsSync(controlTokensFile)) {
    cache = []
    return cache
  }
  try {
    const raw = JSON.parse(readFileSync(controlTokensFile, 'utf8')) as Partial<TokenFile>
    cache = Array.isArray(raw.tokens)
      ? raw.tokens.map(sanitizeToken).filter((item): item is StoredToken => Boolean(item))
      : []
  } catch {
    const backup = `${controlTokensFile}.bad-${Date.now()}`
    try {
      renameSync(controlTokensFile, backup)
    } catch {
      // 备份失败时仍以空列表继续
    }
    cache = []
  }
  return cache
}

function persist(): void {
  const tokens = load()
  mkdirSync(dirname(controlTokensFile), { recursive: true })
  const temp = `${controlTokensFile}.tmp`
  writeFileSync(temp, `${JSON.stringify({ tokens }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, controlTokensFile)
  lastPersistAt = Date.now()
}

function infoOf(token: StoredToken): AiTokenInfo {
  return {
    id: token.id,
    name: token.name,
    preset: token.preset,
    scopes: [...token.scopes],
    prefix: token.prefix,
    createdAt: token.createdAt,
    expiresAt: token.expiresAt,
    lastUsedAt: token.lastUsedAt
  }
}

export function listTokens(): AiTokenInfo[] {
  return load()
    .map(infoOf)
    .sort((a, b) => a.createdAt - b.createdAt)
}

export function createToken(input: AiTokenCreateInput): AiTokenCreated {
  const name = input.name?.trim()
  if (!name || name.length > 40) throw new Error('名称需为 1-40 个字符')
  if (!isPreset(input.preset)) throw new Error('档位只能是 readonly / standard / trusted')
  const days = Number(input.expiresInDays ?? 0)
  if (!Number.isFinite(days) || days < 0 || days > 365) throw new Error('有效期需为 0-365 天')
  const token = `dvt_${randomBytes(24).toString('hex')}`
  const stored: StoredToken = {
    id: randomUUID(),
    name,
    preset: input.preset,
    scopes: [...PRESET_SCOPES[input.preset]],
    prefix: token.slice(0, 12),
    createdAt: Date.now(),
    expiresAt: days > 0 ? Date.now() + days * 24 * 60 * 60 * 1000 : undefined,
    tokenHash: hashToken(token)
  }
  load().push(stored)
  persist()
  return { token, info: infoOf(stored) }
}

export function revokeToken(id: string): boolean {
  const tokens = load()
  const index = tokens.findIndex((item) => item.id === id)
  if (index < 0) return false
  tokens.splice(index, 1)
  trustedUntil.delete(id)
  persist()
  return true
}

export function revokeAllTokens(): void {
  load().splice(0, load().length)
  trustedUntil.clear()
  persist()
}

/** 校验明文 token；过期或不存在返回 null。lastUsedAt 最多每 60 秒落盘一次 */
export function resolveToken(plain: string): AuthIdentity | null {
  if (!plain) return null
  const hash = hashToken(plain)
  const token = load().find((item) => item.tokenHash === hash)
  if (!token) return null
  if (token.expiresAt && token.expiresAt < Date.now()) return null
  token.lastUsedAt = Date.now()
  if (Date.now() - lastPersistAt > 60_000) persist()
  return {
    id: token.id,
    label: token.name,
    preset: token.preset,
    scopes: [...token.scopes],
    trusted: token.preset === 'trusted'
  }
}

export function allScopes(): string[] {
  return [...PRESET_SCOPES.trusted]
}

/** 某个档位展开后的 scope 列表（内置 AI 助手复用 standard） */
export function scopesForPreset(preset: AiPreset): string[] {
  return [...PRESET_SCOPES[preset]]
}

/** 设置某个 token 的信任窗口；token 不存在（且不是内置助手）时返回 null */
export function setTrustedMode(id: string, mode: AiTrustedMode): AiTrustedState | null {
  if (id !== BUILTIN_AGENT_ID && !load().some((item) => item.id === id)) return null
  if (mode === 'off') trustedUntil.delete(id)
  else if (mode === 'session') trustedUntil.set(id, SESSION)
  else if (mode === '30m') trustedUntil.set(id, Date.now() + 30 * 60_000)
  return trustedState(id)
}

export function trustedState(id: string): AiTrustedState {
  const until = trustedUntil.get(id)
  if (until === SESSION) return { mode: 'session', until: null }
  if (until && until > Date.now()) {
    return { mode: '30m', until }
  }
  if (until !== undefined) trustedUntil.delete(id)
  return { mode: 'off', until: null }
}

export function isTrustedSession(id: string): boolean {
  return trustedState(id).mode !== 'off'
}
