<script setup lang="ts">
import { reactive } from 'vue'
import type { ApiKeyValue } from '../../../shared/types'

const props = withDefaults(
  defineProps<{
    modelValue: ApiKeyValue[]
    keyPlaceholder?: string
    valuePlaceholder?: string
    /** 是否允许把某一项标记为敏感值 */
    secret?: boolean
    addText?: string
  }>(),
  {
    keyPlaceholder: '名称',
    valuePlaceholder: '值',
    secret: false,
    addText: '添加一行'
  }
)

const emit = defineEmits<{
  (e: 'update:modelValue', value: ApiKeyValue[]): void
}>()

const revealed = reactive(new Set<number>())

function newId(): string {
  return `kv_${Math.random().toString(16).slice(2, 10)}`
}

function patch(index: number, field: keyof ApiKeyValue, value: unknown): void {
  const next = props.modelValue.map((item, current) =>
    current === index ? { ...item, [field]: value } : item
  )
  emit('update:modelValue', next)
}

function add(): void {
  emit('update:modelValue', [
    ...props.modelValue,
    { id: newId(), key: '', value: '', enabled: true }
  ])
}

function remove(index: number): void {
  revealed.delete(index)
  emit(
    'update:modelValue',
    props.modelValue.filter((_, current) => current !== index)
  )
}

function toggleReveal(index: number): void {
  if (revealed.has(index)) revealed.delete(index)
  else revealed.add(index)
}
</script>

<template>
  <div class="kv-editor">
    <div v-if="!modelValue.length" class="kv-empty">还没有内容</div>
    <div v-for="(item, index) in modelValue" :key="item.id" class="kv-row">
      <input
        class="kv-check"
        type="checkbox"
        :checked="item.enabled"
        title="启用 / 停用"
        @change="patch(index, 'enabled', ($event.target as HTMLInputElement).checked)"
      />
      <input
        class="kv-key"
        :value="item.key"
        :placeholder="keyPlaceholder"
        @input="patch(index, 'key', ($event.target as HTMLInputElement).value)"
      />
      <input
        class="kv-value"
        :type="item.secret && !revealed.has(index) ? 'password' : 'text'"
        :value="item.value"
        :placeholder="valuePlaceholder"
        @input="patch(index, 'value', ($event.target as HTMLInputElement).value)"
      />
      <button
        v-if="secret && item.secret"
        class="ghost tiny"
        title="显示 / 隐藏"
        @click="toggleReveal(index)"
      >
        {{ revealed.has(index) ? '隐藏' : '显示' }}
      </button>
      <button
        v-if="secret"
        class="ghost tiny"
        :class="{ active: item.secret }"
        title="标记为敏感值，命令输出与文档中脱敏"
        @click="patch(index, 'secret', !item.secret)"
      >
        敏感
      </button>
      <button class="ghost tiny danger-text" title="删除" @click="remove(index)">删除</button>
    </div>
    <button class="ghost tiny" @click="add">{{ addText }}</button>
  </div>
</template>

<style scoped>
.kv-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.kv-empty {
  padding: 8px 2px;
  color: var(--muted);
  font-size: 12px;
}

.kv-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.kv-check {
  width: 14px;
  height: 14px;
  flex: none;
}

.kv-key {
  width: 200px;
  flex: none;
}

.kv-value {
  flex: 1;
  min-width: 120px;
}

.kv-editor input {
  height: 30px;
}

.kv-editor .tiny {
  padding: 4px 8px;
  font-size: 12px;
}

.kv-editor .ghost.active {
  color: var(--accent);
  border-color: var(--accent-dim);
}

.danger-text {
  color: var(--danger);
}
</style>
