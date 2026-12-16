import { memo } from 'react'
import type { CSSProperties } from 'react'
import type { GenuiChartNode, GenuiSeries } from '../../services/genui/parse.js'
import styles from './GenUIBlock.module.css'

const WIDTH = 640
const HEIGHT = 260
const COLORS = [
  'var(--genui-chart-1)',
  'var(--genui-chart-2)',
  'var(--genui-chart-3)',
  'var(--genui-chart-4)',
  'var(--genui-chart-5)',
  'var(--genui-chart-6)',
]

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
const compactFormat = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
})

const formatValue = (value: number): string =>
  Math.abs(value) >= 10_000 ? compactFormat.format(value) : numberFormat.format(value)

const truncate = (label: string, length = 9): string =>
  label.length > length ? `${label.slice(0, length - 1)}…` : label

const buildTicks = (min: number, max: number, count = 4): number[] => {
  let low = min
  let high = max
  if (low === high) {
    if (low === 0) {
      high = 1
    } else {
      const padding = Math.abs(low) * 0.1
      low -= padding
      high += padding
    }
  }
  const rough = (high - low) / count
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const residual = rough / magnitude
  const step = (residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10) * magnitude
  const start = Math.floor(low / step) * step
  const end = Math.ceil(high / step) * step
  const ticks: number[] = []
  for (let value = start; value <= end + step / 2; value += step) {
    ticks.push(Number(value.toPrecision(12)))
  }
  return ticks
}

const colorStyle = (color: string): CSSProperties => ({ '--genui-chart-color': color } as CSSProperties)

const Legend = ({ series }: { series: GenuiSeries[] }) => {
  if (series.length < 2 && !series.some((item) => item.label)) {
    return null
  }
  return (
    <div className={styles.chartLegend}>
      {series.map((item, index) => (
        <span key={index} className={styles.legendItem}>
          <span
            className={styles.legendSwatch}
            style={{ backgroundColor: COLORS[index % COLORS.length] }}
          />
          {item.label}
        </span>
      ))}
    </div>
  )
}

const XLabels = ({
  labels,
  left,
  width,
  y,
  maxLabels = 10,
}: {
  labels: string[]
  left: number
  width: number
  y: number
  maxLabels?: number
}) => {
  const interval = Math.max(1, Math.ceil(labels.length / maxLabels))
  const step = width / Math.max(1, labels.length)
  return (
    <>
      {labels.map((label, index) => {
        if (!label || index % interval !== 0) {
          return null
        }
        return (
          <text
            key={index}
            x={left + step * (index + 0.5)}
            y={y}
            textAnchor="middle"
            className={styles.chartAxisText}
          >
            {truncate(label, 10)}
          </text>
        )
      })}
    </>
  )
}

