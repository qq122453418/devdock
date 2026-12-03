import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import AdmZip from 'adm-zip'
import { DEFAULT_ATTACH_QUOTA, ensureAttachmentQuota } from './release-quota.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkgFile = join(root, 'package.json')
const input = process.argv[2]
const preview = process.argv.includes('--preview')

/** 优先进程环境变量，其次读取项目根 .env（该文件已在 .gitignore 中） */
function envValue(name) {
  if (process.env[name]) return process.env[name]
  const file = join(root, '.env')
  if (!existsSync(file)) return ''
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const matched = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!matched || matched[1] !== name) continue
    let value = matched[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    return value
  }
  return ''
}

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/

function parseVersion(text) {
  const matched = SEMVER.exec(text)
  if (!matched) return null
  return {
    core: [Number(matched[1]), Number(matched[2]), Number(matched[3])],
    pre: matched[4] ? matched[4].split('.') : []
  }
}

/** SemVer 比较：新版本大于 / 等于 / 小于旧版本时返回 1 / 0 / -1 */
function compareVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1
  }
  if (!a.pre.length || !b.pre.length) {
    return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  }
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      if (Number(x) !== Number(y)) return Number(x) > Number(y) ? 1 : -1
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else if (x !== y) {
      return x > y ? 1 : -1
    }
  }
  return 0
}

const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
const current = pkg.version
if (!parseVersion(current)) {
  console.error(`package.json 的版本号不合法：${current}`)
  process.exit(1)
}

let version = current
if (input) {
  version = input.replace(/^v/, '')
  const next = parseVersion(version)
  if (!next) {
    console.error(`版本号格式不正确：${input}（示例：0.2.0 或 1.0.0-beta.1）`)
    process.exit(1)
  }
  if (compareVersion(next, parseVersion(current)) < 0) {
    console.error(`版本号不能低于当前版本：${version} < ${current}`)
    process.exit(1)
  }
  if (version === current) {
    console.log(`版本号已是 ${version}`)
  } else if (preview) {
    console.log(`预览版本：${version}（不修改 package.json）`)
  } else {
    pkg.version = version
    writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
    console.log(`版本号已更新：${version}`)
  }
}

function capture(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : ''
}

const tag = `v${version}`
const notesFile = [join(root, 'release-notes', `${version}.md`), join(root, 'release-notes', `${tag}.md`)].find(
  (file) => existsSync(file)
)
const customNotes = notesFile ? readFileSync(notesFile, 'utf8').trim() : ''
if (notesFile) {
  console.log(`使用说明文件：release-notes/${basename(notesFile)}`)
} else {
  console.warn(`未提供 release-notes/${version}.md，Release 说明只包含下载信息`)
}

const downloadNotes = [
  '## 下载',
  '',
  `- \`DevDock-${version}-gui-win-x64.zip\`：图形界面，解压得到 \`DevDock-${version}/DevDock.exe\`（推荐，普通使用下载这个）`,
  `- \`DevDock-CLI-${version}-win-x64.zip\`：命令行工具，解压得到 \`DevDock-CLI-${version}/devdock.exe\`（需要命令行或 stdio MCP 时下载）`,
  ''
].join('\n')
const body = customNotes ? `${downloadNotes}\n${customNotes}` : downloadNotes

if (preview) {
  console.log(body)
  process.exit(0)
}

