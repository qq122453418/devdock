import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { getSettings } from '../store'
import { manager } from './process-manager'
import { isInstalled, versionDir } from './runtime-manager'
import type { PgOverview } from '../../shared/types'

const DB_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

function psqlPath(version: string): string {
  return join(versionDir('postgresql', version), 'bin', 'psql.exe')
}

function assertReady(version: string): number {
  if (!isInstalled('postgresql', version)) throw new Error(`PostgreSQL ${version} 尚未安装`)
  if (!manager.isVersionRunning('postgresql', version)) {
    throw new Error(`PostgreSQL ${version} 未启动，请先在服务卡片里启动`)
  }
  const port = getSettings().postgresPorts[version]
  if (!port) throw new Error(`PostgreSQL ${version} 没有分配端口`)
  return port
}

function run(version: string, db: string, sql: string, timeout = 60000): string {
  const exe = psqlPath(version)
  if (!existsSync(exe)) throw new Error(`PostgreSQL ${version} 缺少 bin/psql.exe`)
  const port = assertReady(version)
  const result = spawnSync(
    exe,
    [
      '-h',
      '127.0.0.1',
      '-p',
      String(port),
      '-U',
      'postgres',
      '-d',
      db,
      '-v',
      'ON_ERROR_STOP=1',
      '-P',
      'pager=off',
      '--csv',
      '-c',
      sql
    ],
    {
      windowsHide: true,
      encoding: 'utf8',
      timeout,
      env: { ...process.env, PGCLIENTENCODING: 'UTF8' }
    }
  )
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim()
  if (result.status !== 0) throw new Error(output || `psql 退出码 ${result.status}`)
  return output
}

/** 解析 psql --csv 输出：跳过表头，取第一列，去掉可能的引号 */
function listLines(version: string, db: string, sql: string): string[] {
  const lines = run(version, db, sql).split(/\r?\n/).filter(Boolean)
  return lines.slice(1).map((line) => line.replace(/^"|"$/g, '').trim()).filter(Boolean)
}

export function pgOverview(version: string): PgOverview {
  assertReady(version)
  const port = getSettings().postgresPorts[version]
  const databases = listLines(
    version,
    'postgres',
    "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname"
  )
  const selected = databases.includes('postgres') ? 'postgres' : databases[0] || 'postgres'
  return {
    version,
    port,
    databases,
    selected,
    tables: selected ? listTables(version, selected) : []
  }
}

export function listTables(version: string, db: string): string[] {
  if (!db || !DB_NAME.test(db)) throw new Error('数据库名不合法')
  return listLines(
    version,
    db,
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
  )
}

export function pgQuery(version: string, db: string, sql: string): string {
  if (!db || !DB_NAME.test(db)) throw new Error('数据库名不合法')
  const text = sql.trim()
  if (!text) throw new Error('SQL 不能为空')
  return run(version, db, text)
}

export function createPgDatabase(version: string, name: string): PgOverview {
  if (!DB_NAME.test(name)) throw new Error('数据库名只能包含字母、数字、下划线，且不能以数字开头')
  run(version, 'postgres', `CREATE DATABASE "${name}"`)
  return pgOverview(version)
}

export function dropPgDatabase(version: string, name: string): PgOverview {
  if (!DB_NAME.test(name)) throw new Error('数据库名不合法')
  if (name === 'postgres') throw new Error('不能删除系统库 postgres')
  run(version, 'postgres', `DROP DATABASE "${name}"`)
  return pgOverview(version)
}
