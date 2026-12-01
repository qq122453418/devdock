import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { compareVersions } from './runtime-manager'

/**
 * MySQL 5.6 官方 Windows 包依赖 VC++ 2010 x64 运行库，缺失时 mysqld 会直接以
 * 0xC0000135 退出，只剩一句无法定位的「执行失败」，所以启动前先给出明确提示。
 */
export function assertMysqlRuntime(version: string): void {
  if (compareVersions(version, '5.7.0') >= 0) return
  const system32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const missing = ['msvcr100.dll', 'msvcp100.dll'].filter((name) => !existsSync(join(system32, name)))
  if (missing.length) {
    throw new Error(
      `MySQL ${version} 需要微软 VC++ 2010 x64 运行库（缺少 ${missing.join('、')}），请安装 vcredist_x64 2010 后重试`
    )
  }
}
