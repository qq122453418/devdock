<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { askConfirm } from './confirm'
import TaskScriptsDialog from './TaskScriptsDialog.vue'
import { cronError } from '../../../shared/cron'
import {
  buildCron,
  describeCron,
  parseCronToForm,
  WEEKDAY_NAMES
} from '../../../shared/cron-text'
import { splitCommandLine } from '../../../shared/site-task'
import type { CronMode } from '../../../shared/cron-text'
import type {
  GlobalTaskConfig,
  GlobalTaskInput,
  GlobalTaskRuntime,
  GlobalTasksState,
  TaskScriptConfig
} from '../../../shared/types'

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toast', text: string, type: 'ok' | 'err'): void
}>()

const state = ref<GlobalTasksState | null>(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')

const formOpen = ref(false)
const editingId = ref('')
const form = ref({
  kind: 'cron' as 'cron' | 'queue',
  runner: 'php' as 'php' | 'node',
  scriptId: '',
  name: '',
  cwd: '',
  command: '',
  cronMode: 'everyMinute' as CronMode,
  cronEveryMinutes: 5,
  cronMinute: 0,
  cronTime: '00:00',
  cronWeekday: 1,
  cronDay: 1,
  cronCustom: '* * * * *',
  enabled: true,
  autoStart: true,
  autoRestart: true
})
const formError = ref('')

const logTaskId = ref('')
const logTaskName = ref('')
const logText = ref('')
const logError = ref('')
const logLoading = ref(false)
const logLines = ref(500)

const scriptsOpen = ref(false)

let timer: ReturnType<typeof setInterval> | null = null

const tasks = computed(() => state.value?.tasks ?? [])
const scripts = computed(() => state.value?.scripts ?? [])

const selectedScript = computed<TaskScriptConfig | undefined>(() =>
  scripts.value.find((script) => script.id === form.value.scriptId)
)

const formRunner = computed<'php' | 'node'>(() =>
  selectedScript.value ? selectedScript.value.runner : form.value.runner
)

const CRON_MODES: Array<{ value: CronMode; label: string }> = [
  { value: 'everyMinute', label: '每分钟' },
  { value: 'everyNMinutes', label: '每 N 分钟' },
  { value: 'hourly', label: '每小时' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'custom', label: '自定义 cron' }
]

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function parseTime(text: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (!match) return { hour: 0, minute: 0 }
  return { hour: Number(match[1]), minute: Number(match[2]) }
}

function cronFromForm(): string {
  if (form.value.cronMode === 'custom') return form.value.cronCustom.trim()
  const time = parseTime(form.value.cronTime)
  return buildCron({
    mode: form.value.cronMode,
    everyMinutes: form.value.cronEveryMinutes,
    hour: time.hour,
    minute: form.value.cronMode === 'hourly' ? form.value.cronMinute : time.minute,
    weekday: form.value.cronWeekday,
    day: form.value.cronDay,
    custom: form.value.cronCustom
  })
}

const schedulePreview = computed(() => {
  const expression = cronFromForm()
  if (!expression) return '请填写 cron 表达式'
  return `${describeCron(expression)}（${expression}）`
})

function humanize(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function runtimeOf(id: string): GlobalTaskRuntime | undefined {
  return state.value?.runtimes.find((item) => item.taskId === id)
}

function scriptOf(id: string): TaskScriptConfig | undefined {
  if (!id) return undefined
  return scripts.value.find((script) => script.id === id)
}

function runnerOf(task: GlobalTaskConfig): 'php' | 'node' {
  return scriptOf(task.scriptId)?.runner ?? task.runner
}

function commandText(task: GlobalTaskConfig): string {
  if (!task.scriptId) return task.command
  const script = scriptOf(task.scriptId)
  if (!script) return '脚本已删除，请编辑任务重新选择'
  if (task.command) return `${task.command}（覆盖「${script.name}」）`
  return `跟随「${script.name}」：${script.command}`
}

async function onScriptsChanged(): Promise<void> {
  await load()
}

function formatTime(ts?: number): string {
  if (!ts) return ''
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function statusText(task: GlobalTaskConfig): string {
  const runtime = runtimeOf(task.id)
  if (runtime?.running) {
    if (task.kind === 'queue') return `运行中${runtime.pid ? ` PID ${runtime.pid}` : ''}`
    return '执行中'
  }
  if (runtime?.lastError) return `错误：${runtime.lastError}`
  if (task.kind === 'queue') {
    return runtime?.lastExitCode !== undefined ? `已停止（上次退出码 ${runtime.lastExitCode}）` : '已停止'
  }
  if (!task.enabled) return '已暂停'
  return runtime?.nextRunAt ? `下次 ${formatTime(runtime.nextRunAt)}` : '等待调度'
}

function scheduleText(task: GlobalTaskConfig): string {
  if (task.kind === 'cron') {
    return `${describeCron(task.cron)} · ${task.enabled ? '已启用' : '已暂停'}`
  }
  const parts = [task.autoStart ? '随 DevDock 启动' : '手动启动']
  if (task.autoRestart) parts.push('崩溃重启')
  return parts.join(' · ')
}

async function load(silent = false): Promise<void> {
  if (!silent) loading.value = true
  try {
    state.value = await window.api.globalTasksList()
    if (!silent) error.value = ''
  } catch (err) {
    error.value = humanize(err)
  } finally {
    if (!silent) loading.value = false
  }
}

async function action(run: () => Promise<GlobalTasksState>, success: string): Promise<boolean> {
  busy.value = true
  error.value = ''
  try {
    state.value = await run()
    emit('toast', success, 'ok')
    return true
  } catch (err) {
    const message = humanize(err)
    error.value = message
    emit('toast', message, 'err')
    return false
  } finally {
    busy.value = false
  }
}

function startNew(): void {
  editingId.value = ''
  form.value = {
    kind: 'cron',
    runner: 'php',
    scriptId: '',
    name: '',
    cwd: '',
    command: '',
    cronMode: 'everyMinute',
    cronEveryMinutes: 5,
    cronMinute: 0,
    cronTime: '00:00',
    cronWeekday: 1,
    cronDay: 1,
    cronCustom: '* * * * *',
    enabled: true,
    autoStart: true,
    autoRestart: true
  }
  formError.value = ''
  formOpen.value = true
}

function startEdit(task: GlobalTaskConfig): void {
  editingId.value = task.id
  const schedule = parseCronToForm(task.cron)
  form.value = {
    kind: task.kind,
    runner: task.runner,
    scriptId: task.scriptId,
    name: task.name,
    cwd: task.cwd,
    command: task.command,
    cronMode: schedule.mode,
    cronEveryMinutes: schedule.everyMinutes,
    cronMinute: schedule.minute,
    cronTime: `${pad(schedule.hour)}:${pad(schedule.minute)}`,
    cronWeekday: schedule.weekday,
    cronDay: schedule.day,
    cronCustom: schedule.custom || task.cron || '* * * * *',
    enabled: task.kind === 'cron' ? task.enabled : true,
    autoStart: task.autoStart,
    autoRestart: task.autoRestart
  }
  formError.value = ''
  formOpen.value = true
}

function closeForm(): void {
  formOpen.value = false
  formError.value = ''
}

async function pickCwd(): Promise<void> {
  try {
    const picked = await window.api.sitesPickRoot()
    if (picked) form.value.cwd = picked
  } catch (err) {
    formError.value = humanize(err)
  }
}

async function submit(): Promise<void> {
  formError.value = ''
  const name = form.value.name.trim()
  const cwd = form.value.cwd.trim()
  const command = form.value.command.trim()
  if (!name) {
    formError.value = '请填写任务名称'
    return
  }
  if (!cwd) {
    formError.value = '请填写执行目录'
    return
  }
  if (!command && !form.value.scriptId) {
    formError.value = `请填写传给 ${formRunner.value === 'node' ? 'node.exe' : 'php.exe'} 的参数，或选择一个脚本`
    return
  }
  if (command) {
    try {
      splitCommandLine(command)
    } catch (err) {
      formError.value = humanize(err)
      return
    }
  }
  const cron = cronFromForm()
  if (form.value.kind === 'cron') {
    const invalid = cronError(cron)
    if (invalid) {
      formError.value = invalid
      return
    }
  }

  const input: GlobalTaskInput = {
    id: editingId.value || undefined,
    kind: form.value.kind,
    runner: formRunner.value,
    scriptId: form.value.scriptId,
    name,
    cwd,
    command,
    cron: form.value.kind === 'cron' ? cron : '',
    enabled: form.value.kind === 'cron' ? form.value.enabled : false,
    autoStart: form.value.kind === 'queue' ? form.value.autoStart : false,
    autoRestart: form.value.kind === 'queue' ? form.value.autoRestart : false
  }
  const ok = await action(
    () => window.api.globalTaskSave(input),
    editingId.value ? '任务已更新' : '任务已创建'
  )
  if (ok) closeForm()
}

async function removeTask(task: GlobalTaskConfig): Promise<void> {
  const ok = await askConfirm(`删除任务「${task.name}」？运行中的队列会先停止。`, {
    title: '删除任务',
    okText: '删除',
    danger: true
  })
  if (!ok) return
  const done = await action(() => window.api.globalTaskRemove(task.id), '任务已删除')
  if (done && logTaskId.value === task.id) closeLog()
}

async function toggleQueue(task: GlobalTaskConfig): Promise<void> {
  const runtime = runtimeOf(task.id)
  if (runtime?.running) {
    await action(() => window.api.globalTaskStop(task.id), '队列已停止')
  } else {
    await action(() => window.api.globalTaskStart(task.id), '队列已启动')
  }
}

async function runNow(task: GlobalTaskConfig): Promise<void> {
  await action(
    () => window.api.globalTaskRun(task.id),
    task.kind === 'queue' ? '队列已启动' : '已开始执行'
  )
}

/** 用系统文件管理器打开执行目录，方便核对任务跑在哪个项目下 */
async function openCwd(task: GlobalTaskConfig): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    await window.api.globalTaskOpenDir(task.id)
  } catch (err) {
    const message = humanize(err)
    error.value = message
    emit('toast', message, 'err')
  } finally {
    busy.value = false
  }
}

async function refreshLog(): Promise<void> {
  if (!logTaskId.value) return
  logLoading.value = true
  logError.value = ''
  try {
    logText.value = await window.api.globalTaskLog(logTaskId.value, logLines.value)
  } catch (err) {
    logError.value = humanize(err)
  } finally {
    logLoading.value = false
  }
}

async function openLog(task: GlobalTaskConfig): Promise<void> {
  logTaskId.value = task.id
  logTaskName.value = task.name
  logText.value = ''
  await refreshLog()
}

function closeLog(): void {
  logTaskId.value = ''
  logTaskName.value = ''
  logText.value = ''
  logError.value = ''
}

onMounted(() => {
  void load()
  timer = setInterval(() => void load(true), 2000)
})

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
  timer = null
})
</script>

