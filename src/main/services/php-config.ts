import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { shell } from 'electron'
import { getPhpConfig, getSettings, normalizePhpConfig, setPhpConfig } from '../store'
import {
  completePhpIni as completePhpIniFile,
  patchPhpIni,
  phpIniPath,
  readManagedPhpIni,
  testPhpIni,
  writePhpIni
} from './config-generator'
import { isInstalled, versionDir } from './runtime-manager'
import type { PhpConfigState, PhpIniCompleteResult } from '../../shared/types'

/** ext/ 下实际存在的扩展名（去掉 php_ 前缀与 .dll） */
function availableExtensions(version: string): string[] {
  if (!version || !isInstalled('php', version)) return []
  try {
    return readdirSync(join(versionDir('php', version), 'ext'))
      .filter((name) => /^php_.*\.dll$/i.test(name))
      .map((name) => name.replace(/^php_/i, '').replace(/\.dll$/i, ''))
      .sort()
  } catch {
    return []
  }
}

export function phpConfigState(version: string): PhpConfigState {
  const installed = Boolean(version) && isInstalled('php', version)
  const own = version ? getSettings().phpConfigs[version] : undefined
  const base = getPhpConfig(version)
  // 已安装版本以 ini 文件为准：手改过的键、扩展会在表单里如实显示
  const fromFile = installed ? readManagedPhpIni(version) : null
  const merged = fromFile ? { ...base, ...fromFile } : base
  return {
    version,
    effectiveFrom: own ? 'version' : 'default',
    fromFile: fromFile !== null,
    config: normalizePhpConfig(merged),
    iniPath: version ? phpIniPath(version) : '',
    installed,
    availableExtensions: availableExtensions(version)
  }
}

/**
 * 保存某个 PHP 版本的配置：先写盘再只回写 ini 中界面管理的键与扩展，
 * 其他手改内容保留；用 php-cgi -c <ini> -v 检查语法，失败时回滚设置与 ini 文件。
 */
export function savePhpConfig(version: string, raw: unknown): PhpConfigState {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('PHP 版本不合法')
  const config = normalizePhpConfig(raw)
  const iniPath = phpIniPath(version)
  const previousConfig = getSettings().phpConfigs[version] ?? null
  const previousIni = existsSync(iniPath) ? readFileSync(iniPath, 'utf8') : null

  setPhpConfig(version, config)
  try {
    if (isInstalled('php', version)) {
      if (!patchPhpIni(version, config)) writePhpIni(version)
      const test = testPhpIni(version, iniPath)
      if (!test.ok) {
        throw new Error(`php.ini 校验未通过（已回滚到上一份配置）：\n${test.output || 'php-cgi -v 无输出'}`)
      }
    }
  } catch (error) {
    setPhpConfig(version, previousConfig)
    try {
      if (previousIni === null) {
        if (existsSync(iniPath)) unlinkSync(iniPath)
      } else {
        writeFileSync(iniPath, previousIni, 'utf8')
      }
    } catch {
      // 文件回滚失败时以设置回滚为准
    }
    throw error
  }
  return phpConfigState(version)
}

/**
 * 把该版本官方模板中缺少的配置项以注释形式补进现有 ini；
 * 现有生效行不改，补全前备份原文件。
 */
export function completePhpIni(version: string): PhpIniCompleteResult {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('PHP 版本不合法')
  return completePhpIniFile(version)
}

/** 在系统默认编辑器里打开生成的 php-<version>.ini；不存在时先按当前配置生成 */
export async function openPhpIni(version: string): Promise<void> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('PHP 版本不合法')
  const path = phpIniPath(version)
  if (!existsSync(path)) writePhpIni(version)
  const error = await shell.openPath(path)
  if (error) throw new Error(`打开 php.ini 失败：${error}`)
}
