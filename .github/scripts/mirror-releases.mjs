// 把 Gitee 的 Release（说明 + 附件）镜像到 GitHub。
// 只处理 v1.13.0 及以后、且 GitHub 上还没有对应 Release 的 tag，避免每轮定时任务重复搬运上百 MB 的包。

const GITEE_API = process.env.GITEE_API ?? 'https://gitee.com/api/v5'
const GITEE_REPO = process.env.GITEE_REPO ?? 'coder_home/devdock'
const GITEE_TOKEN = process.env.GITEE_TOKEN ?? ''
const GH_API = 'https://api.github.com'
const GH_UPLOAD = 'https://uploads.github.com'
const GH_REPO = process.env.GITHUB_REPOSITORY
const GH_TOKEN = process.env.GH_TOKEN
// 历史版本不补，从这个版本开始镜像
const MIN_VERSION = '1.13.0'
// 单次最多补几个版本，防止首轮一次搬几个 G
const MAX_PER_RUN = 3

if (!GH_REPO || !GH_TOKEN) {
  console.error('缺少 GITHUB_REPOSITORY 或 GH_TOKEN')
  process.exit(1)
}

function parseVersion(tag) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function compareVersion(a, b) {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

async function giteeGet(path) {
  const url = new URL(`${GITEE_API}${path}`)
  if (GITEE_TOKEN) url.searchParams.set('access_token', GITEE_TOKEN)
  const res = await fetch(url, { headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`Gitee ${path} 返回 ${res.status}`)
  return res.json()
}

function ghFetch(path, init = {}) {
  return fetch(`${GH_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: 'application/vnd.github+json',
      ...(init.headers ?? {}),
    },
  })
}

async function downloadAsset(file) {
  const url = file.browser_download_url || file.download_url
  if (!url) throw new Error(`附件 ${file.name} 没有下载地址`)
  let res = await fetch(url)
  if (!res.ok && GITEE_TOKEN) {
    res = await fetch(`${url}${url.includes('?') ? '&' : '?'}access_token=${GITEE_TOKEN}`)
  }
  if (!res.ok) throw new Error(`下载 ${file.name} 失败，HTTP ${res.status}`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (file.size && buffer.length !== file.size) {
    throw new Error(`下载 ${file.name} 不完整：${buffer.length} / ${file.size} 字节`)
  }
  return buffer
}

async function uploadAsset(releaseId, name, buffer) {
  const res = await fetch(
    `${GH_UPLOAD}/repos/${GH_REPO}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/octet-stream',
      },
      body: buffer,
    },
  )
  if (!res.ok) {
    throw new Error(`上传 ${name} 失败，HTTP ${res.status}：${await res.text()}`)
  }
}

async function mirrorOne(rel) {
  const tag = rel.tag_name
  const head = await ghFetch(`/repos/${GH_REPO}/releases/tags/${tag}`)
  if (head.status === 200) {
    console.log(`跳过 ${tag}：GitHub 上已有 Release`)
    return false
  }
  if (head.status !== 404) {
    throw new Error(`查询 ${tag} 的 Release 失败，HTTP ${head.status}`)
  }

  const ref = await ghFetch(`/repos/${GH_REPO}/git/ref/tags/${tag}`)
  if (ref.status !== 200) {
    console.log(`跳过 ${tag}：GitHub 上没有该标签`)
    return false
  }

  // 列表接口不带附件，单个 Release 也不带，附件要单独取
  const detail = await giteeGet(`/repos/${GITEE_REPO}/releases/tags/${tag}`)
  const assets = await giteeGet(`/repos/${GITEE_REPO}/releases/${detail.id}/attach_files`)

  const created = await ghFetch(`/repos/${GH_REPO}/releases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name: detail.name || tag,
      body: detail.body ?? '',
      draft: false,
      prerelease: false,
    }),
  })
  if (!created.ok) {
    throw new Error(`创建 ${tag} 的 Release 失败，HTTP ${created.status}：${await created.text()}`)
  }
  const release = await created.json()
  console.log(`创建 Release ${tag}（id ${release.id}）`)

  for (const file of assets) {
    const buffer = await downloadAsset(file)
    await uploadAsset(release.id, file.name, buffer)
    console.log(`上传 ${file.name}（${buffer.length} 字节）`)
  }
  return true
}

const releases = await giteeGet(`/repos/${GITEE_REPO}/releases?page=1&per_page=100`)
const candidates = releases
  .filter((rel) => !rel.prerelease)
  .filter((rel) => compareVersion(rel.tag_name, MIN_VERSION) >= 0)
  // 版本号升序创建，让同批里最新版本最后创建；GitHub 以最后创建的非预发布 Release 为 Latest
  .sort((a, b) => compareVersion(a.tag_name, b.tag_name))

let count = 0
for (const rel of candidates) {
  if (count >= MAX_PER_RUN) break
  if (await mirrorOne(rel)) count += 1
}
console.log(`本次镜像 ${count} 个 Release`)