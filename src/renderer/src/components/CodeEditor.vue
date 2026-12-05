<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type * as Monaco from 'monaco-editor'
import { setupMonaco } from '../monaco/setup'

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
let editor: Monaco.editor.IStandaloneCodeEditor | null = null
let applyingExternal = false

onMounted(() => {
  const monaco = setupMonaco()
  if (!host.value) return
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
    if (model) setupMonaco().editor.setModelLanguage(model, language)
  }
)

watch(
  () => props.readOnly,
  (readOnly) => editor?.updateOptions({ readOnly })
)

onBeforeUnmount(() => {
  const model = editor?.getModel()
  editor?.dispose()
  model?.dispose()
  editor = null
})
</script>

<template>
  <div ref="host" class="code-editor" :style="{ height }" />
</template>

<style scoped>
.code-editor {
  width: 100%;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  background: var(--code-bg);
}

.code-editor :deep(.monaco-editor),
.code-editor :deep(.monaco-editor .margin) {
  background: transparent;
}

.code-editor :deep(.monaco-editor .scroll-decoration) {
  box-shadow: none;
}
</style>
