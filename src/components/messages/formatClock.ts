import type { TranslationKey, TranslationParams } from '../../i18n/index.js'

type Translate = (key: TranslationKey, params?: TranslationParams) => string

const pad2 = (value: number): string => String(value).padStart(2, '0')

/**
 * 轮次结束时间：当天只显示时分，跨天补月日，跨年再补年份。
 * 与消息里的时钟一致，避免历史消息出现无法判断日期的裸时间。
 */
export const formatClock = (time: number, t: Translate, now = Date.now()): string => {
  const date = new Date(time)
  const current = new Date(now)
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  if (
    date.getFullYear() === current.getFullYear() &&
    date.getMonth() === current.getMonth() &&
    date.getDate() === current.getDate()
  ) {
    return clock
  }
  const params = { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() }
  const day =
    date.getFullYear() === current.getFullYear()
      ? t('metricClockMonthDay', params)
      : t('metricClockYearMonthDay', params)
  return `${day} ${clock}`
}