<template>
  <div class="gt-mask">
    <section class="gt-dialog">
      <header class="gt-head">
        <div>
          <h3>全局任务</h3>
          <p class="gt-hint">
            不依赖站点的定时任务与队列进程；执行目录必填，命令以该目录为工作目录执行。
          </p>
        </div>
        <div class="gt-head-actions">
          <button class="ghost tiny" @click="scriptsOpen = true">脚本库</button>
          <button class="ghost tiny" @click="startNew">新建任务</button>
          <button class="ghost tiny" @click="emit('close')">关闭</button>
        </div>
      </header>

      <div class="gt-body">
        <div v-if="error" class="gt-error">{{ error }}</div>

        <table v-if="tasks.length" class="gt-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>类型</th>
              <th>执行目录</th>
              <th>调度 / 状态</th>
              <th class="gt-actions-col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="task in tasks" :key="task.id">
              <td>
                <strong>{{ task.name }}</strong>
                <span v-if="task.kind === 'queue' && task.autoStart" class="gt-tag">自启</span>
                <div class="gt-sub gt-command" :title="commandText(task)">{{ commandText(task) }}</div>
              </td>
              <td>
                {{ task.kind === 'cron' ? '定时' : '队列' }} ·
                {{ runnerOf(task) === 'node' ? 'Node' : 'PHP' }}
              </td>
              <td class="gt-cwd" :title="task.cwd">{{ task.cwd }}</td>
              <td
                :class="{
                  'gt-running': runtimeOf(task.id)?.running,
                  'gt-failed': runtimeOf(task.id)?.lastError
                }"
              >
                {{ statusText(task) }}
                <div class="gt-sub">{{ scheduleText(task) }}</div>
                <div v-if="runtimeOf(task.id)?.restarts" class="gt-sub">
                  已自动重启 {{ runtimeOf(task.id)?.restarts }} 次
                </div>
              </td>
              <td class="gt-actions">
                <button
                  v-if="task.kind === 'cron'"
                  class="ghost tiny"
                  :disabled="busy"
                  @click="runNow(task)"
                >
                  执行
                </button>
                <button
                  v-if="task.kind === 'queue'"
                  class="ghost tiny"
                  :disabled="busy"
                  @click="toggleQueue(task)"
                >
                  {{ runtimeOf(task.id)?.running ? '停止' : '启动' }}
                </button>
                <button class="ghost tiny" :disabled="busy" @click="startEdit(task)">编辑</button>
                <button class="ghost tiny" :disabled="busy" @click="openCwd(task)">打开目录</button>
                <button class="ghost tiny" :disabled="busy" @click="openLog(task)">日志</button>
                <button class="danger tiny" :disabled="busy" @click="removeTask(task)">删除</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else-if="!loading" class="gt-empty">
          还没有全局任务。PHP 定时任务适合 `artisan schedule:run`，队列适合 `artisan queue:work`；Node
          任务填脚本路径，如 `scripts/worker.js`，执行目录填项目所在的绝对路径。
        </p>

        <form v-if="formOpen" class="gt-form" @submit.prevent="submit">
          <h4>{{ editingId ? '编辑任务' : '新建任务' }}</h4>
          <div v-if="formError" class="gt-error">{{ formError }}</div>
          <div class="gt-grid">
            <label>
              任务类型
              <select v-model="form.kind">
                <option value="cron">定时任务</option>
                <option value="queue">队列进程</option>
              </select>
            </label>
            <label>
              任务名称
              <input v-model="form.name" maxlength="40" placeholder="例如：清理缓存 / 队列监听" />
            </label>
            <label>
              执行器
              <select v-model="form.runner" :disabled="Boolean(form.scriptId)">
                <option value="php">PHP</option>
                <option value="node">Node.js</option>
              </select>
              <span v-if="form.scriptId" class="gt-field-hint">
                执行器跟随脚本（{{ formRunner === 'node' ? 'Node' : 'PHP' }}）
              </span>
            </label>
          </div>

          <label>
            执行目录
            <span class="gt-inline">
              <input v-model="form.cwd" placeholder="D:\code\tools" />
              <button type="button" class="ghost tiny" :disabled="busy" @click="pickCwd">
                选择目录
              </button>
            </span>
            <span class="gt-field-hint">必须是已存在的绝对路径，例如 D:\code\tools</span>
          </label>

          <label>
            引用脚本（可选）
            <select v-model="form.scriptId">
              <option value="">不使用脚本</option>
              <option v-for="script in scripts" :key="script.id" :value="script.id">
                {{ script.name }}（{{ script.runner === 'node' ? 'Node' : 'PHP' }}）
              </option>
            </select>
            <span class="gt-field-hint">
              <template v-if="selectedScript">
                执行器跟随脚本（{{ selectedScript.runner === 'node' ? 'Node' : 'PHP' }}）；命令留空表示跟随脚本最新命令，填写则只覆盖当前任务，不改脚本本身。
              </template>
              <template v-else>
                把通用命令保存到脚本库后，多个任务可以共用；脚本改命令后引用它的队列会自动重启。
              </template>
            </span>
          </label>

          <label>
            <template v-if="form.scriptId">覆盖脚本命令（可选）</template>
            <template v-else>
              {{ formRunner === 'node' ? '传给 node.exe 的参数' : '传给 php.exe 的参数' }}
            </template>
            <input
              v-model="form.command"
              :placeholder="
                form.scriptId
                  ? selectedScript
                    ? `留空跟随脚本：${selectedScript.command}`
                    : '留空跟随脚本'
                  : formRunner === 'node'
                    ? 'scripts/cleanup.js'
                    : 'artisan schedule:run'
              "
            />
            <span class="gt-field-hint">
              <template v-if="form.scriptId">
                留空即跟随脚本最新命令；填写后只对本任务生效，脚本本身不变。
              </template>
              <template v-else-if="formRunner === 'node'">
                前面会自动拼接默认 Node 版本对应的 node.exe，工作目录为上面的执行目录；不支持 shell 管道。
              </template>
              <template v-else>
                前面会自动拼接默认 PHP 版本对应的 php.exe，工作目录为上面的执行目录；不支持 shell 管道。
              </template>
            </span>
          </label>

          <template v-if="form.kind === 'cron'">
            <div class="gt-cron-grid">
              <label>
                执行频率
                <select v-model="form.cronMode">
                  <option v-for="mode in CRON_MODES" :key="mode.value" :value="mode.value">
                    {{ mode.label }}
                  </option>
                </select>
              </label>
              <label v-if="form.cronMode === 'everyNMinutes'">
                间隔分钟（2-59）
                <input v-model.number="form.cronEveryMinutes" type="number" min="2" max="59" />
              </label>
              <label v-else-if="form.cronMode === 'hourly'">
                每小时第几分钟（0-59）
                <input v-model.number="form.cronMinute" type="number" min="0" max="59" />
              </label>
              <label
                v-else-if="
                  form.cronMode === 'daily' ||
                  form.cronMode === 'weekly' ||
                  form.cronMode === 'monthly'
                "
              >
                执行时间
                <input v-model="form.cronTime" type="time" />
              </label>
              <label v-if="form.cronMode === 'weekly'">
                星期
                <select v-model.number="form.cronWeekday">
                  <option v-for="(name, index) in WEEKDAY_NAMES" :key="name" :value="index">
                    {{ name }}
                  </option>
                </select>
              </label>
              <label v-if="form.cronMode === 'monthly'">
                每月几号（1-31）
                <input v-model.number="form.cronDay" type="number" min="1" max="31" />
              </label>
            </div>
            <label v-if="form.cronMode === 'custom'">
              cron 表达式
              <input v-model="form.cronCustom" placeholder="*/5 * * * *" />
            </label>
            <div class="gt-field-hint gt-preview">计划：{{ schedulePreview }}</div>
            <label class="gt-check">
              <input v-model="form.enabled" type="checkbox" />
              启用定时执行
            </label>
          </template>

          <template v-else>
            <div class="gt-checks">
              <label class="gt-check">
                <input v-model="form.autoStart" type="checkbox" />
                随 DevDock 启动
              </label>
              <label class="gt-check">
                <input v-model="form.autoRestart" type="checkbox" />
                崩溃自动重启
              </label>
            </div>
          </template>

          <div class="gt-form-actions">
            <button type="button" class="ghost tiny" @click="closeForm">取消</button>
            <button type="submit" class="primary" :disabled="busy">保存</button>
          </div>
        </form>

        <section v-if="logTaskId" class="gt-log">
          <div class="gt-log-head">
            <strong>日志 · {{ logTaskName }}</strong>
            <div class="gt-log-tools">
              <label class="gt-log-lines">
                行数
                <select v-model.number="logLines" @change="refreshLog">
                  <option :value="200">200</option>
                  <option :value="500">500</option>
                  <option :value="1000">1000</option>
                  <option :value="2000">2000</option>
                </select>
              </label>
              <button class="ghost tiny" :disabled="logLoading" @click="refreshLog">刷新</button>
              <button class="ghost tiny" @click="closeLog">关闭</button>
            </div>
          </div>
          <div v-if="logError" class="gt-error">{{ logError }}</div>
          <pre>{{ logText || '暂无日志' }}</pre>
        </section>
      </div>
    </section>

    <TaskScriptsDialog
      v-if="scriptsOpen"
      @close="scriptsOpen = false"
      @changed="onScriptsChanged"
      @toast="(text, type) => emit('toast', text, type)"
    />
  </div>
