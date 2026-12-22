<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue'
import { answerConfirm, confirmState } from './confirm'

const state = computed(() => confirmState.value)

function onKeydown(event: KeyboardEvent): void {
  if (!state.value) return
  if (event.key === 'Escape') answerConfirm(false)
  else if (event.key === 'Enter') answerConfirm(true)
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <transition name="fade">
    <div v-if="state" class="confirm-mask">
      <div class="confirm-box" role="dialog" aria-modal="true">
        <h2>{{ state.title ?? '请确认' }}</h2>
        <p>{{ state.message }}</p>
        <div class="confirm-actions">
          <button class="ghost" @click="answerConfirm(false)">{{ state.cancelText ?? '取消' }}</button>
          <button :class="state.danger ? 'danger' : 'primary'" @click="answerConfirm(true)">
            {{ state.okText ?? '确定' }}
          </button>
        </div>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.confirm-mask {
  position: fixed;
  inset: 0;
  /* 高于所有业务面板（最高 90），低于 toast（1150） */
  z-index: 200;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.66);
}

.confirm-box {
  width: 420px;
  max-width: calc(100vw - 48px);
  padding: 20px 22px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--panel);
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
}

.confirm-box h2 {
  margin: 0 0 10px;
  font-size: 15px;
}

.confirm-box p {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--muted);
  white-space: pre-wrap;
}

.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 18px;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
