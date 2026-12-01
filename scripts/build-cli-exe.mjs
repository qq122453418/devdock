import { build } from 'esbuild'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const bundle = resolve(root, 'out/cli/devdock.cjs')
const blob = resolve(root, 'out/cli/devdock.blob')
const seaConfig = resolve(root, 'out/cli/sea-config.json')
const target = resolve(root, 'release/cli/devdock.exe')

function run(exe, args) {
  const result = spawnSync(exe, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`${exe} ${args.join(' ')} 失败（退出码 ${result.status ?? '-'}）`)
  }
}

await build({
  entryPoints: [resolve(root, 'src/cli/index.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: false,
  logLevel: 'info'
})

writeFileSync(
  seaConfig,
  `${JSON.stringify(
    {
      main: bundle,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false
    },
    null,
    2
  )}\n`,
  'utf8'
)

run(process.execPath, ['--experimental-sea-config', seaConfig])

mkdirSync(dirname(target), { recursive: true })
copyFileSync(process.execPath, target)

const postjectDir = resolve(root, 'node_modules/postject')
const postject = JSON.parse(readFileSync(join(postjectDir, 'package.json'), 'utf8'))
const bin = typeof postject.bin === 'string' ? postject.bin : postject.bin?.postject
if (!bin) throw new Error('postject 缺少 CLI 入口，请重新安装 postject')
run(process.execPath, [
  join(postjectDir, bin),
  target,
  'NODE_SEA_BLOB',
  blob,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'
])

console.log(`CLI exe 已生成：${target}`)