</template>

<style scoped>
.gt-mask {
  position: fixed;
  inset: 0;
  z-index: 46;
  display: grid;
  place-items: center;
  background: rgba(6, 8, 12, 0.72);
}

.gt-dialog {
  width: min(980px, 94vw);
  height: 80vh;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 16px;
  box-shadow: 0 30px 80px rgba(0, 0, 0, 0.55);
  overflow: hidden;
}

.gt-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 20px 12px;
  border-bottom: 1px solid var(--line);
}

.gt-head h3 {
  margin: 0 0 4px;
  font-size: 15px;
}

.gt-hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  word-break: break-all;
}

.gt-head-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.gt-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 14px 20px 20px;
}

.gt-error {
  margin-bottom: 10px;
  padding: 8px 12px;
  border: 1px solid var(--error-border);
  background: var(--error-bg);
  color: var(--error-text);
  border-radius: 8px;
  font-size: 12px;
  white-space: pre-wrap;
}

.gt-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.gt-table th,
.gt-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  vertical-align: top;
}

.gt-table th {
  color: var(--muted);
  font-weight: 500;
}

.gt-cwd {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.gt-command {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
}

.gt-actions-col {
  width: 260px;
}

.gt-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.gt-tag {
  margin-left: 6px;
  padding: 1px 6px;
  border: 1px solid var(--line);
  border-radius: 999px;
  font-size: 11px;
  color: var(--muted);
}

.gt-running {
  color: var(--accent);
}

.gt-failed {
  color: var(--error-text);
}

.gt-sub {
  margin-top: 2px;
  font-size: 11px;
  color: var(--muted);
}

.gt-empty {
  margin: 20px 0;
  font-size: 12.5px;
  color: var(--muted);
}

.gt-form {
  margin-top: 16px;
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--bg);
}

