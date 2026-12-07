import { randomBytes } from 'node:crypto'

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'canceled'

export interface JobProgress {
  percent?: number
  received?: number
  total?: number
  message?: string
}

export interface JobRecord {
  id: string
  command: string
  status: JobStatus
  progress: JobProgress
  createdAt: number
  startedAt: number
  finishedAt?: number
  result?: unknown
  error?: string
  meta?: Record<string, unknown>
}

export interface JobRunContext {
  signal: AbortSignal
  progress: (update: JobProgress) => void
}

interface StartOptions {
  command: string
  meta?: Record<string, unknown>
  /** 取消底层任务（如下载器 / 子进程） */
  cancel?: () => void
  run: (ctx: JobRunContext) => Promise<unknown>
  onFinish?: (job: JobRecord) => void
}

interface InternalJob extends JobRecord {
  controller: AbortController
  waiters: Array<(job: JobRecord) => void>
  onFinish?: (job: JobRecord) => void
  cancel?: () => void
  settled: boolean
}

const jobs = new Map<string, InternalJob>()
const progressListeners = new Set<(job: JobRecord) => void>()

const MAX_JOBS = 50
const TTL_MS = 30 * 60_000

function snapshot(job: InternalJob): JobRecord {
  return {
    id: job.id,
    command: job.command,
    status: job.status,
    progress: { ...job.progress },
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    result: job.result,
    error: job.error,
    meta: job.meta
  }
}

function notify(job: InternalJob): void {
  const value = snapshot(job)
  for (const listener of progressListeners) listener(value)
}

function prune(): void {
  const now = Date.now()
  const finished = [...jobs.values()]
    .filter((job) => job.status !== 'running')
    .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
  for (const job of finished) {
    if (job.finishedAt && now - job.finishedAt > TTL_MS) jobs.delete(job.id)
  }
  const remaining = [...jobs.values()].filter((job) => job.status !== 'running')
  if (remaining.length > MAX_JOBS) {
    remaining
      .sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0))
      .slice(0, remaining.length - MAX_JOBS)
      .forEach((job) => jobs.delete(job.id))
  }
}

function settle(job: InternalJob, status: JobStatus, result?: unknown, error?: string): void {
  if (job.settled) return
  job.settled = true
  job.status = status
  job.finishedAt = Date.now()
  if (result !== undefined) job.result = result
  if (error) job.error = error
  const value = snapshot(job)
  for (const waiter of job.waiters.splice(0)) waiter(value)
  notify(job)
  try {
    job.onFinish?.(value)
  } catch {
    // 审计回调失败不影响任务状态
  }
  prune()
}

/** 启动长任务：立即返回 jobId，进度与结果留在内存（最后 50 个 / 30 分钟） */
export function startJob(options: StartOptions): JobRecord {
  const controller = new AbortController()
  const now = Date.now()
  const job: InternalJob = {
    id: `job_${randomBytes(6).toString('hex')}`,
    command: options.command,
    status: 'running',
    progress: {},
    createdAt: now,
    startedAt: now,
    meta: options.meta,
    controller,
    waiters: [],
    onFinish: options.onFinish,
    cancel: options.cancel,
    settled: false
  }
  jobs.set(job.id, job)
  notify(job)

  void Promise.resolve()
    .then(() =>
      options.run({
        signal: controller.signal,
        progress: (update) => {
          if (job.settled) return
          job.progress = { ...job.progress, ...update }
          notify(job)
        }
      })
    )
    .then(
      (result) => {
        if (job.settled) return
        settle(job, controller.signal.aborted ? 'canceled' : 'succeeded', result)
      },
      (error: unknown) => {
        if (job.settled) return
        settle(
          job,
          controller.signal.aborted ? 'canceled' : 'failed',
          undefined,
          error instanceof Error ? error.message : String(error)
        )
      }
    )

  return snapshot(job)
}

export function getJob(id: string): JobRecord | null {
  const job = jobs.get(id)
  return job ? snapshot(job) : null
}

export function listJobs(): JobRecord[] {
  return [...jobs.values()].map(snapshot).sort((a, b) => b.createdAt - a.createdAt)
}

export function cancelJob(id: string): JobRecord | null {
  const job = jobs.get(id)
  if (!job) return null
  if (job.status === 'running' && !job.settled) {
    job.controller.abort()
    try {
      job.cancel?.()
    } catch {
      // 取消失败时仍以中止信号为准
    }
    settle(job, 'canceled', undefined, '已取消')
  }
  return snapshot(job)
}

export function cancelJobsByMeta(key: string, value: unknown): void {
  for (const job of jobs.values()) {
    if (job.status === 'running' && job.meta?.[key] === value) cancelJob(job.id)
  }
}

/** 按命令名取消运行中的任务（例如 node.install 没有唯一 meta） */
export function cancelJobsByCommand(command: string): void {
  for (const job of jobs.values()) {
    if (job.status === 'running' && job.command === command) cancelJob(job.id)
  }
}

export function waitJob(id: string): Promise<JobRecord> {
  const job = jobs.get(id)
  if (!job) return Promise.reject(new Error(`任务不存在：${id}`))
  if (job.status !== 'running') return Promise.resolve(snapshot(job))
  return new Promise((resolve) => {
    job.waiters.push(resolve)
  })
}

export function onJobProgress(listener: (job: JobRecord) => void): () => void {
  progressListeners.add(listener)
  return () => progressListeners.delete(listener)
}

export function cancelAllJobs(): void {
  for (const job of jobs.values()) {
    if (job.status === 'running') cancelJob(job.id)
  }
}
