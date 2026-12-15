<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  value: number | null | undefined
  min: number
  max: number
  /** 单位，如「秒」「次」；不传则只显示范围 */
  unit?: string
}>()

const label = computed(() => `范围 ${props.min}-${props.max}${props.unit ? ` ${props.unit}` : ''}`)
const outOfRange = computed(() => {
  const value = Number(props.value)
  return !Number.isFinite(value) || value < props.min || value > props.max
})
</script>

<template>
  <span class="range-hint" :class="{ over: outOfRange }">
    {{ outOfRange ? `超出范围（${min}-${max}${unit ? ` ${unit}` : ''}），保存时会被修正` : label }}
  </span>
</template>

<style scoped>
.range-hint {
  font-size: 11px;
  color: var(--muted);
}

.range-hint.over {
  color: var(--error-text);
}
</style>