.gt-form h4 {
  margin: 0 0 10px;
  font-size: 13px;
}

.gt-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--muted);
}

.gt-form input,
.gt-form select {
  padding: 6px 9px;
  font-size: 12.5px;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  outline: none;
}

.gt-form input:focus,
.gt-form select:focus {
  border-color: var(--accent);
}

.gt-grid {
  display: grid;
  grid-template-columns: 160px 1fr;
  gap: 10px;
}

.gt-inline {
  display: flex;
  gap: 8px;
}

.gt-inline input {
  flex: 1;
  min-width: 0;
}

.gt-cron-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 10px;
}

.gt-cron-grid label {
  margin-bottom: 0;
}

.gt-preview {
  margin: -4px 0 10px;
}

.gt-checks {
  display: flex;
  gap: 18px;
  margin-bottom: 10px;
}

.gt-check {
  flex-direction: row !important;
  align-items: center;
  gap: 6px !important;
  margin-bottom: 6px !important;
  color: var(--text) !important;
}

.gt-field-hint {
  font-size: 11px;
  color: var(--muted);
}

.gt-form-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.gt-log {
  margin-top: 16px;
  border: 1px solid var(--line);
  border-radius: 10px;
  overflow: hidden;
}

.gt-log-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--line);
  font-size: 12.5px;
}

.gt-log-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.gt-log-lines {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted);
}

.gt-log-lines select {
  padding: 3px 6px;
  font-size: 11.5px;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 6px;
  outline: none;
}

.gt-log pre {
  margin: 0;
  padding: 12px;
  max-height: 260px;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>