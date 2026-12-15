import { registerCommands } from './registry'
import { systemCommands } from './system'
import { serviceCommands } from './service'
import { versionCommands } from './version'
import { siteCommands } from './site'
import { taskCommands } from './task'
import { globalTaskCommands } from './global-task'
import { scriptCommands } from './script'
import { dbCommands } from './db'
import { logCommands } from './log'
import { configCommands } from './config'
import { envCommands } from './env'
import { jobCommands } from './job'
import { apiCommands } from './api'
import { mockCommands } from './mock'
import { nodeCommands } from './node'
import { portCommands } from './port'
import { certCommands } from './cert'
import { mailpitCommands } from './mailpit'

let registered = false

/** 命令注册表只初始化一次；控制服务启动前调用 */
export function registerAllCommands(): void {
  if (registered) return
  registered = true
  registerCommands([
    ...systemCommands,
    ...serviceCommands,
    ...versionCommands,
    ...siteCommands,
    ...taskCommands,
    ...globalTaskCommands,
    ...scriptCommands,
    ...dbCommands,
    ...logCommands,
    ...configCommands,
    ...envCommands,
    ...jobCommands,
    ...apiCommands,
    ...mockCommands,
    ...nodeCommands,
    ...portCommands,
    ...certCommands,
    ...mailpitCommands
  ])
}

export { dispatch, listCommandInfo } from './registry'
