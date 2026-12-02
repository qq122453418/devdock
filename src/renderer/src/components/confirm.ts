import { ref } from 'vue'

export interface ConfirmOptions {
  title?: string
  okText?: string
  cancelText?: string
  /** 危险操作：确定按钮用红色 */
  danger?: boolean
}

interface ConfirmState extends ConfirmOptions {
  message: string
  resolve: (ok: boolean) => void
}

/** 全局唯一的确认框状态；由 App.vue 挂载的 ConfirmDialog 渲染 */
export const confirmState = ref<ConfirmState | null>(null)

/**
 * 应用内确认框。不要用 window.confirm：Electron 的原生确认框关闭后
 * 偶尔收不到鼠标事件，导致表单输入框点不进去。
 */
export function askConfirm(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  confirmState.value?.resolve(false)
  return new Promise((resolve) => {
    confirmState.value = { message, ...options, resolve }
  })
}

export function answerConfirm(ok: boolean): void {
  const current = confirmState.value
  confirmState.value = null
  current?.resolve(ok)
}
