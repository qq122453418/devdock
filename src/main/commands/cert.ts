import { certState, installMkcert, trustMkcertCa } from '../services/mkcert'
import { reissueSiteCertificates } from '../services/site-manager'
import type { CommandDefinition } from './types'

const EMPTY_SCHEMA = { type: 'object' as const, properties: {} }

export const certCommands: CommandDefinition<any, any>[] = [
  {
    name: 'cert.state',
    summary: '查看本地 HTTPS 证书状态：mkcert 是否安装、根证书是否生成、是否已写入系统信任存储',
    scopes: ['env:read'],
    risk: 'read',
    inputSchema: EMPTY_SCHEMA,
    handler: () => certState()
  },
  {
    name: 'cert.install',
    summary: '下载 mkcert.exe 到 bin/mkcert（约 5MB）；已存在时直接返回状态',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: EMPTY_SCHEMA,
    handler: () => installMkcert()
  },
  {
    name: 'cert.trust',
    summary: '把 DevDock 的 mkcert 根证书写入 Windows 受信任根证书存储；会弹出 UAC，需要用户确认',
    scopes: ['env:write'],
    risk: 'system',
    inputSchema: EMPTY_SCHEMA,
    handler: () => trustMkcertCa()
  },
  {
    name: 'cert.reissue',
    summary: '删除并重新签发所有启用 HTTPS 的站点证书，然后按需重启 Nginx',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: EMPTY_SCHEMA,
    handler: () => reissueSiteCertificates()
  }
]
