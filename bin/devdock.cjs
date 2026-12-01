#!/usr/bin/env node
const { existsSync } = require('node:fs')
const { join } = require('node:path')

const entry = join(__dirname, '..', 'out', 'cli', 'devdock.cjs')
if (!existsSync(entry)) {
  console.error('CLI 尚未构建，请先在项目根目录运行 npm run build:cli')
  process.exit(1)
}
require(entry)
