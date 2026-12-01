import { existsSync } from 'node:fs'
import {
  createAccount,
  createDatabase,
  dropAccount,
  exportSql,
  getTable,
  importSql,
  listAccounts,
  listDatabases,
  listTables,
  mysqlLogs,
  mysqlOverview,
  runSql,
  selectMysql,
  setRootPassword
} from '../services/mysql-admin'
import { manager } from '../services/process-manager'
import { resolveActive } from '../services/runtime-manager'
import { startJob } from '../services/jobs'
import { assertReadOnlySql, auditJobEvent } from './registry'
import { invalidArgument, unavailable, type CommandDefinition } from './types'

function requirePath(path: string | undefined, what: string): string {
  if (!path || !path.trim()) throw invalidArgument(`${what}需要明确的文件路径`)
  return path.trim()
}

export const dbCommands: CommandDefinition<any, any>[] = [
  {
    name: 'db.overview',
    summary: 'MySQL 版本、端口、运行与可达状态',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => mysqlOverview()
  },
  {
    name: 'db.select',
    summary: '切换数据库面板操作的 MySQL 版本',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string' } },
      required: ['version']
    },
    handler: (input: { version: string }) => selectMysql(input.version)
  },
  {
    name: 'db.list',
    summary: '列出数据库',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => ({ databases: await listDatabases() })
  },
  {
    name: 'db.tables',
    summary: '列出指定数据库的表',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: { database: { type: 'string' } },
      required: ['database']
    },
    handler: async (input: { database: string }) => ({
      database: input.database,
      tables: await listTables(input.database)
    })
  },
  {
    name: 'db.table',
    summary: '查看表结构与前若干行数据',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        database: { type: 'string' },
        table: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 1000 }
      },
      required: ['database', 'table']
    },
    handler: (input: { database: string; table: string; limit?: number }) =>
      getTable(input.database, input.table, input.limit)
  },
  {
    name: 'db.query',
    summary: '执行只读 SQL（SELECT / SHOW / EXPLAIN / DESCRIBE）',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        sql: { type: 'string' },
        database: { type: 'string', description: '可选，先切换数据库' }
      },
      required: ['sql']
    },
    handler: (input: { sql: string; database?: string }) => {
      const sql = assertReadOnlySql(input.sql)
      return runSql(sql, input.database ?? '')
    }
  },
  {
    name: 'db.queryWrite',
    summary: '执行写 SQL；需要显式确认数据库名',
    scopes: ['db:write'],
    risk: 'destructive',
    confirmTarget: (input: { sql: string; database?: string }) => input.database?.trim() || 'mysql',
    inputSchema: {
      type: 'object',
      properties: { sql: { type: 'string' }, database: { type: 'string' } },
      required: ['sql']
    },
    handler: (input: { sql: string; database?: string }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'db.queryWrite', database: input.database ?? '' }
      return runSql(input.sql, input.database ?? '')
    }
  },
  {
    name: 'db.dump',
    summary: '导出数据库到 SQL 文件（命令行必须给 path）',
    scopes: ['db:read'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        databases: { type: 'array', items: { type: 'string' }, description: '要导出的数据库' },
        path: { type: 'string', description: '目标 .sql 文件路径' }
      },
      required: ['databases']
    },
    handler: (input: { databases: string[]; path?: string }, ctx) => {
      if (!input.databases.length) throw invalidArgument('至少指定一个数据库')
      const path = ctx.source === 'cli' ? requirePath(input.path, '导出') : input.path
      if (ctx.dryRun) {
        return {
          dryRun: true,
          action: 'db.dump',
          databases: input.databases,
          path: path ?? '(GUI 选择)'
        }
      }
      const job = startJob({
        command: 'db.dump',
        meta: { databases: input.databases, path: path ?? '' },
        run: async ({ signal, progress }) => {
          progress({ message: '导出中…' })
          const file = await exportSql(input.databases, path, signal)
          progress({ message: '导出完成', percent: 100 })
          return { path: file }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'db.dump',
            args: input,
            ok: record.status === 'succeeded',
            canceled: record.status === 'canceled',
            durationMs: (record.finishedAt ?? Date.now()) - record.startedAt,
            error: record.error
          })
      })
      return { jobId: job.id, status: job.status }
    }
  },
  {
    name: 'db.import',
    summary: '把 SQL 文件导入数据库；需要确认数据库名',
    scopes: ['db:write'],
    risk: 'destructive',
    confirmTarget: (input: { database: string }) => input.database,
    inputSchema: {
      type: 'object',
      properties: {
        database: { type: 'string' },
        path: { type: 'string', description: '源 .sql 文件路径；GUI 可省略' }
      },
      required: ['database']
    },
    handler: (input: { database: string; path?: string }, ctx) => {
      if (!input.database) throw invalidArgument('缺少数据库名')
      const path = ctx.source === 'cli' ? requirePath(input.path, '导入') : input.path
      if (ctx.dryRun) {
        if (path && !existsSync(path)) throw invalidArgument(`SQL 文件不存在：${path}`)
        return { dryRun: true, action: 'db.import', database: input.database, path: path ?? '(GUI 选择)' }
      }
      if (path && !existsSync(path)) throw invalidArgument(`SQL 文件不存在：${path}`)
      if (!manager.isRunning('mysql') && !resolveActive('mysql')) {
        throw unavailable('MySQL 还没有安装任何版本')
      }
      const job = startJob({
        command: 'db.import',
        meta: { database: input.database, path: path ?? '' },
        run: async ({ signal, progress }) => {
          progress({ message: '导入中…' })
          const file = await importSql(input.database, path, signal)
          progress({ message: '导入完成', percent: 100 })
          return { path: file }
        },
        onFinish: (record) =>
          auditJobEvent({
            source: ctx.source,
            token: ctx.token,
            command: 'db.import',
            args: input,
            ok: record.status === 'succeeded',
            canceled: record.status === 'canceled',
            durationMs: (record.finishedAt ?? Date.now()) - record.startedAt,
            error: record.error
          })
      })
      return { jobId: job.id, status: job.status }
    }
  },
  {
    name: 'db.create',
    summary: '创建数据库（utf8mb4）',
    scopes: ['db:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name']
    },
    handler: async (input: { name: string }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'db.create', name: input.name }
      await createDatabase(input.name)
      return { created: input.name }
    }
  },
  {
    name: 'db.drop',
    summary: '删除数据库；需要显式确认库名',
    scopes: ['db:write'],
    risk: 'destructive',
    confirmTarget: (input: { name: string }) => input.name,
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name']
    },
    handler: async (input: { name: string }, ctx) => {
      if (!/^[A-Za-z0-9_$-]{1,64}$/.test(input.name)) throw invalidArgument('数据库名不合法')
      if (ctx.dryRun) return { dryRun: true, action: 'db.drop', name: input.name }
      await runSql(`DROP DATABASE ${input.name.replace(/`/g, '')}`, '')
      return { dropped: input.name }
    }
  },
  {
    name: 'db.accounts',
    summary: '列出 MySQL 账号',
    scopes: ['db:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => listAccounts()
  },
  {
    name: 'db.createAccount',
    summary: '创建账号并授权',
    scopes: ['db:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        user: { type: 'string' },
        host: { type: 'string' },
        password: { type: 'string' },
        database: { type: 'string' },
        readOnly: { type: 'boolean' }
      },
      required: ['user', 'host', 'password', 'database', 'readOnly']
    },
    handler: async (
      input: { user: string; host: string; password: string; database: string; readOnly: boolean },
      ctx
    ) => {
      if (ctx.dryRun) {
        return { dryRun: true, action: 'db.createAccount', user: input.user, host: input.host }
      }
      await createAccount(input)
      return { created: `${input.user}@${input.host}` }
    }
  },
  {
    name: 'db.dropAccount',
    summary: '删除 MySQL 账号；需要确认 user@host',
    scopes: ['db:write'],
    risk: 'destructive',
    confirmTarget: (input: { user: string; host: string }) => `${input.user}@${input.host}`,
    inputSchema: {
      type: 'object',
      properties: { user: { type: 'string' }, host: { type: 'string' } },
      required: ['user', 'host']
    },
    handler: async (input: { user: string; host: string }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'db.dropAccount', user: input.user, host: input.host }
      await dropAccount(input.user, input.host)
      return { dropped: `${input.user}@${input.host}` }
    }
  },
  {
    name: 'db.setRootPassword',
    summary: '修改 root 密码；需要确认 root',
    scopes: ['db:write'],
    risk: 'destructive',
    confirmTarget: () => 'root',
    inputSchema: {
      type: 'object',
      properties: {
        currentPassword: { type: 'string' },
        newPassword: { type: 'string' }
      },
      required: ['currentPassword', 'newPassword']
    },
    handler: async (input: { currentPassword: string; newPassword: string }, ctx) => {
      if (ctx.dryRun) return { dryRun: true, action: 'db.setRootPassword' }
      await setRootPassword(input.currentPassword, input.newPassword)
      return { updated: true }
    }
  },
  {
    name: 'db.logs',
    summary: '读取 MySQL 错误日志与慢查询日志',
    scopes: ['log:read'],
    risk: 'read',
    inputSchema: { type: 'object', properties: {} },
    handler: () => mysqlLogs()
  }
]
