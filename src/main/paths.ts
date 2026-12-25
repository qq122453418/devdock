import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync, existsSync, writeFileSync } from 'node:fs'

/** 默认根目录放在 AppData 下，避免中文/空格路径导致 nginx、mysqld 启动失败 */
const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')

/**
 * 便携 / U 盘版：electron-builder 的 portable 启动器会设置 PORTABLE_EXECUTABLE_DIR，
 * 此时把数据放在 exe 同级的 DevDock-Data，随盘携带；DEVDOCK_HOME 优先级最高。
 */
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR?.trim()
export const portable = Boolean(portableDir)
export const homeDir =
  process.env.DEVDOCK_HOME?.trim() ||
  (portableDir ? join(portableDir, 'DevDock-Data') : join(appData, 'DevDock'))
export const runtimeDir = join(homeDir, 'runtime')
/** Node.js 版本目录：runtime/node/<version> */
export const nodeRuntimeDir = join(runtimeDir, 'node')
export const wwwDir = join(homeDir, 'www')
export const logsDir = join(homeDir, 'logs')
export const configDir = join(homeDir, 'config')
export const genDir = join(configDir, 'gen')
export const dataDir = join(homeDir, 'data')
/** 站点任务运行数据：队列 pid 文件 */
export const tasksDataDir = join(dataDir, 'tasks')
/** 接口调试：集合 / 环境 / 历史 / Cookie */
export const apiClientDir = join(dataDir, 'api-client')
/** 站点任务日志：logs/site-tasks/<taskId>.log */
export const siteTasksLogDir = join(logsDir, 'site-tasks')
/** 全局任务日志：logs/global-tasks/<taskId>.log */
export const globalTasksLogDir = join(logsDir, 'global-tasks')
export const mysqlDataRoot = join(dataDir, 'mysql')
/** MySQL datadir 按版本隔离，避免不同大版本共用数据目录 */
export function mysqlDataDir(version: string): string {
  return join(mysqlDataRoot, version)
}
export const redisDataRoot = join(dataDir, 'redis')
/** Redis 数据目录按版本隔离：dump.rdb */
export function redisDataDir(version: string): string {
  return join(redisDataRoot, version)
}
export const mongoDataRoot = join(dataDir, 'mongodb')
/** MongoDB 数据目录按版本隔离：mongod 的 dbPath */
export function mongoDataDir(version: string): string {
  return join(mongoDataRoot, version)
}
export const postgresDataRoot = join(dataDir, 'postgresql')
/** PostgreSQL 数据目录按版本隔离：initdb 的 -D */
export function postgresDataDir(version: string): string {
  return join(postgresDataRoot, version)
}
export const tmpDir = join(homeDir, '.tmp')
export const settingsFile = join(configDir, 'settings.json')
/** 本地控制服务：端口 + token + pid；CLI / MCP 启动时读取 */
export const controlFile = join(configDir, 'control.json')
/** GUI 发放的 AI 接入 token：只保存哈希与元数据 */
export const controlTokensFile = join(configDir, 'control-tokens.json')
/** 内置 AI 助手的模型端点与密钥（0600，读取不回显明文） */
export const aiAgentConfigFile = join(configDir, 'ai-agent.json')

const DEFAULT_INDEX_PHP = `<?php
echo '<h1>DevDock 已就绪</h1>';
echo '<p>PHP ' . PHP_VERSION . ' / ' . PHP_SAPI . '</p>';
echo '<p>Server: ' . ($_SERVER['SERVER_SOFTWARE'] ?? 'cli') . '</p>';
echo '<p>Root: ' . __DIR__ . '</p>';
`

export function initDirs(): void {
  for (const dir of [
    homeDir,
    runtimeDir,
    wwwDir,
    logsDir,
    configDir,
    genDir,
    dataDir,
    tasksDataDir,
    apiClientDir,
    siteTasksLogDir,
    globalTasksLogDir,
    mysqlDataRoot,
    redisDataRoot,
    mongoDataRoot,
    postgresDataRoot,
    tmpDir
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  const indexPath = join(wwwDir, 'index.php')
  if (!existsSync(indexPath)) writeFileSync(indexPath, DEFAULT_INDEX_PHP, 'utf8')
}

/** 统一使用正斜杠，方便写进 nginx / my.ini 配置 */
export function slash(p: string): string {
  return p.replace(/\\/g, '/')
}