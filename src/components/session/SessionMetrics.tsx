import { useEffect, useMemo, useState } from 'react'
import { getVisibleMessages } from '../../services/chat/branches.js'
import type { Session } from '../../services/chat/types.js'
import { useTranslate } from '../../i18n/index.js'
import { IconDataOutline16, IconGaugeOutline16 } from '../base/icons.js'
import { StatDetails, StatPill } from '../base/StatPill.js'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from '../../utils/tokens.js'
import styles from './SessionMetrics.module.css'

type SessionMetricsSnapshot = {
  steps: number
  input_tokens: number
  prompt_tokens: number
  output_tokens: number
  total_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  avg_first_token_ms: number | null
  tps: number | null
  llm_time_ms: number
  tool_time_ms: number
  context: {
    used: number
    window: number | null
    system: number | null
    tools: number | null
    messages: number | null
  } | null
}

/** 环形上下文占用指示；14px 视口、2px 描边。 */
const RADIUS = 5.4
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

const ContextRing = ({ ratio }: { ratio: number }) => (
  <svg className={styles.ring} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <circle cx="8" cy="8" r={RADIUS} className={styles.ringTrack} />
    <circle
      cx="8"
      cy="8"
      r={RADIUS}
      className={styles.ringFill}
      strokeDasharray={`${CIRCUMFERENCE} ${CIRCUMFERENCE}`}
      strokeDashoffset={CIRCUMFERENCE * (1 - Math.min(1, Math.max(0, ratio)))}
      transform="rotate(-90 8 8)"
    />
  </svg>
)

const Separator = () => (
  <span className={styles.sep} aria-hidden="true">
    ·
  </span>
)

