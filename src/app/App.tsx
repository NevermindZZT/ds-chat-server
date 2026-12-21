import { AuthGate } from '../components/auth/AuthGate.js'
import { useEffect, useRef } from 'react'
import { useTranslate } from '../i18n/index.js'
import { setEffort, setModel, useSettings } from '../services/settings.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { openSettings } from '../components/settings/settingsDialogState.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { loadModels, normalizeEffort, useModels } from '../services/models.js'
import { Button } from '../components/base/Button.js'
import { BrandLoading } from '../components/base/BrandLoading.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import styles from './App.module.css'

const ChatApp = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)
  const models = useModels((state) => state.models)
  const modelsLoaded = useModels((state) => state.loaded)
  const setupPrompted = useRef(false)

  usePreventPageScroll(isMobile)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    void loadModels()
    void initChat()
  }, [])

  // 模型目录更新后：默认模型不可用时自动落到首个可用模型；完全没有可用模型时引导配置供应商。
  useEffect(() => {
    if (!modelsLoaded) {
      return
    }
    const available = models.filter((model) => model.available)
    const current = useSettings.getState()
    if (!available.some((model) => model.id === current.model)) {
      const next = available[0]
      if (next) {
        setModel(next.id)
        setEffort(normalizeEffort(next.id, current.effort))
      }
    }
    if (available.length === 0) {
      if (!setupPrompted.current) {
        setupPrompted.current = true
        openSettings('providers')
      }
    } else {
      setupPrompted.current = false
    }
  }, [modelsLoaded, models])

  // 嵌入 DSH 插件面板时，把当前会话告知宿主，用于导入 DSH Session。
  useEffect(() => {
    if (window.parent === window) {
      return
    }
    let target = '*'
    try {
      target = new URL(document.referrer).origin
    } catch {
      /* No usable referrer; the session id is non-secret navigation state. */
    }
    const sendSession = (origin: string) => {
      window.parent.postMessage({ type: 'dsh-chat-session', sessionId: activeId }, origin)
    }
    const onRequest = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'dsh-chat-session-request') {
        return
      }
      if (target !== '*' && event.origin !== target) {
        return
      }
      sendSession(event.origin)
    }
    window.addEventListener('message', onRequest)
    sendSession(target)
    return () => window.removeEventListener('message', onRequest)
  }, [activeId])

  // 初始加载与登录前连接阶段使用同一全屏品牌画面，进入应用时不会突然换成小图标。
  if (!ready && !initError) {
    return <BrandLoading fullscreen message={t('sessionLoading')} />
  }
  const loadError = !ready ? initError : sessionLoadError

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
        <main className={styles.main}>
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed ? <CollapsedSider /> : null}
            {!ready || (activeId !== null && !session) ? (
              loadError ? (
                <div className={styles.loadingView}>
                  {isMobile ? <MobileHeader /> : null}
                  <div className={styles.loadingState} role="status" aria-live="polite">
                    <span>{t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')}</span>
                    <Button
                      variant="outlined"
                      size="m"
                      onClick={() => {
                        if (!ready) {
                          void initChat()
                        } else if (activeId !== null) {
                          selectSession(activeId)
                        }
                      }}
                    >
                      {t('retry')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className={styles.loadingView}>
                  {isMobile ? <MobileHeader /> : null}
                  <BrandLoading message={t('sessionLoading')} />
                </div>
              )
            ) : session ? (
              <SessionView
                session={session}
                streaming={streaming}
                siderCollapsed={siderCollapsed}
              />
            ) : (
              <Welcome />
            )}
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <Toast />
    </>
  )
}

export const App = () => (
  <AuthGate>
    <ChatApp />
  </AuthGate>
)
