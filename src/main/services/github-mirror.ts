/**
 * GitHub Releases 直连在国内经常拿不到数据（连接超时 / 空响应），
 * 这里统一走「官方源 → 镜像」的候选列表，并给每个源单独设超时，
 * 避免界面一直停在「处理中」。
 */
const MIRRORS = ['https://gh-proxy.com/', 'https://hk.gh-proxy.com/']

/** 官方地址在前，其后是同一文件的镜像地址 */
export function githubUrls(url: string): string[] {
  return [url, ...MIRRORS.map((mirror) => `${mirror}${url}`)]
}

interface DownloadOptions {
  /** 单个源的超时（含读完响应体），默认 90s */
  timeoutMs?: number
  /** 小于该字节数视为无效响应（多半是错误页），换下一个源 */
  minBytes?: number
}

/** 同时向官方源与镜像发起请求，谁先拿到完整内容用谁，避免源挂住时界面长时间转圈 */
export async function downloadAny(urls: string[], options: DownloadOptions = {}): Promise<Buffer> {
  const timeoutMs = options.timeoutMs ?? 60000
  const controllers = urls.map(() => new AbortController())
  const timers = controllers.map((controller) =>
    setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs / 1000}s）`)), timeoutMs)
  )
  const failures = new Map<number, string>()

  const attempt = async (url: string, index: number): Promise<Buffer> => {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: controllers[index].signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const buffer = Buffer.from(await response.arrayBuffer())
      if (options.minBytes && buffer.length < options.minBytes) {
        throw new Error(`响应过小（${buffer.length} 字节）`)
      }
      return buffer
    } catch (error) {
      failures.set(index, `${new URL(url).host}：${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }

  try {
    return await Promise.any(urls.map(attempt))
  } catch {
    const reasons = urls.map((url, index) => failures.get(index) ?? `${new URL(url).host}：未知错误`)
    throw new Error(`下载失败，已尝试 ${reasons.length} 个源 —— ${reasons.join('；')}`)
  } finally {
    timers.forEach(clearTimeout)
    // 已拿到内容时中止其余还在传输的请求
    controllers.forEach((controller) => controller.abort(new Error('已从其他源取到内容')))
  }
}