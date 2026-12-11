import { useTranslate } from '../../i18n/index.js'
import { useModels } from '../../services/models.js'
import type { AssistantMessage } from '../../services/chat/types.js'
import { IconDataOutline16 } from '../base/icons.js'
import { StatDetails, StatPill } from '../base/StatPill.js'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from '../../utils/tokens.js'
import { formatClock } from './formatClock.js'
import styles from './AssistantMessage.module.css'

/** 轮次尾部元信息：本轮用量胶囊与结束时间，点击胶囊查看明细。 */
export const TurnMeta = ({ message }: { message: AssistantMessage }) => {
  const t = useTranslate()
  const models = useModels((state) => state.models)
  const usage = message.usage
  const total = usage
    ? usage.input_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens +
      usage.output_tokens
    : 0
  const promptTokens = total - (usage?.output_tokens ?? 0)
  const cacheHit = usage
    ? formatCacheHitPercent(usage.cache_read_input_tokens, promptTokens, 1)
    : null
  const model = message.model ? models.find((item) => item.id === message.model) : undefined
  const route = message.model
    ? model
      ? `${model.providerName} / ${model.name}`
      : message.model
    : null
  const count = (value: number) => t('metricTokensCount', { count: formatExactTokens(value) })

  if (!usage && message.endedAt === undefined) {
    return null
  }

  return (
    <span className={styles.endInfo}>
      {usage ? (
        <StatPill
          icon={<IconDataOutline16 />}
          label={t('metricTurnUsageShort', {
            total: t('metricTokensCount', { count: formatTokens(total) }),
          })}
          ariaLabel={t('metricTurnUsage')}
          title={t('metricTurnUsage')}
          titleValue={t('metricTokensCount', { count: formatExactTokens(total) })}
        >
          <StatDetails
            rows={[
              { label: t('metricProviderModel'), value: route },
              { label: t('metricCacheHit'), value: cacheHit === null ? null : `${cacheHit}%` },
              { label: t('metricUncachedInput'), value: count(usage.input_tokens) },
              { label: t('metricCacheRead'), value: count(usage.cache_read_input_tokens) },
              {
                label: t('metricCacheWrite'),
                value:
                  usage.cache_creation_input_tokens > 0
                    ? count(usage.cache_creation_input_tokens)
                    : null,
              },
              { label: t('metricOutput'), value: count(usage.output_tokens) },
            ]}
          />
        </StatPill>
      ) : null}
      {message.endedAt === undefined ? null : (
        <span className={styles.time} title={t('metricEndedAt')}>
          {formatClock(message.endedAt, t)}
        </span>
      )}
    </span>
  )
}