export const SessionMetrics = ({
  session,
  streaming,
}: {
  session: Session
  streaming: boolean
}) => {
  const t = useTranslate()
  const [metrics, setMetrics] = useState<SessionMetricsSnapshot | null>(null)
  const turns = useMemo(
    () => getVisibleMessages(session).filter((message) => message.role === 'user').length,
    [session]
  )

  useEffect(() => {
    setMetrics(null)
  }, [session.id])

  useEffect(() => {
    const controller = new AbortController()
    void fetch(`/api/v1/metrics/sessions/${encodeURIComponent(session.id)}`, {
      credentials: 'same-origin',
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          return
        }
        return (await response.json()) as SessionMetricsSnapshot
      })
      .then((snapshot) => {
        if (snapshot) {
          setMetrics(snapshot)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [session.id, streaming])

  if (!metrics) {
    return <div className={styles.metrics} aria-hidden="true" />
  }

  const counts = t('metricTurnsSteps', { turns, steps: metrics.steps })
  const tpsText =
    metrics.tps === null || metrics.tps <= 0
      ? null
      : t('metricTokensPerSecond', {
          tps: metrics.tps >= 100 ? Math.round(metrics.tps) : Math.round(metrics.tps * 10) / 10,
        })
  const cacheHit = formatCacheHitPercent(metrics.cache_read_input_tokens, metrics.prompt_tokens, 0)
  const cacheHitText = cacheHit === null ? null : t('metricCacheHitPercent', { percent: cacheHit })
  const totalTokens = metrics.total_tokens
  const context = metrics.context
  const ratio =
    context && context.window && context.window > 0
      ? Math.min(1, Math.max(0, context.used / context.window))
      : null
  const percent = ratio === null ? null : Math.round(ratio * 100)

  const duration = (ms: number): string => {
    const seconds = ms / 1000
    if (seconds < 60) {
      return t('metricDurationSeconds', { seconds: Math.round(seconds * 10) / 10 })
    }
    const whole = Math.round(seconds)
    return t('metricDurationMinutes', {
      minutes: Math.floor(whole / 60),
      seconds: whole % 60,
    })
  }
  const count = (value: number) => t('metricTokensCount', { count: formatExactTokens(value) })

  const activityText = tpsText === null ? counts : `${counts} · ${tpsText}`
  const usageText =
    cacheHitText === null
      ? t('metricTokensCount', { count: formatTokens(totalTokens) })
      : `${t('metricTokensCount', { count: formatTokens(totalTokens) })} · ${cacheHitText}`
  const activityLabel = (
    <>
      {counts}
      {tpsText === null ? null : (
        <span className={styles.secondary}>
          <Separator />
          {tpsText}
        </span>
      )}
    </>
  )
  const usageLabel = (
    <>
      {t('metricTokensCount', { count: formatTokens(totalTokens) })}
      {cacheHitText === null ? null : (
        <span className={styles.secondary}>
          <Separator />
          {cacheHitText}
        </span>
      )}
    </>
  )

  const breakdown =
    context && context.system !== null && context.tools !== null && context.messages !== null
      ? [
          {
            key: 'system',
            label: t('metricContextSystem'),
            tokens: context.system,
            tint: styles.system,
          },
          {
            key: 'tools',
            label: t('metricContextTools'),
            tokens: context.tools,
            tint: styles.tools,
          },
          {
            key: 'messages',
            label: t('metricContextMessages'),
            tokens: context.messages,
            tint: styles.messages,
          },
        ]
      : []
  const breakdownTotal = breakdown.reduce((sum, part) => sum + part.tokens, 0)
  const segments =
    breakdownTotal > 0 && percent !== null
      ? breakdown
          .map((part) => ({ ...part, width: (percent * part.tokens) / breakdownTotal }))
          .filter((part) => part.width > 0)
      : percent === null
        ? []
        : [{ key: 'total', label: '', tokens: 0, tint: '', width: percent }]

  return (
    <div className={styles.metrics}>
      <div className={styles.pills}>
        {metrics.steps > 0 ? (
          <StatPill
            icon={<IconGaugeOutline16 />}
            label={activityLabel}
            ariaLabel={activityText}
            title={t('metricSessionStats')}
            titleValue={counts}
          >
            <StatDetails
              rows={[
                {
                  label: t('metricLlmTime'),
                  value: metrics.llm_time_ms > 0 ? duration(metrics.llm_time_ms) : null,
                },
                {
                  label: t('metricToolTime'),
                  value: metrics.tool_time_ms > 0 ? duration(metrics.tool_time_ms) : null,
                },
                {
                  label: t('metricTtft'),
                  value:
                    metrics.avg_first_token_ms === null
                      ? null
                      : duration(metrics.avg_first_token_ms),
                },
                { label: t('metricTps'), value: tpsText },
              ]}
            />
          </StatPill>
        ) : null}
        {totalTokens > 0 ? (
          <StatPill
            icon={<IconDataOutline16 />}
            label={usageLabel}
            ariaLabel={usageText}
            title={t('metricTokenUsage')}
            titleValue={t('metricTokensCount', { count: formatExactTokens(totalTokens) })}
          >
            <StatDetails
              rows={[
                { label: t('metricCacheHit'), value: cacheHit === null ? null : `${cacheHit}%` },
                { label: t('metricUncachedInput'), value: count(metrics.input_tokens) },
                { label: t('metricCacheRead'), value: count(metrics.cache_read_input_tokens) },
                {
                  label: t('metricCacheWrite'),
                  value:
                    metrics.cache_creation_input_tokens > 0
                      ? count(metrics.cache_creation_input_tokens)
                      : null,
                },
                { label: t('metricOutput'), value: count(metrics.output_tokens) },
              ]}
            />
          </StatPill>
        ) : null}
      </div>
      {ratio === null || percent === null || !context ? null : (
        <StatPill
          icon={<ContextRing ratio={ratio} />}
          label={`${percent}%`}
          ariaLabel={t('metricContext')}
          title={t('metricContext')}
          titleValue={
            <span className={styles.contextFigures}>
              {`${percent}%`}
              {context.window === null
                ? null
                : ` · ${t('metricContextFigures', {
                    used: formatTokens(context.used),
                    window: formatTokens(context.window),
                  })}`}
            </span>
          }
          panelClassName={styles.contextPanel}
        >
          <div className={styles.bar}>
            {segments.map((segment) => (
              <div
                key={segment.key}
                className={segment.tint ? `${styles.segment} ${segment.tint}` : styles.segment}
                style={{ width: `${segment.width}%` }}
              />
            ))}
          </div>
          {breakdownTotal > 0 ? (
            <dl className={styles.rows}>
              {breakdown.map((part) => (
                <div key={part.key} className={styles.row}>
                  <dt>
                    <span className={`${styles.swatch} ${part.tint}`} aria-hidden="true" />
                    {part.label}
                  </dt>
                  <dd>{t('metricApproxTokens', { count: formatTokens(part.tokens) })}</dd>
                </div>
              ))}
            </dl>
          ) : null}
        </StatPill>
      )}
    </div>
  )
}
