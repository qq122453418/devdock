/**
 * Gitee 仓库附件配额检查与清理。
 * 上传前按「已用 Release 附件 + 本次上传 - 同名替换」估算；不够时按创建时间从旧到新
 * 删除其他 Release 的附件（保留 Release 说明），直到够用。
 */

export const DEFAULT_ATTACH_QUOTA = 1024 * 1024 * 1024

function format(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

function createdAt(release) {
  const time = Date.parse(release.created_at ?? '')
  return Number.isFinite(time) ? time : 0
}

export async function ensureAttachmentQuota(options) {
  const {
    quota,
    currentReleaseId,
    currentFiles,
    uploads,
    listReleases,
    listAttachments,
    deleteAttachment,
    log = () => {}
  } = options

  if (!uploads.length) return { cleaned: [] }

  const uploadBytes = uploads.reduce((sum, item) => sum + item.size, 0)
  const replaceBytes = currentFiles
    .filter((file) => uploads.some((upload) => upload.name === file.name))
    .reduce((sum, file) => sum + Number(file.size || 0), 0)
  const need = uploadBytes - replaceBytes

  const releases = await listReleases()
  const others = []
  let used = 0
  for (const release of releases) {
    const files = release.id === currentReleaseId ? currentFiles : await listAttachments(release.id)
    const size = files.reduce((sum, file) => sum + Number(file.size || 0), 0)
    used += size
    if (release.id !== currentReleaseId && files.length) {
      others.push({ release, files, size })
    }
  }

  let remaining = quota - (used - replaceBytes)
  log(
    `附件配额 ${format(quota)}，已用 ${format(used)}，本次需要 ${format(need)}，可用 ${format(remaining)}`
  )
  if (remaining >= need) return { cleaned: [], used, need, available: remaining }

  others.sort((a, b) => createdAt(a.release) - createdAt(b.release))
  const cleaned = []
  for (const entry of others) {
    if (remaining >= need) break
    for (const file of entry.files) {
      await deleteAttachment(entry.release.id, file)
    }
    remaining += entry.size
    cleaned.push({ tag: entry.release.tag_name, count: entry.files.length, size: entry.size })
    log(
      `配额不足，已清理最旧版本 ${entry.release.tag_name} 的 ${entry.files.length} 个附件（${format(entry.size)}）`
    )
  }

  if (remaining < need) {
    throw new Error(
      `附件配额不足：清理旧版本后仍缺 ${format(need - remaining)}，请手动清理或设置 GITEE_ATTACH_QUOTA`
    )
  }
  return { cleaned, used, need, available: remaining }
}
