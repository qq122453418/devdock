import { cronError } from './cron'

export type CronMode =
  | 'everyMinute'
  | 'everyNMinutes'
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'custom'

/** 语义化计划的表单状态；保存时统一转回 5 字段 cron */
export interface CronFormState {
  mode: CronMode
  everyMinutes: number
  hour: number
  minute: number
  /** 0 = 周日，1 = 周一 … 6 = 周六 */
  weekday: number
  /** 每月几号 */
  day: number
  /** 自定义模式的原始表达式 */
  custom: string
}

export const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

function numberField(text: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(text)) return null
  const value = Number(text)
  if (!Number.isInteger(value) || value < min || value > max) return null
  return value
}

export function defaultCronFormState(): CronFormState {
  return {
    mode: 'everyMinute',
    everyMinutes: 5,
    hour: 0,
    minute: 0,
    weekday: 1,
    day: 1,
    custom: '* * * * *'
  }
}

/** 把已有 cron 表达式解析回语义表单；无法识别的保留为自定义 */
export function parseCronToForm(expression: string): CronFormState {
  const text = expression.trim()
  const fallback = defaultCronFormState()
  if (!text) return fallback
  const fields = text.split(/\s+/)
  if (fields.length !== 5) return { ...fallback, mode: 'custom', custom: text }
  const [minuteText, hourText, dayText, monthText, weekdayText] = fields
  const minute = numberField(minuteText, 0, 59)
  const hour = numberField(hourText, 0, 23)
  const day = numberField(dayText, 1, 31)
  const weekday = numberField(weekdayText, 0, 7)

  if (fields.every((field) => field === '*')) {
    return { ...fallback, mode: 'everyMinute', custom: text }
  }
  if (minuteText.startsWith('*/') && fields.slice(1).every((field) => field === '*')) {
    const step = Number(minuteText.slice(2))
    if (Number.isInteger(step) && step >= 1 && step <= 59) {
      return {
        ...fallback,
        mode: step === 1 ? 'everyMinute' : 'everyNMinutes',
        everyMinutes: step,
        custom: text
      }
    }
  }
  if (minute !== null && fields.slice(1).every((field) => field === '*')) {
    return { ...fallback, mode: 'hourly', minute, custom: text }
  }
  if (minute !== null && hour !== null && dayText === '*' && monthText === '*' && weekdayText === '*') {
    return { ...fallback, mode: 'daily', minute, hour, custom: text }
  }
  if (minute !== null && hour !== null && dayText === '*' && monthText === '*' && weekday !== null) {
    return {
      ...fallback,
      mode: 'weekly',
      minute,
      hour,
      weekday: weekday === 7 ? 0 : weekday,
      custom: text
    }
  }
  if (minute !== null && hour !== null && day !== null && monthText === '*' && weekdayText === '*') {
    return { ...fallback, mode: 'monthly', minute, hour, day, custom: text }
  }
  return { ...fallback, mode: 'custom', custom: text }
}

/** 把语义表单转成 cron；数值越界时夹取到合法范围 */
export function buildCron(state: CronFormState): string {
  const minute = clamp(state.minute, 0, 59)
  const hour = clamp(state.hour, 0, 23)
  const weekday = clamp(state.weekday, 0, 6)
  const day = clamp(state.day, 1, 31)
  switch (state.mode) {
    case 'everyMinute':
      return '* * * * *'
    case 'everyNMinutes':
      return `*/${clamp(state.everyMinutes, 2, 59)} * * * *`
    case 'hourly':
      return `${minute} * * * *`
    case 'daily':
      return `${minute} ${hour} * * *`
    case 'weekly':
      return `${minute} ${hour} * * ${weekday}`
    case 'monthly':
      return `${minute} ${hour} ${day} * *`
    case 'custom':
      return state.custom.trim()
  }
}

function timeText(hour: number, minute: number): string {
  return `${String(clamp(hour, 0, 23)).padStart(2, '0')}:${String(clamp(minute, 0, 59)).padStart(2, '0')}`
}

/** 列表与 CLI 用的中文计划描述 */
export function describeCron(expression: string): string {
  const text = expression.trim()
  if (!text) return '未设置计划'
  if (cronError(text)) return `无效计划：${text}`
  const state = parseCronToForm(text)
  switch (state.mode) {
    case 'everyMinute':
      return '每分钟'
    case 'everyNMinutes':
      return `每 ${state.everyMinutes} 分钟`
    case 'hourly':
      return `每小时第 ${state.minute} 分钟`
    case 'daily':
      return `每天 ${timeText(state.hour, state.minute)}`
    case 'weekly':
      return `每${WEEKDAY_NAMES[state.weekday]} ${timeText(state.hour, state.minute)}`
    case 'monthly':
      return `每月 ${state.day} 日 ${timeText(state.hour, state.minute)}`
    case 'custom':
      return `自定义：${text}`
  }
}
