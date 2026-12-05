<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type * as Monaco from 'monaco-editor'

const props = withDefaults(
  defineProps<{
    modelValue: string
    language?: string
    height?: string
    readOnly?: boolean
    minimap?: boolean
    ariaLabel?: string
  }>(),
  {
    language: 'plaintext',
    height: '180px',
    readOnly: false,
    minimap: false,
    ariaLabel: '代码编辑器'
  }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void
}>()

const host = ref<HTMLElement | null>(null)
const loading = ref(true)
const loadError = ref('')
let editor: Monaco.editor.IStandaloneCodeEditor | null = null
let applyingExternal = false
let disposed = false

onMounted(async () => {
  try {
    const { setupMonaco } = await import('../monaco/setup')
    if (disposed || !host.value) return
    const monaco = setupMonaco()
    editor = monaco.editor.create(host.value, {
      value: props.modelValue,
      language: props.language,
      theme: document.documentElement.dataset.theme === 'light' ? 'devdock-light' : 'devdock-dark',
      automaticLayout: true,
      minimap: { enabled: props.minimap },
      fontSize: 12,
      lineHeight: 19,
      lineNumbers: 'on',
      lineNumbersMinChars: 3,
      glyphMargin: false,
      folding: false,
      wordWrap: 'on',
      scrollBeyondLastLine: false,
      readOnly: props.readOnly,
      // 关闭 EditContext，使用常规 textarea，兼容 Electron 与输入法
      editContext: false,
      tabSize: 2,
      renderWhitespace: 'selection',
      padding: { top: 8, bottom: 8 },
      scrollbar: {
        verticalScrollbarSize: 8,
        horizontalScrollbarSize: 8,
        alwaysConsumeMouseWheel: false
      },
      quickSuggestions: { other: true, comments: false, strings: true },
      suggestOnTriggerCharacters: true,
      fixedOverflowWidgets: true,
      ariaLabel: props.ariaLabel
    })
    editor.onDidChangeModelContent(() => {
      if (applyingExternal) return
      emit('update:modelValue', editor?.getValue() ?? '')
    })
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
})

watch(
  () => props.modelValue,
  (value) => {
    if (!editor) return
    if (editor.getValue() === value) return
    const position = editor.getPosition()
    applyingExternal = true
    editor.setValue(value)
    if (position) editor.setPosition(position)
    applyingExternal = false
  }
)

watch(
  () => props.language,
  (language) => {
    const model = editor?.getModel()
    if (!model) return
    void import('../monaco/setup').then(({ setupMonaco }) => {
      setupMonaco().editor.setModelLanguage(model, language)
    })
  }
)

watch(
  () => props.readOnly,
  (readOnly) => editor?.updateOptions({ readOnly })
)

onBeforeUnmount(() => {
  disposed = true
  const model = editor?.getModel()
  editor?.dispose()
  model?.dispose()
  editor = null
})
</script>

<template>
  <div class="code-editor" :style="{ height }">
    <div v-if="loading" class="code-editor-loading">
      <span v-if="!loadError" class="spinner" />
      <span>{{ loadError ? `编辑器加载失败：${loadError}` : '编辑器加载中…' }}</span>
    </div>
    <div ref="host" class="code-editor-host" :class="{ hidden: loading }" />
  </div>
</template>

<style scoped>
.code-editor {
  position: relative;
  width: 100%;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--code-bg);
}

.code-editor-host {
  width: 100%;
  height: 100%;
}

.code-editor-host.hidden {
  visibility: hidden;
}

.code-editor-loading {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--code-bg);
  color: var(--muted);
  font-size: 12px;
}

.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--line);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: code-editor-spin 0.8s linear infinite;
}

@keyframes code-editor-spin {
  to {
    transform: rotate(360deg);
  }
}

.code-editor :deep(.monaco-editor),
.code-editor :deep(.monaco-editor .margin) {
  background: transparent;
}

.code-editor :deep(.monaco-editor .scroll-decoration) {
  box-shadow: none;
}
</style>