for (const script of ['typecheck', 'package', 'build:cli:exe']) {
  const result = spawnSync('npm', ['run', script], { cwd: root, stdio: 'inherit', shell: true })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const mainExe = join(root, 'release', `DevDock-${version}.exe`)
const cliExe = join(root, 'release', 'cli', 'devdock.exe')
const fullZip = join(root, 'release', `DevDock-${version}-win-x64.zip`)
const guiZip = join(root, 'release', `DevDock-${version}-gui-win-x64.zip`)
const cliZip = join(root, 'release', `DevDock-CLI-${version}-win-x64.zip`)
if (existsSync(mainExe) && existsSync(cliExe)) {
  const appFolder = `DevDock-${version}`
  const cliFolder = `DevDock-CLI-${version}`
  const full = new AdmZip()
  full.addLocalFile(mainExe, appFolder, 'DevDock.exe')
  full.addLocalFile(cliExe, `${appFolder}/cli`, 'devdock.exe')
  full.writeZip(fullZip)
  const gui = new AdmZip()
  gui.addLocalFile(mainExe, appFolder, 'DevDock.exe')
  gui.writeZip(guiZip)
  const cli = new AdmZip()
  cli.addLocalFile(cliExe, cliFolder, 'devdock.exe')
  cli.writeZip(cliZip)
  console.log(`已打包 ${basename(fullZip)}、${basename(guiZip)}、${basename(cliZip)}`)
} else {
  console.warn('缺少主程序或 CLI exe，跳过打包')
}

if (capture('git', ['tag', '--list', tag])) {
  const tagged = capture('git', ['rev-parse', `${tag}^{}`])
  if (tagged && tagged !== capture('git', ['rev-parse', 'HEAD'])) {
    console.warn(`标签 ${tag} 已存在且指向其他提交，将复用现有标签发布`)
  } else {
    console.log(`标签 ${tag} 已存在，跳过创建`)
  }
} else {
  const result = spawnSync('git', ['tag', '-a', tag, '-m', `DevDock ${version}`], {
    cwd: root,
    stdio: 'inherit'
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
  console.log(`已创建本地标签 ${tag}`)
}

const token = envValue('GITEE_TOKEN')
if (!token) {
  console.warn('未设置 GITEE_TOKEN，跳过标签推送与 Release 上传')
  process.exit(0)
}

const remote = envValue('GITEE_REMOTE') || 'gitee'
const remoteUrl = capture('git', ['remote', 'get-url', remote])
const matched = remoteUrl.match(/^(https?):\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/)
if (!matched) {
  console.warn(`无法从远程 ${remote} 解析 Gitee 地址：${remoteUrl}`)
  process.exit(0)
}
const [, protocol, host, repoPath] = matched
const repo = envValue('GITEE_REPO') || repoPath.replace(/\.git$/, '')
const base = (envValue('GITEE_API') || `${protocol}://${host}/api/v5`).replace(/\/$/, '')
const user = envValue('GITEE_USER') || repo.split('/')[0]

const auth = Buffer.from(`${user}:${token}`).toString('base64')
const pushed = spawnSync('git', ['push', remote, `refs/tags/${tag}`], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`
  }
})
if (pushed.status !== 0) {
  console.error('标签推送失败，跳过 Release 上传')
  process.exit(1)
}

async function api(pathname, init = {}) {
  const separator = pathname.includes('?') ? '&' : '?'
  return fetch(`${base}${pathname}${separator}access_token=${encodeURIComponent(token)}`, init)
}

/** Gitee 普通仓库附件总配额 1GB；推荐项目 / GVP 可用 GITEE_ATTACH_QUOTA 覆盖 */
const attachQuota = Number(envValue('GITEE_ATTACH_QUOTA')) || DEFAULT_ATTACH_QUOTA

async function listReleases() {
  const response = await api(`/repos/${repo}/releases?per_page=100`)
  if (!response.ok) throw new Error(`读取 Release 列表失败：${response.status} ${await response.text()}`)
  const data = await response.json().catch(() => [])
  return Array.isArray(data) ? data : []
}

async function listReleaseAttachments(releaseId) {
  const response = await api(`/repos/${repo}/releases/${releaseId}/attach_files`)
  const data = response.ok ? await response.json().catch(() => []) : []
  return Array.isArray(data) ? data : []
}

async function deleteReleaseAttachment(releaseId, file) {
  const response = await api(`/repos/${repo}/releases/${releaseId}/attach_files/${file.id}`, {
    method: 'DELETE'
  })
  if (!response.ok && response.status !== 404) {
    throw new Error(`删除附件 ${file.name} 失败：${response.status} ${await response.text()}`)
  }
}

try {
  let release = null
  let response = await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`)
  if (response.ok) {
    // Gitee 在 Release 不存在时可能返回 200 + null，而不是 404
    const found = await response.json().catch(() => null)
    if (found && found.id) {
      response = await api(`/repos/${repo}/releases/${found.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, name: `DevDock ${tag}`, body, prerelease: false })
      })
      if (!response.ok) throw new Error(`更新 Release 失败：${response.status} ${await response.text()}`)
      release = await response.json()
    }
  }
  if (!release) {
    response = await api(`/repos/${repo}/releases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: `DevDock ${tag}`,
        body,
        prerelease: false,
        target_commitish: capture('git', ['rev-parse', 'HEAD']) || 'main'
      })
    })
    if (!response.ok) throw new Error(`创建 Release 失败：${response.status} ${await response.text()}`)
    release = await response.json()
  }
  if (!release || !release.id) throw new Error('Gitee 未返回有效的 Release 数据')

  const attachments = await api(`/repos/${repo}/releases/${release.id}/attach_files`)
  const listed = attachments.ok ? await attachments.json().catch(() => []) : []
  const existing = Array.isArray(listed) ? listed : []

  const uploads = []
  for (const asset of [
    { file: guiZip, name: basename(guiZip) },
    { file: cliZip, name: basename(cliZip) }
  ]) {
    if (!existsSync(asset.file)) {
      console.warn(`缺少产物，跳过上传：${asset.file}`)
      continue
    }
    uploads.push({ ...asset, size: statSync(asset.file).size })
  }

  await ensureAttachmentQuota({
    quota: attachQuota,
    currentReleaseId: release.id,
    currentFiles: existing,
    uploads,
    listReleases,
    listAttachments: listReleaseAttachments,
    deleteAttachment: deleteReleaseAttachment,
    log: (message) => console.log(message)
  })

  for (const { file, name } of uploads) {
    const old = existing.find((item) => item.name === name)
    if (old) {
      await api(`/repos/${repo}/releases/${release.id}/attach_files/${old.id}`, { method: 'DELETE' })
    }
    const form = new FormData()
    form.append('file', new Blob([readFileSync(file)]), name)
    const upload = await api(`/repos/${repo}/releases/${release.id}/attach_files`, {
      method: 'POST',
      body: form
    })
    if (!upload.ok) throw new Error(`上传 ${name} 失败：${upload.status} ${await upload.text()}`)
    console.log(`已上传 ${name}`)
  }
  console.log(`Release ${tag} 已完成：${protocol}://${host}/${repo}/releases/tag/${tag}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
