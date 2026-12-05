import * as monaco from 'monaco-editor'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import JsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import TsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'

const API_DTS = `
declare namespace DevDock {
  interface KeyValuePair {
    name: string
    value: string
  }

  interface Request {
    method: string
    url: string
    /** 当前请求头（小写或原始大小写均可，写入时按名称匹配） */
    headers: Record<string, string>
    body: string
    setUrl(url: string): void
    setHeader(name: string, value: string): void
    removeHeader(name: string): void
    setBody(body: string): void
  }

  interface Cookie {
    domain: string
    name: string
    value: string
    path: string
    httpOnly: boolean
    secure: boolean
    sameSite?: string
  }

  interface Response {
    status: number
    statusText: string
    headers: Record<string, string>
    cookies: Cookie[]
    /** 响应体文本 */
    text(): string
    /** 解析 JSON；响应不是 JSON 时会抛错 */
    json(): any
  }

  interface Vars {
    get(name: string): string
    set(name: string, value: unknown): void
    unset(name: string): void
    all(): Record<string, string>
  }
}

/** 当前请求；前置脚本里可以修改 */
declare const request: DevDock.Request
/** 响应；仅后置脚本中可用 */
declare const response: DevDock.Response
/** 本次发送 / 运行共享的变量 */
declare const vars: DevDock.Vars
/** 记录一条断言结果，不会中断脚本 */
declare function assert(condition: unknown, message?: string): void
`

let initialized = false
let themeObserver: MutationObserver | null = null

function currentTheme(): string {
  return document.documentElement.dataset.theme === 'light' ? 'devdock-light' : 'devdock-dark'
}

function applyTheme(): void {
  monaco.editor.setTheme(currentTheme())
}

function defineThemes(): void {
  monaco.editor.defineTheme('devdock-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#0d1117',
      'editorGutter.background': '#0d1117',
      'editor.lineHighlightBackground': '#161a21',
      'editorLineNumber.foreground': '#5f6b7c',
      'editorLineNumber.activeForeground': '#a9b6c8',
      'editor.selectionBackground': '#264f78',
      'editorCursor.foreground': '#3ddc97',
      'editorWidget.background': '#161a21',
      'editorWidget.border': '#262d38'
    }
  })
  monaco.editor.defineTheme('devdock-light', {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#f6f8fa',
      'editorGutter.background': '#f6f8fa',
      'editor.lineHighlightBackground': '#eef2f7',
      'editorLineNumber.foreground': '#8a94a2',
      'editorLineNumber.activeForeground': '#3a4553',
      'editor.selectionBackground': '#b6d7ff',
      'editorCursor.foreground': '#16a06a',
      'editorWidget.background': '#ffffff',
      'editorWidget.border': '#dfe4ec'
    }
  })
}

/** 在创建编辑器前调用一次；同时也是所有 CodeEditor 的 monaco 入口 */
export function setupMonaco(): typeof monaco {
  if (initialized) return monaco
  initialized = true

  ;(self as unknown as {
    MonacoEnvironment: { getWorker: (moduleId: string, label: string) => Worker }
  }).MonacoEnvironment = {
    getWorker(_moduleId: string, label: string) {
      if (label === 'json') return new JsonWorker()
      if (label === 'typescript' || label === 'javascript') return new TsWorker()
      return new EditorWorker()
    }
  }

  defineThemes()
  applyTheme()

  monaco.typescript.javascriptDefaults.setCompilerOptions({
    target: monaco.typescript.ScriptTarget.ES2020,
    allowNonTsExtensions: true,
    allowJs: true,
    checkJs: false,
    noLib: false,
    lib: ['es2020'],
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs
  })
  monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSyntaxValidation: false,
    noSemanticValidation: false
  })
  monaco.typescript.javascriptDefaults.addExtraLib(API_DTS, 'devdock-api.d.ts')

  monaco.json.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: false,
    enableSchemaRequest: false,
    schemas: []
  })

  themeObserver?.disconnect()
  themeObserver = new MutationObserver(() => applyTheme())
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  })

  return monaco
}
