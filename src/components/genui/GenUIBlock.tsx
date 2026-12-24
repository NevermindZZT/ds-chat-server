import { memo, useMemo } from 'react'
import {
  ErrorBoundary,
  GenuiActionContext,
  GenuiBlock,
} from '@changfenhuang/dsh-genui/embed'
import { resolveFenceSpec } from '@genui-fence-resolve'
import { useSettings } from '../../services/settings.js'
import { CodeBlock } from '../markdown/CodeBlock.js'
import { useGenuiHost } from './GenuiHostContext.js'
import { repairGenuiInputReferences } from '../../../shared/genui-repair.js'
import styles from './GenuiMount.module.css'

const hashString = (value: string): string => {
  let hash = 5381
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 33) ^ value.charCodeAt(index)
  }
  return (hash >>> 0).toString(36)
}

/** Markdown dsh-ui 围栏入口：关闭、非法或不可渲染时回退为普通代码块。 */
export const GenUIBlock = memo(function GenUIBlock({
  source,
  lang,
  loading = false,
  position,
}: {
  source: string
  lang?: string
  loading?: boolean
  position?: number
}) {
  const enabled = useSettings((state) => state.genui && state.genuiAvailable)
  const host = useGenuiHost()
  const active = enabled && !host.disabled
  const spec = useMemo(
    () => {
      if (!active) {
        return null
      }
      const direct = resolveFenceSpec(source, { settled: !loading })
      if (direct !== null || loading) {
        return direct
      }
      const repaired = repairGenuiInputReferences(source)
      return repaired === null ? null : resolveFenceSpec(repaired, { settled: true })
    },
    [active, source, loading]
  )
  if (!active || spec === null) {
    return <CodeBlock code={source} infostring={lang || 'dsh-ui'} loading={loading} />
  }
  const stateKey = !loading && host.stateBase
    ? `${host.stateBase}:${position ?? 0}:${hashString(JSON.stringify(spec))}`
    : undefined
  return (
    <div className={styles.mount}>
      <ErrorBoundary label="GenUI">
        <GenuiActionContext.Provider value={host.action}>
          <GenuiBlock spec={spec} stateKey={stateKey} animateEntrance={!loading} />
        </GenuiActionContext.Provider>
      </ErrorBoundary>
    </div>
  )
})
