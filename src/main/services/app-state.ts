import { getSettings, setLastRunning } from '../store'
import { homeDir, logsDir, runtimeDir, wwwDir } from '../paths'
import { manager } from './process-manager'
import { writeNginxConf } from './config-generator'
import { ensurePhpPorts } from './php-ports'
import { ensureMysqlPorts } from './mysql-ports'
import { ensureRedisPorts } from './redis-ports'
import { ensureMongoPorts } from './mongo-ports'
import { ensurePostgresPorts } from './postgres-ports'
import { syncGlobalCommands } from './env-path'
import { catalogFetchedAt, catalogOf, listInstalled, resolveActive } from './runtime-manager'
import type { AppState, ServiceKind } from '../../shared/types'

/** 主界面 / system.status 共用的完整状态快照 */
export async function buildState(): Promise<AppState> {
  const { ports, phpPorts, mysqlPorts, redisPorts, mongoPorts, postgresPorts } = getSettings()
  return {
    homeDir,
    runtimeDir,
    wwwDir,
    logsDir,
    ports,
    phpPorts: { ...phpPorts },
    mysqlPorts: { ...mysqlPorts },
    redisPorts: { ...redisPorts },
    mongoPorts: { ...mongoPorts },
    postgresPorts: { ...postgresPorts },
    active: {
      nginx: resolveActive('nginx'),
      php: resolveActive('php'),
      mysql: resolveActive('mysql'),
      redis: resolveActive('redis'),
      mongodb: resolveActive('mongodb'),
      postgresql: resolveActive('postgresql')
    },
    services: await manager.getStatuses(),
    installed: {
      nginx: listInstalled('nginx'),
      php: listInstalled('php'),
      mysql: listInstalled('mysql'),
      redis: listInstalled('redis'),
      mongodb: listInstalled('mongodb'),
      postgresql: listInstalled('postgresql')
    },
    catalog: {
      nginx: catalogOf('nginx'),
      php: catalogOf('php'),
      mysql: catalogOf('mysql'),
      redis: catalogOf('redis'),
      mongodb: catalogOf('mongodb'),
      postgresql: catalogOf('postgresql')
    },
    catalogFetchedAt: {
      nginx: catalogFetchedAt('nginx'),
      php: catalogFetchedAt('php'),
      mysql: catalogFetchedAt('mysql'),
      redis: catalogFetchedAt('redis'),
      mongodb: catalogFetchedAt('mongodb'),
      postgresql: catalogFetchedAt('postgresql')
    }
  }
}

/** 记录当前运行中的版本，下次启动按此恢复；退出时的 stopAll 不经过这里 */
export function rememberRunning(): void {
  setLastRunning(manager.runningVersions())
}

/** 安装 / 切换版本后，同步端口映射与 Nginx 配置 */
export async function refreshAfterInstall(kind: ServiceKind): Promise<void> {
  if (kind === 'mysql') {
    await ensureMysqlPorts()
    await syncGlobalCommands().catch(() => undefined)
    return
  }
  if (kind === 'redis') {
    await ensureRedisPorts()
    return
  }
  if (kind === 'mongodb') {
    await ensureMongoPorts()
    return
  }
  if (kind === 'postgresql') {
    await ensurePostgresPorts()
    return
  }
  if (kind !== 'php') return
  await ensurePhpPorts()
  writeNginxConf()
  await manager.syncPhp().catch(() => undefined)
  if (manager.isRunning('nginx')) await manager.restart('nginx')
  await syncGlobalCommands().catch(() => undefined)
  rememberRunning()
}
