import { existsSync, mkdirSync } from 'node:fs'
import { shell } from 'electron'
import { redisDataDir } from '../paths'
import { getRedisConfig, getSettings, normalizeRedisConfig, setRedisConfig } from '../store'
import { redisConfPath, writeRedisConf } from './config-generator'
import { isInstalled } from './runtime-manager'
import type { RedisConfigState } from '../../shared/types'

const REDIS_VERSION = /^\d+\.\d+\.\d+$/

export function redisConfigState(version: string): RedisConfigState {
  const installed = Boolean(version) && isInstalled('redis', version)
  const own = version ? getSettings().redisConfigs[version] : undefined
  const settings = getSettings()
  return {
    version,
    effectiveFrom: own ? 'version' : 'default',
    config: normalizeRedisConfig(getRedisConfig(version)),
    confPath: version ? redisConfPath(version) : '',
    installed,
    port: settings.redisPorts[version] ?? settings.ports.redis
  }
}

/**
 * 保存某个 Redis 版本的参数：写设置，并立即重写该版本的 redis.conf。
 * Redis 每次启动都会按受管项重写配置，保存后需重启该版本生效。
 */
export function saveRedisConfig(version: string, raw: unknown): RedisConfigState {
  if (!REDIS_VERSION.test(version)) throw new Error('Redis 版本不合法')
  const config = normalizeRedisConfig(raw)
  setRedisConfig(version, config)
  if (isInstalled('redis', version)) writeRedisConf(version)
  return redisConfigState(version)
}

/** 在系统默认编辑器里打开 redis-<version>.conf；不存在时按当前配置生成 */
export async function openRedisConf(version: string): Promise<void> {
  if (!REDIS_VERSION.test(version)) throw new Error('Redis 版本不合法')
  const path = redisConfPath(version)
  if (!existsSync(path)) writeRedisConf(version)
  const error = await shell.openPath(path)
  if (error) throw new Error(`打开 redis.conf 失败：${error}`)
}

/** 打开该版本的数据目录（dump.rdb）；目录不存在时先创建 */
export async function openRedisData(version: string): Promise<void> {
  if (!REDIS_VERSION.test(version)) throw new Error('Redis 版本不合法')
  const dir = redisDataDir(version)
  mkdirSync(dir, { recursive: true })
  const error = await shell.openPath(dir)
  if (error) throw new Error(`打开 Redis 数据目录失败：${error}`)
}
