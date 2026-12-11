import { app, BrowserWindow, dialog, Menu, shell, Tray } from 'electron'
import { join } from 'node:path'
import { homeDir, initDirs } from './paths'
import { registerIpc } from './ipc'
import { registerAllCommands } from './commands'
import { startControlServer, stopControlServer } from './services/control-server'
import { stopMockServer } from './services/mock-server'
import { cancelAllJobs } from './services/jobs'
import { manager } from './services/process-manager'
import { ensurePhpPorts } from './services/php-ports'
import { ensureMysqlPorts } from './services/mysql-ports'
import { ensureRedisPorts } from './services/redis-ports'
import { syncGlobalCommands } from './services/env-path'
import { syncAutoStart } from './services/autostart'
import { stopAllSyncs } from './services/sync-manager'
import { stopMailpitSync } from './services/mailpit'
import {
  cleanupStaleQueues,
  startAutoTasks,
  startScheduler,
  stopAllTasks,
  stopScheduler
} from './services/task-manager'
import { isInstalled, resolveActive } from './services/runtime-manager'
import { getSettings, setLastRunning, setNotice, setWindowBounds } from './store'
import type { ServiceKind } from '../shared/types'

const ALL_KINDS: ServiceKind[] = ['nginx', 'php', 'mysql', 'redis', 'mongodb']

/** CLI / MCP 通过 --background 拉起应用时不抢焦点，只留托盘与本地控制服务 */
const backgroundMode = process.argv.includes('--background')

app.setAppUserModelId('com.devdock.app')

/** 把 Electron 自身的缓存/单实例锁收纳进 DevDock 目录，避免与系统默认 userData 冲突 */
app.setPath('userData', join(homeDir, 'app'))

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let resizeTimer: ReturnType<typeof setTimeout> | undefined

function createWindow(): void {
  const saved = getSettings().window
  mainWindow = new BrowserWindow({
    width: saved?.width ?? 1180,
    height: saved?.height ?? 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#101318',
    title: 'DevDock',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    if (!backgroundMode) mainWindow?.show()
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.on('close', (event) => {
    if (!quitting && getSettings().preferences.closeToTray) {
      event.preventDefault()
      mainWindow?.hide()
    }
  })
  // 尺寸记忆：去抖后写入 settings，最大化/最小化时不记录
  mainWindow.on('resize', () => {
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => {
      if (!mainWindow || mainWindow.isMinimized() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return
      const [width, height] = mainWindow.getSize()
      try {
        setWindowBounds(width, height)
      } catch {
        // 写盘失败不影响窗口使用
      }
    }, 400)
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function showMainWindow(): void {
  if (!mainWindow) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function trayImagePath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'tray.png')
    : join(__dirname, '../../build/tray.png')
}

async function startAllServices(): Promise<void> {
  await manager.startAll()
  startAutoTasks()
  setLastRunning(manager.runningVersions())
}

/** 自启动：恢复上次退出前运行的版本；没有记录时回退到默认启动 */
async function startAutoServices(): Promise<void> {
  const { autoStartServices } = getSettings().preferences
  const lastRunning = getSettings().lastRunning
  const failed: string[] = []
  for (const kind of ALL_KINDS) {
    if (!autoStartServices[kind]) continue
    const recorded = lastRunning[kind]
    try {
      if (recorded === undefined) {
        // 旧版本升级或首次启用：沿用原来的默认启动逻辑
        if (!resolveActive(kind)) continue
        if (kind !== 'php' && manager.isRunning(kind)) continue
        await manager.start(kind)
        continue
      }
      const versions = recorded.filter((version) => isInstalled(kind, version))
      if (kind === 'nginx') {
        if (versions.length && !manager.isRunning('nginx')) await manager.start('nginx')
        continue
      }
      for (const version of versions) {
        if (manager.isVersionRunning(kind, version)) continue
        try {
          await manager.startVersion(kind, version)
        } catch (error) {
          failed.push(`${kind} ${version}：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) {
      failed.push(`${kind}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (failed.length) setNotice(`服务自启动失败：${failed.join('；')}`)
}

function createTray(): void {
  try {
    tray = new Tray(trayImagePath())
  } catch {
    // 图标缺失时不影响主窗口使用
    return
  }
  tray.setToolTip('DevDock')
  const menu = Menu.buildFromTemplate([
    { label: '显示 DevDock', click: showMainWindow },
    { type: 'separator' },
    { label: '启动全部服务', click: () => void startAllServices() },
    {
      label: '停止全部服务',
      click: () => {
        void stopAllTasks()
          .then(() => manager.stopAll())
          .then(() => {
            stopMailpitSync()
            setLastRunning(manager.runningVersions())
          })
      }
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() }
  ])
  tray.setContextMenu(menu)
  tray.on('click', showMainWindow)
}

/**
 * 单实例锁：已有实例在运行时本进程直接退出，由已有实例收到 second-instance 并聚焦窗口。
 */
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)

  app.whenReady().then(async () => {
    try {
      initDirs()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox(
        'DevDock 初始化失败',
        `无法创建或写入环境目录：\n${homeDir}\n\n${reason}\n\n请检查该目录的访问权限，或设置环境变量 DEVDOCK_HOME 指向其他可写的 ASCII 路径后重试。`
      )
      app.exit(1)
      return
    }
    registerAllCommands()
    registerIpc()
    try {
      await startControlServer()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      setNotice(`本地控制服务启动失败：${reason}`)
    }
    if (/[^\x00-\x7F]/.test(homeDir)) {
      setNotice(`环境目录包含非 ASCII 字符（${homeDir}），Nginx / MySQL 可能无法启动；建议把 DevDock-Data 放到纯英文路径`)
    }
    await manager.adoptExisting().catch(() => undefined)
    await cleanupStaleQueues().catch(() => undefined)
    // 先补齐版本端口映射，主界面版本列表才能直接显示每个版本的端口
    await ensurePhpPorts().catch(() => undefined)
    await ensureMysqlPorts().catch(() => undefined)
    await ensureRedisPorts().catch(() => undefined)
    startScheduler()
    // 开机自启改为计划任务；升级用户在这里把旧 Run 项迁移过来
    void syncAutoStart(getSettings().preferences.autoStart).catch((error) => {
      const reason = error instanceof Error ? error.message : String(error)
      setNotice(`开机自启同步失败：${reason}`)
    })
    createWindow()
    createTray()
    void syncGlobalCommands()
    void startAutoServices()
    startAutoTasks()
  })

  /** 退出前确保子进程全部回收，避免残留 nginx / mysqld */
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    // 先记下当前仍在运行的版本，再回收进程；退出时的 stopAll 不覆盖这份记录
    setLastRunning(manager.runningVersions())
    stopControlServer()
    stopMockServer()
    cancelAllJobs()
    stopAllSyncs()
    stopScheduler()
    stopMailpitSync()
    void stopAllTasks().finally(() => {
      manager.stopAll().finally(() => app.quit())
    })
  })

  app.on('will-quit', () => {
    tray?.destroy()
    tray = null
  })

  app.on('window-all-closed', () => {
    app.quit()
  })
}