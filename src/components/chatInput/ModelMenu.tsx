import clsx from 'clsx'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatModel, ReasoningEffort } from '../../services/api/types.js'
import { EFFORT_LABEL_KEYS, getModelInfo, groupModels, useModels } from '../../services/models.js'
import { useTranslate } from '../../i18n/index.js'
import { useAnchoredPosition, useDismiss } from '../base/anchored.js'
import { IconCheckOutline16, IconChevronDownOutline14, IconModelOutline14 } from '../base/icons.js'
import styles from './ModelMenu.module.css'

/**
 * 模型与思考等级选择：胶囊触发器显示当前模型与等级，浮层里分组选择模型和能力允许的等级。
 * 会话内切换只写入当前会话；新会话触发器的选择写入全局默认。
 */
export const ModelMenu = ({
  model,
  effort,
  sessionScoped,
  disabled = false,
  className,
  labelClassName,
  onModelChange,
  onEffortChange,
}: {
  model: ChatModel
  effort: ReasoningEffort
  /** true 时浮层底部提示「仅影响当前会话」 */
  sessionScoped: boolean
  disabled?: boolean
  className?: string
  labelClassName?: string
  onModelChange: (model: ChatModel) => void
  onEffortChange: (effort: ReasoningEffort) => void
}) => {
  const t = useTranslate()
  const models = useModels((state) => state.models)
  const groups = groupModels(models)
  const [open, setOpen] = useState(false)
  const info = getModelInfo(model)
  // 输入框在底部，优先向上展开，空间不足时翻到下方；水平按视口收口
  const { anchorRef, floatingRef, position } = useAnchoredPosition<
    HTMLButtonElement,
    HTMLDivElement
  >(open, { side: 'top', align: 'start', offset: 6 })
  useDismiss(open, [anchorRef, floatingRef], () => setOpen(false), { captureEscape: true })

  const effortLabel = t(EFFORT_LABEL_KEYS[effort])
  const label = `${info.shortName} · ${effortLabel}${info.available ? '' : ` · ${t('providerNotConfigured')}`}`

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={clsx(className, open && styles.triggerOpen)}
        aria-label={`${t('modelPickerTrigger')}: ${info.name} · ${effortLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <IconModelOutline14 />
        <span className={labelClassName}>{label}</span>
        <span className={clsx(styles.arrow, open && styles.arrowOpen)}>
          <IconChevronDownOutline14 />
        </span>
      </button>
      {open && !disabled
        ? createPortal(
            <div
              ref={floatingRef}
              className={styles.menu}
              style={position ?? undefined}
              role="dialog"
              aria-label={t('modelPickerTrigger')}
            >
              <div className={styles.sectionTitle}>{t('modelPickerModel')}</div>
              {groups.map((group) => (
                <div key={group.providerId} className={styles.group}>
                  <div className={styles.groupTitle}>{group.providerName}</div>
                  <div role="radiogroup" aria-label={group.providerName}>
                    {group.models.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={item.id === model}
                        aria-disabled={!item.available || undefined}
                        disabled={!item.available}
                        className={clsx(
                          styles.model,
                          item.id === model && styles.modelSelected,
                          !item.available && styles.modelUnavailable
                        )}
                        onClick={() => onModelChange(item.id)}
                      >
                        <span className={styles.modelText}>
                          <span className={styles.modelName}>{item.name}</span>
                          <span className={styles.modelDesc}>
                            {[
                              item.descriptionKey
                                ? t(item.descriptionKey)
                                : [
                                    item.providerName,
                                    item.vision ? t('modelCapabilityVision') : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · '),
                              item.available ? null : t('providerNotConfigured'),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </span>
                        {item.id === model ? (
                          <span className={styles.check}>
                            <IconCheckOutline16 />
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {info.reasoning.length > 1 ? (
                <>
                  <div className={styles.divider} />
                  <div className={styles.effortHeader}>
                    <span className={styles.sectionTitle}>{t('modelPickerEffort')}</span>
                    <span className={styles.effortValue}>{effortLabel}</span>
                  </div>
                  <div className={styles.effortSlider}>
                    <input
                      type="range"
                      min={0}
                      max={info.reasoning.length - 1}
                      step={1}
                      value={Math.max(0, info.reasoning.indexOf(effort))}
                      aria-label={t('modelPickerEffort')}
                      aria-valuetext={effortLabel}
                      onChange={(event) => {
                        const next = info.reasoning[Number(event.target.value)]
                        if (next) {
                          onEffortChange(next)
                        }
                      }}
                    />
                    <div className={styles.effortScale} aria-hidden="true">
                      {info.reasoning.map((level) => (
                        <span
                          key={level}
                          className={clsx(
                            styles.effortTick,
                            level === effort && styles.effortTickActive
                          )}
                        >
                          {t(EFFORT_LABEL_KEYS[level])}
                        </span>
                      ))}
                    </div>
                  </div>
                  <p className={styles.hint}>{t('reasoningEffortHint')}</p>
                </>
              ) : null}
              <p className={styles.scope}>
                {t(sessionScoped ? 'modelSessionScope' : 'modelDefaultScope')}
              </p>
            </div>,
            document.body
          )
        : null}
    </>
  )
}
