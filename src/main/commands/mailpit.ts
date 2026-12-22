import { installMailpit, mailpitState, startMailpit, stopMailpit, uninstallMailpit } from '../services/mailpit'
import { setMailpitPorts } from '../store'
import type { CommandDefinition } from './types'

const EMPTY_SCHEMA = { type: 'object' as const, properties: {} }

export const mailpitCommands: CommandDefinition<any, any>[] = [
  {
    name: 'mailpit.state',
    summary: '查看本地邮件服务 Mailpit 的安装与运行状态、SMTP / Web 端口',
    scopes: ['env:read'],
    risk: 'read',
    inputSchema: EMPTY_SCHEMA,
    handler: () => mailpitState()
  },
  {
    name: 'mailpit.install',
    summary: '下载并解压 Mailpit（GitHub Releases，约 10MB）到 bin/mailpit',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: EMPTY_SCHEMA,
    handler: () => installMailpit()
  },
  {
    name: 'mailpit.uninstall',
    summary: '卸载 Mailpit：停止进程并删除 bin/mailpit；SMTP / Web 端口设置保留',
    scopes: ['env:write'],
    risk: 'destructive',
    confirmTarget: () => 'Mailpit',
    inputSchema: EMPTY_SCHEMA,
    handler: () => uninstallMailpit()
  },
  {
    name: 'mailpit.start',
    summary: '启动 Mailpit；SMTP 与 Web 端口被占用时报错，不回退随机端口',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: EMPTY_SCHEMA,
    handler: () => startMailpit()
  },
  {
    name: 'mailpit.stop',
    summary: '停止 Mailpit 并释放端口',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: EMPTY_SCHEMA,
    handler: () => stopMailpit()
  },
  {
    name: 'mailpit.setPorts',
    summary: '修改 Mailpit 的 SMTP / Web 端口；运行中需先停止',
    scopes: ['env:write'],
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        smtpPort: { type: 'integer', description: 'SMTP 端口，默认 1025', minimum: 1, maximum: 65535 },
        uiPort: { type: 'integer', description: 'Web 端口，默认 8025', minimum: 1, maximum: 65535 }
      },
      required: ['smtpPort', 'uiPort']
    },
    handler: (input: { smtpPort: number; uiPort: number }) => {
      if (input.smtpPort === input.uiPort) throw new Error('SMTP 端口与 Web 端口不能相同')
      if (mailpitState().running) throw new Error('Mailpit 正在运行，请先停止再修改端口')
      setMailpitPorts({ smtpPort: input.smtpPort, uiPort: input.uiPort })
      return mailpitState()
    }
  }
]
