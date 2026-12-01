import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { shell } from 'electron'
import { getMysqlConfig, getSettings, normalizeMysqlConfig, setMysqlConfig } from '../store'
import {
  completeMysqlIni as completeMysqlIniFile,
  ensureMysqlIni,
  myIniPath,
  readManagedMysqlIni,
  testMysqlIni,
  writeMyIni
} from './config-generator'
import { isInstalled } from './runtime-manager'
import type { MysqlConfigState, MysqlIniCompleteResult } from '../../shared/types'

const MYSQL_VERSION = /^\d+\.\d+\.\d+(?:\.\d+)?$/

export function mysqlConfigState(version: string): MysqlConfigState {
  const installed = Boolean(version) && isInstalled('mysql', version)
  const own = version ? getSettings().mysqlConfigs[version] : undefined
  const base = getMysqlConfig(version)
  // 已安装版本以 my.ini 为准：手改过的受管项会在表单里如实显示
  const fromFile = installed ? readManagedMysqlIni(version) : null
  const merged = fromFile ? { ...base, ...fromFile } : base
  return {
    version,
    effectiveFrom: own ? 'version' : 'default',
    fromFile: fromFile !== null,
    config: normalizeMysqlConfig(merged),
    iniPath: version ? myIniPath(version) : '',
    installed
  }
}

/**
 * 保存某个 MySQL 版本的参数：写设置后只回写 my.ini 的受管项，
 * 其他手改行保留；用 mysqld --validate-config 校验，失败时回滚设置与文件。
 */
export function saveMysqlConfig(version: string, raw: unknown): MysqlConfigState {
  if (!MYSQL_VERSION.test(version)) throw new Error('MySQL 版本不合法')
  const config = normalizeMysqlConfig(raw)
  const iniPath = myIniPath(version)
  const previousConfig = getSettings().mysqlConfigs[version] ?? null
  const previousIni = existsSync(iniPath) ? readFileSync(iniPath, 'utf8') : null

  setMysqlConfig(version, config)
  try {
    if (isInstalled('mysql', version)) {
      ensureMysqlIni(version)
      const test = testMysqlIni(version, iniPath)
      if (!test.ok) {
        throw new Error(
          `my.ini 校验未通过（已回滚到上一份配置）：\n${test.output || 'mysqld --validate-config 无输出'}`
        )
      }
    }
  } catch (error) {
    setMysqlConfig(version, previousConfig)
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
  return mysqlConfigState(version)
}

/** 在系统默认编辑器里打开 my-<version>.ini；不存在时按当前配置生成 */
export async function openMysqlIni(version: string): Promise<void> {
  if (!MYSQL_VERSION.test(version)) throw new Error('MySQL 版本不合法')
  const path = myIniPath(version)
  if (!existsSync(path)) writeMyIni(version)
  const error = await shell.openPath(path)
  if (error) throw new Error(`打开 my.ini 失败：${error}`)
}

/** 把模板里 my.ini 缺少的项以注释补齐（先备份原文件） */
export function completeMysqlIni(version: string): MysqlIniCompleteResult {
  if (!MYSQL_VERSION.test(version)) throw new Error('MySQL 版本不合法')
  return completeMysqlIniFile(version)
}
