import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const releaseDir = join(root, 'release')
const unpackedDir = join(releaseDir, 'win-unpacked')
const appExe = join(unpackedDir, 'DevDock.exe')

function resolveSevenZip() {
  const fallback = join(root, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe')
  try {
    const requireFromBuilder = createRequire(join(root, 'node_modules', 'electron-builder', 'package.json'))
    const pkgFile = requireFromBuilder.resolve('7zip-bin/package.json')
    const candidate = join(dirname(pkgFile), 'win', 'x64', '7za.exe')
    if (existsSync(candidate)) return candidate
  } catch {
    // 回退到项目根目录的 hoist 结果
  }
  return fallback
}

const sevenZip = resolveSevenZip()
const splash = join(root, 'build', 'splash.bmp')
const manifest = join(root, 'launcher', 'app.manifest')
const icon = join(root, 'build', 'icon.ico')
const sourceTemplate = join(root, 'launcher', 'Program.cs')
const buildDir = join(releaseDir, '.launcher')
const payload = join(buildDir, 'app.7z')
const source = join(buildDir, 'Program.generated.cs')
const output = join(releaseDir, `DevDock-${version}.exe`)

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (!existsSync(appExe)) fail(`找不到 ${appExe}，请先执行 electron-builder --win dir`)
if (!existsSync(sevenZip)) fail(`找不到 7za：${sevenZip}`)
if (!existsSync(splash)) fail(`找不到启动画面：${splash}`)
if (!existsSync(manifest)) fail(`找不到启动器 manifest：${manifest}`)

mkdirSync(buildDir, { recursive: true })
rmSync(payload, { force: true })
try {
  rmSync(output, { force: true })
} catch {
  fail(`无法覆盖 ${output}，请先关闭正在运行的 DevDock 后重试`)
}

console.log('打包运行文件...')
const pack = spawnSync(
  sevenZip,
  ['a', '-t7z', '-mx=9', '-ms=on', payload, '*'],
  { cwd: unpackedDir, stdio: 'inherit' }
)
if (pack.status !== 0) fail('7za 打包失败')

const payloadHash = createHash('sha256').update(readFileSync(payload)).digest('hex')
console.log(`运行文件：${(statSync(payload).size / 1024 / 1024).toFixed(1)} MB`)

const generated = readFileSync(sourceTemplate, 'utf8')
  .replaceAll('__VERSION__', version)
  .replaceAll('__PAYLOAD_HASH__', payloadHash)
writeFileSync(source, generated, 'utf8')

const frameworkRoot = join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET')
const cscCandidates = [
  join(frameworkRoot, 'Framework64', 'v4.0.30319', 'csc.exe'),
  join(frameworkRoot, 'Framework', 'v4.0.30319', 'csc.exe')
]
const csc = cscCandidates.find((file) => existsSync(file))
if (!csc) fail('找不到 .NET Framework 4.x 的 csc.exe，无法编译启动器')

console.log('编译启动器...')
const compiled = spawnSync(
  csc,
  [
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    `/out:${output}`,
    `/win32icon:${icon}`,
    `/win32manifest:${manifest}`,
    '/reference:System.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    `/resource:${sevenZip},DevDock.Launcher.7za.exe`,
    `/resource:${payload},DevDock.Launcher.app.7z`,
    `/resource:${splash},DevDock.Launcher.splash.bmp`,
    source
  ],
  { cwd: root, stdio: 'inherit' }
)
if (compiled.status !== 0) fail('启动器编译失败')

rmSync(buildDir, { recursive: true, force: true })
console.log(`已生成 ${output}（${(statSync(output).size / 1024 / 1024).toFixed(1)} MB）`)