const Bars = ({ node }: { node: GenuiChartNode }) => {
  const series = node.series
  const categories = Math.max(1, ...series.map((item) => item.data.length))
  const labels = Array.from({ length: categories }, (_, index) => {
    const point = series[0]?.data[index]
    return point?.label || String(index + 1)
  })
  const stacked = node.stacked
  const horizontal = node.horizontal && !stacked
  const left = horizontal ? 92 : 56
  const right = horizontal ? 22 : 18
  const top = 18
  const bottom = 38
  const plotWidth = WIDTH - left - right
  const plotHeight = HEIGHT - top - bottom

  const values = series.flatMap((item) => item.data.map((point) => point.value))
  let dataMin = Math.min(0, ...values)
  let dataMax = Math.max(0, ...values)
  if (stacked) {
    dataMin = 0
    dataMax = 0
    for (let index = 0; index < categories; index += 1) {
      let positive = 0
      let negative = 0
      for (const item of series) {
        const value = item.data[index]?.value
        if (value === undefined) {
          continue
        }
        if (value >= 0) {
          positive += value
        } else {
          negative += value
        }
      }
      dataMax = Math.max(dataMax, positive)
      dataMin = Math.min(dataMin, negative)
    }
  }
  const ticks = buildTicks(dataMin, dataMax, 4)
  const domainMin = ticks[0]
  const domainMax = ticks[ticks.length - 1]
  const scale = (value: number, start: number, span: number) =>
    start + ((value - domainMin) / (domainMax - domainMin)) * span

  if (horizontal) {
    const zeroX = scale(0, left, plotWidth)
    const rowHeight = plotHeight / categories
    const groupHeight = rowHeight * 0.7
    const barHeight = groupHeight / series.length
    return (
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className={styles.chartSvg} aria-hidden="true">
        {ticks.map((tick) => {
          const x = scale(tick, left, plotWidth)
          return (
            <g key={tick}>
              <line x1={x} x2={x} y1={top} y2={top + plotHeight} className={styles.chartGrid} />
              <text x={x} y={top + plotHeight + 22} textAnchor="middle" className={styles.chartAxisText}>
                {formatValue(tick)}
              </text>
            </g>
          )
        })}
        <line x1={zeroX} x2={zeroX} y1={top} y2={top + plotHeight} className={styles.chartZeroLine} />
        {labels.map((label, index) => (
          <text
            key={index}
            x={left - 8}
            y={top + rowHeight * (index + 0.5) + 4}
            textAnchor="end"
            className={styles.chartLabel}
          >
            {truncate(label, 10)}
          </text>
        ))}
        {series.map((item, seriesIndex) => {
          const color = COLORS[seriesIndex % COLORS.length]
          return item.data.map((point, index) => {
            const valueX = scale(point.value, left, plotWidth)
            const x = Math.min(zeroX, valueX)
            const width = Math.abs(valueX - zeroX)
            const y = top + rowHeight * index + (rowHeight - groupHeight) / 2 + barHeight * seriesIndex
            return (
              <rect
                key={`${seriesIndex}-${index}`}
                x={x}
                y={y + barHeight * 0.08}
                width={Math.max(0, width)}
                height={barHeight * 0.84}
                rx={2}
                className={styles.chartShape}
                style={colorStyle(color)}
              >
                <title>{`${item.label ? `${item.label}: ` : ''}${point.label}: ${formatValue(point.value)}`}</title>
              </rect>
            )
          })
        })}
      </svg>
    )
  }

  const yScale = (value: number) =>
    top + ((domainMax - value) / (domainMax - domainMin)) * plotHeight
  const zeroY = yScale(0)
  const groupWidth = plotWidth / categories
  const innerWidth = groupWidth * 0.72
  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className={styles.chartSvg} aria-hidden="true">
      {ticks.map((tick) => {
        const y = yScale(tick)
        return (
          <g key={tick}>
            <line x1={left} x2={left + plotWidth} y1={y} y2={y} className={styles.chartGrid} />
            <text x={left - 8} y={y + 4} textAnchor="end" className={styles.chartAxisText}>
              {formatValue(tick)}
            </text>
          </g>
        )
      })}
      <line x1={left} x2={left + plotWidth} y1={zeroY} y2={zeroY} className={styles.chartZeroLine} />
      {labels.map((label, index) => {
        const x = left + groupWidth * (index + 0.5)
        if (stacked) {
          let positive = 0
          let negative = 0
          return (
            <g key={index}>
              {series.map((item, seriesIndex) => {
                const point = item.data[index]
                if (!point || point.value === 0) {
                  return null
                }
                const base = point.value > 0 ? positive : negative
                const next = base + point.value
                if (point.value > 0) {
                  positive = next
                } else {
                  negative = next
                }
                const y1 = yScale(base)
                const y2 = yScale(next)
                return (
                  <rect
                    key={seriesIndex}
                    x={left + groupWidth * index + (groupWidth - innerWidth) / 2}
                    y={Math.min(y1, y2)}
                    width={innerWidth}
                    height={Math.max(0, Math.abs(y2 - y1))}
                    rx={2}
                    className={styles.chartShape}
                    style={colorStyle(COLORS[seriesIndex % COLORS.length])}
                  >
                    <title>{`${item.label ? `${item.label}: ` : ''}${point.label}: ${formatValue(point.value)}`}</title>
                  </rect>
                )
              })}
              <text x={x} y={top + plotHeight + 22} textAnchor="middle" className={styles.chartAxisText}>
                {index % Math.max(1, Math.ceil(categories / 10)) === 0 ? truncate(label, 10) : ''}
              </text>
            </g>
          )
        }
        const barWidth = innerWidth / series.length
        return (
          <g key={index}>
            {series.map((item, seriesIndex) => {
              const point = item.data[index]
              if (!point) {
                return null
              }
              const valueY = yScale(point.value)
              return (
                <rect
                  key={seriesIndex}
                  x={left + groupWidth * index + (groupWidth - innerWidth) / 2 + barWidth * seriesIndex + barWidth * 0.08}
                  y={Math.min(zeroY, valueY)}
                  width={barWidth * 0.84}
                  height={Math.max(0, Math.abs(zeroY - valueY))}
                  rx={2}
                  className={styles.chartShape}
                  style={colorStyle(COLORS[seriesIndex % COLORS.length])}
                >
                  <title>{`${item.label ? `${item.label}: ` : ''}${point.label}: ${formatValue(point.value)}`}</title>
                </rect>
              )
            })}
            <text x={x} y={top + plotHeight + 22} textAnchor="middle" className={styles.chartAxisText}>
              {index % Math.max(1, Math.ceil(categories / 10)) === 0 ? truncate(label, 10) : ''}
            </text>
          </g>
        )
      })}
    </svg>
  )
}

