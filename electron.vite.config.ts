import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'

// 统一成磁盘真实大小写路径；从小写盘符（d:\...）启动构建时，否则同一模块会以 d:\ 与 D:\ 两个 ID 被打包两份，导致 process-manager 等单例失效
const root = realpathSync.native(__dirname)

/** 防止同一模块因路径大小写不一致被打包成两份 */
function forbidCaseDuplicateModules(): Plugin {
  return {
    name: 'devdock-forbid-case-duplicate-modules',
    generateBundle() {
      const seen = new Map<string, string>()
      for (const id of this.getModuleIds()) {
        if (!id || id.startsWith('\0')) continue
        const normalized = id.toLowerCase()
        const existing = seen.get(normalized)
        if (existing && existing !== id) {
          this.error(`检测到同一模块以不同大小写路径重复打包：\n${existing}\n${id}`)
        }
        seen.set(normalized, id)
      }
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), forbidCaseDuplicateModules()],
    build: {
      rollupOptions: {
        input: { index: resolve(root, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin(), forbidCaseDuplicateModules()],
    build: {
      rollupOptions: {
        input: { index: resolve(root, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    root: resolve(root, 'src/renderer'),
    build: {
      rollupOptions: {
        input: { index: resolve(root, 'src/renderer/index.html') }
      }
    },
    plugins: [vue()]
  }
})