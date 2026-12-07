import { readdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { genDir, logsDir, mysqlDataDir, redisDataDir, mongoDataDir, postgresDataDir } from '../paths'
import {
  getSettings,
  setActive,
  setLastRunning,
  setMongoPorts,
  setMysqlConfig,
  setMysqlPassword,
  setMysqlPorts,
  setPhpConfig,
  setPhpPorts,
  setPostgresPorts,
  clearPgConfig,
  setRedisConfig,
  setRedisPorts
} from '../store'
import { isInstalled, listInstalled, versionDir } from './runtime-manager'
import { manager } from './process-manager'
import { stopTasksUsingPhp } from './task-manager'
import { mongoConfPath, myIniPath, phpIniPath, redisConfPath, writeNginxConf } from './config-generator'
import type { RemoveVersionOptions, ServiceKind } from '../../shared/types'

function removeFile(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // 文件本来就不存在时忽略
  }
}

/** 删除生成的 php-<version>.ini 与补全时留下的备份 */
function removePhpGen(version: string): void {
  try {
    for (const name of readdirSync(genDir)) {
      if (name === `php-${version}.ini` || name.startsWith(`php-${version}.ini.bak-`)) {
        removeFile(join(genDir, name))
      }
    }
  } catch {
    // gen 目录不可读时以删除运行时目录为准
  }
}

/**
 * 卸载某个已安装版本：
 * - 先停止该版本的实例（Nginx 停整个服务），失败就不删文件；
 * - 删除 runtime/<kind>/<version>、生成配置与 MySQL / Redis 日志；
 * - 清理端口映射、PHP 参数 / MySQL 密码 / Redis 参数、lastRunning；默认版本被删时改选剩余最高版本；
 * - PHP 版本被站点引用时拒绝删除；MySQL / Redis 数据目录按选项决定是否一并删除。
 */
export async function removeVersion(
  kind: ServiceKind,
  version: string,
  options: RemoveVersionOptions = {}
): Promise<void> {
  if (!isInstalled(kind, version)) throw new Error(`${kind} ${version} 尚未安装`)

  const settings = getSettings()
  if (kind === 'php') {
    const usedBy = settings.sites.filter((site) => site.phpVersion === version).map((site) => site.name)
    if (usedBy.length) {
      throw new Error(`站点「${usedBy.join('、')}」仍在使用 PHP ${version}，请先改成其他版本`)
    }
    // 队列 / 正在执行的定时任务会占用 php.exe，先停掉再删目录
    await stopTasksUsingPhp(version)
  }

  if (kind === 'nginx') {
    if (manager.isRunning('nginx')) await manager.stop('nginx')
  } else if (manager.isVersionRunning(kind, version)) {
    await manager.stopVersion(kind, version)
  }

  rmSync(versionDir(kind, version), { recursive: true, force: true, maxRetries: 3 })

  if (kind === 'php') {
    removePhpGen(version)
    const ports = { ...settings.phpPorts }
    delete ports[version]
    setPhpPorts(ports)
    setPhpConfig(version, null)
  } else if (kind === 'mysql') {
    removeFile(myIniPath(version))
    removeFile(join(logsDir, `mysql-error-${version}.log`))
    removeFile(join(logsDir, `mysql-slow-${version}.log`))
    const ports = { ...settings.mysqlPorts }
    delete ports[version]
    setMysqlPorts(ports)
    setMysqlPassword(version, '')
    setMysqlConfig(version, null)
    if (options.deleteData) rmSync(mysqlDataDir(version), { recursive: true, force: true, maxRetries: 3 })
  } else if (kind === 'redis') {
    removeFile(redisConfPath(version))
    removeFile(join(logsDir, `redis-${version}.log`))
    const ports = { ...settings.redisPorts }
    delete ports[version]
    setRedisPorts(ports)
    setRedisConfig(version, null)
    if (options.deleteData) rmSync(redisDataDir(version), { recursive: true, force: true, maxRetries: 3 })
  } else if (kind === 'mongodb') {
    removeFile(mongoConfPath(version))
    removeFile(join(logsDir, `mongodb-${version}.log`))
    const ports = { ...settings.mongoPorts }
    delete ports[version]
    setMongoPorts(ports)
    if (options.deleteData) rmSync(mongoDataDir(version), { recursive: true, force: true, maxRetries: 3 })
  } else if (kind === 'postgresql') {
    removeFile(join(logsDir, `postgresql-${version}.log`))
    const ports = { ...settings.postgresPorts }
    delete ports[version]
    setPostgresPorts(ports)
    clearPgConfig(version)
    if (options.deleteData) rmSync(postgresDataDir(version), { recursive: true, force: true, maxRetries: 3 })
  }

  if (settings.active[kind] === version) {
    const remaining = listInstalled(kind)
    setActive(kind, remaining[remaining.length - 1] ?? '')
  }

  setLastRunning(manager.runningVersions())

  if (kind === 'php') {
    writeNginxConf()
    if (manager.isRunning('nginx')) await manager.restart('nginx')
  }
}