const Line = ({ node }: { node: GenuiChartNode }) => {
  const series = node.series
  const categories = Math.max(1, ...series.map((item) => item.data.length))
  const labels = Array.from({ length: categories }, (_, index) => {
    const point = series[0]?.data[index]
    return point?.label || String(index + 1)
  })
  const values = series.flatMap((item) => item.data.map((point) => point.value))
  const rawMin = Math.min(...values)
  const rawMax = Math.max(...values)
  const range = rawMax - rawMin
  const padding = range === 0 ? Math.abs(rawMax) * 0.1 || 1 : range * 0.08
  const ticks = buildTicks(rawMin - padding, rawMax + padding, 4)
  const domainMin = ticks[0]
  const domainMax = ticks[ticks.length - 1]
  const left = 56
  const right = 18
  const top = 18
  const bottom = 38
  const plotWidth = WIDTH - left - right
  const plotHeight = HEIGHT - top - bottom
  const yFor = (value: number) => top + ((domainMax - value) / (domainMax - domainMin)) * plotHeight
  const xFor = (index: number) => left + ((index + 0.5) / categories) * plotWidth

  return (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className={styles.chartSvg} aria-hidden="true">
      {ticks.map((tick) => {
        const y = yFor(tick)
        return (
          <g key={tick}>
            <line x1={left} x2={left + plotWidth} y1={y} y2={y} className={styles.chartGrid} />
            <text x={left - 8} y={y + 4} textAnchor="end" className={styles.chartAxisText}>
              {formatValue(tick)}
            </text>
          </g>
        )
      })}
      <XLabels labels={labels} left={left} width={plotWidth} y={top + plotHeight + 22} />
      {series.map((item, seriesIndex) => {
        const color = COLORS[seriesIndex % COLORS.length]
        const points = item.data
          .map((point, index) => (point ? `${xFor(index)},${yFor(point.value)}` : null))
          .filter((value): value is string => value !== null)
          .join(' ')
        return (
          <g key={seriesIndex}>
            <polyline
              points={points}
              fill="none"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              className={styles.chartLine}
              style={colorStyle(color)}
            />
            {item.data.length <= 24
              ? item.data.map((point, index) => (
                  <circle
                    key={index}
                    cx={xFor(index)}
                    cy={yFor(point.value)}
                    r={3.2}
                    className={styles.chartShape}
                    style={colorStyle(color)}
                  >
                    <title>{`${item.label ? `${item.label}: ` : ''}${point.label}: ${formatValue(point.value)}`}</title>
                  </circle>
                ))
              : null}
          </g>
        )
      })}
    </svg>
  )
}

const Donut = ({ node }: { node: GenuiChartNode }) => {
  const data = node.data.filter((point) => point.value > 0)
  const total = data.reduce((sum, point) => sum + point.value, 0)
  if (total <= 0) {
    return <div className={styles.chartEmpty}>—</div>
  }
  const radius = 68
  const circumference = 2 * Math.PI * radius
  let offset = 0
  return (
    <div className={styles.donutLayout}>
      <svg viewBox="0 0 220 220" className={styles.donutSvg} aria-hidden="true">
        <circle cx={110} cy={110} r={radius} fill="none" strokeWidth={30} className={styles.donutTrack} />
        <g transform="rotate(-90 110 110)">
          {data.map((point, index) => {
            const length = (point.value / total) * circumference
            const dashOffset = -offset
            offset += length
            return (
              <circle
                key={index}
                cx={110}
                cy={110}
                r={radius}
                fill="none"
                strokeWidth={30}
                strokeDasharray={`${Math.max(0, length - 0.8)} ${circumference}`}
                strokeDashoffset={dashOffset}
                className={styles.chartLine}
                style={colorStyle(COLORS[index % COLORS.length])}
              >
                <title>{`${point.label}: ${formatValue(point.value)}`}</title>
              </circle>
            )
          })}
        </g>
        <text x={110} y={110} textAnchor="middle" dominantBaseline="middle" className={styles.donutTotal}>
          {formatValue(total)}
        </text>
      </svg>
      <ul className={styles.donutLegend}>
        {data.map((point, index) => (
          <li key={index}>
            <span
              className={styles.legendSwatch}
              style={{ backgroundColor: COLORS[index % COLORS.length] }}
            />
            <span className={styles.donutLabel}>{point.label}</span>
            <span className={styles.donutValue}>{formatValue(point.value)}</span>
            <span className={styles.donutPercent}>{Math.round((point.value / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export const GenUIChart = memo(function GenUIChart({ node }: { node: GenuiChartNode }) {
  return (
    <figure
      className={styles.chart}
      aria-label={node.title || `${node.kind} chart`}
      role="img"
    >
      {node.title ? <figcaption className={styles.chartTitle}>{node.title}</figcaption> : null}
      {node.kind === 'donut' ? <Donut node={node} /> : null}
      {node.kind === 'bars' ? <Bars node={node} /> : null}
      {node.kind === 'line' ? <Line node={node} /> : null}
      {node.kind !== 'donut' ? <Legend series={node.series} /> : null}
    </figure>
  )
})
