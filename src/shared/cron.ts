/**
 * 5 字段 cron 解析：分 时 日 月 周。
 * 支持 *、星号步长、a、a-b、a-b/n 与逗号列表；周 0 与 7 都表示周日。
 * 只做本地时间，不处理秒级与夏令时。
 */

export interface CronFields {
  minutes: number[]
  hours: number[]
  days: number[]
  months: number[]
  weekdays: number[]
  /** 日字段不是 `*` 时为 true */
  domRestricted: boolean
  /** 周字段不是 `*` 时为 true */
  dowRestricted: boolean
}

const LABELS = ['分钟', '小时', '日', '月', '周'] as const

function parseField(text: string, min: number, max: number, label: string): number[] {
  const values = new Set<number>()
  const parts = text.split(',')
  for (const part of parts) {
    const piece = part.trim()
    if (!piece) throw new Error(`${label}字段包含空项`)
    const slash = piece.indexOf('/')
    const rangeText = slash >= 0 ? piece.slice(0, slash) : piece
    const stepText = slash >= 0 ? piece.slice(slash + 1) : ''
    if (slash >= 0 && (!/^\d+$/.test(stepText) || Number(stepText) < 1)) {
      throw new Error(`${label}字段的步长「${stepText}」无效`)
    }
    const step = stepText ? Number(stepText) : 1

    let start = min
    let end = max
    if (rangeText !== '*') {
      if (/^\d+$/.test(rangeText)) {
        start = Number(rangeText)
        end = start
      } else {
        const match = rangeText.match(/^(\d+)-(\d+)$/)
        if (!match) throw new Error(`${label}字段的「${piece}」无法识别`)
        start = Number(match[1])
        end = Number(match[2])
      }
    }
    if (start < min || end > max || start > end) {
      throw new Error(`${label}字段超出范围 ${min}-${max}`)
    }
    for (let value = start; value <= end; value += step) values.add(value)
  }
  if (!values.size) throw new Error(`${label}字段没有有效值`)
  return [...values].sort((a, b) => a - b)
}

export function parseCron(expression: string): CronFields {
  const text = expression.trim()
  if (!text) throw new Error('cron 表达式不能为空')
  if (/[\r\n\0]/.test(text)) throw new Error('cron 表达式不能包含换行或空字符')
  const fields = text.split(/\s+/)
  if (fields.length !== 5) throw new Error('cron 表达式需要 5 个字段：分 时 日 月 周')

  const minutes = parseField(fields[0], 0, 59, LABELS[0])
  const hours = parseField(fields[1], 0, 23, LABELS[1])
  const days = parseField(fields[2], 1, 31, LABELS[2])
  const months = parseField(fields[3], 1, 12, LABELS[3])
  const rawWeekdays = parseField(fields[4], 0, 7, LABELS[4])
  const weekdays = Array.from(new Set(rawWeekdays.map((value) => (value === 7 ? 0 : value)))).sort(
    (a, b) => a - b
  )

  return {
    minutes,
    hours,
    days,
    months,
    weekdays,
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*'
  }
}

/** 返回空串表示合法，否则返回中文错误 */
export function cronError(expression: string): string {
  try {
    parseCron(expression)
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * 计算严格晚于 from 的下一个执行时间（epoch ms）。
 * 日与周同时受限时取 OR 语义（与常见 cron 实现一致）。
 */
export function nextCronAt(expression: string, from: number): number {
  const fields = parseCron(expression)
  const start = new Date(from)
  start.setSeconds(0, 0)
  start.setTime(start.getTime() + 60_000)
  const maxMinutes = 400 * 24 * 60

  for (let i = 0; i < maxMinutes; i++) {
    const month = start.getMonth() + 1
    if (fields.months.includes(month)) {
      const day = start.getDate()
      const weekday = start.getDay()
      const domMatch = fields.days.includes(day)
      const dowMatch = fields.weekdays.includes(weekday)
      let dayMatch = true
      if (fields.domRestricted && fields.dowRestricted) dayMatch = domMatch || dowMatch
      else if (fields.domRestricted) dayMatch = domMatch
      else if (fields.dowRestricted) dayMatch = dowMatch

      if (dayMatch && fields.hours.includes(start.getHours()) && fields.minutes.includes(start.getMinutes())) {
        return start.getTime()
      }
    }
    start.setTime(start.getTime() + 60_000)
  }
  throw new Error('cron 表达式在 400 天内没有可执行时间')
}
