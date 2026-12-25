import { randomUUID } from 'node:crypto'
import type { AiConfirmationDecision, AiConfirmationRequest } from '../../shared/types'
import { setTrustedMode } from './control-auth'

type Outcome = 'approved' | 'denied' | 'timeout'

interface Pending {
  request: AiConfirmationRequest
  resolve: (outcome: Outcome) => void
  timer: ReturnType<typeof setTimeout>
}

const pending = new Map<string, Pending>()
let notifier: ((request: AiConfirmationRequest) => void) | null = null

const TIMEOUT_MS = 60_000

/** 由 IPC 注册：把授权请求推给界面，并把隐藏的窗口显示出来 */
export function setConfirmationNotifier(fn: ((request: AiConfirmationRequest) => void) | null): void {
  notifier = fn
}

export function requestConfirmation(input: {
  command: string
  target: string
  risk: string
  args: unknown
  tokenId: string
  tokenLabel: string
}): Promise<Outcome> {
  if (!notifier) return Promise.resolve('timeout')
  const request: AiConfirmationRequest = {
    id: `cfm_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    command: input.command,
    target: input.target,
    risk: input.risk,
    args: input.args,
    tokenId: input.tokenId,
    tokenLabel: input.tokenLabel,
    expiresAt: Date.now() + TIMEOUT_MS
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(request.id)
      resolve('timeout')
    }, TIMEOUT_MS)
    pending.set(request.id, { request, resolve, timer })
    try {
      notifier?.(request)
    } catch {
      pending.delete(request.id)
      clearTimeout(timer)
      resolve('timeout')
    }
  })
}

/** 界面回传决定；返回 false 表示请求已过期或已处理 */
export function resolveConfirmation(id: string, decision: AiConfirmationDecision): boolean {
  const entry = pending.get(id)
  if (!entry) return false
  pending.delete(id)
  clearTimeout(entry.timer)
  if (decision === 'deny') {
    entry.resolve('denied')
    return true
  }
  if (decision === 'trusted30') setTrustedMode(entry.request.tokenId, '30m')
  entry.resolve('approved')
  return true
}

/** 拒绝某个 token 还在等待的确认（内置助手停止时用），返回处理条数 */
export function cancelConfirmationsFor(tokenId: string): number {
  let count = 0
  for (const [id, entry] of [...pending.entries()]) {
    if (entry.request.tokenId !== tokenId) continue
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve('denied')
    count++
  }
  return count
}

/** 应用退出时清空等待中的请求，避免命令一直挂着 */
export function cancelPendingConfirmations(): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve('timeout')
  }
  pending.clear()
}
