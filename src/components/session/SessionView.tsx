import clsx from 'clsx'
import { useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import type { Session } from '../../services/chat/types.js'
import { IconChevronDownOutline14 } from '../base/icons.js'
import { ChatInput } from '../chatInput/ChatInput.js'
import { MessageList, type MessageListHandle } from '../messages/MessageList.js'
import { SessionMetrics } from './SessionMetrics.js'
import { MobileHeader } from './MobileHeader.js'
import styles from './SessionView.module.css'

/** 会话页：标题栏（移动端为顶栏）+ 消息列表，输入框吸底 */
export const SessionView = ({
  session,
  streaming,
  siderCollapsed,
}: {
  session: Session
  streaming: boolean
  siderCollapsed: boolean
}) => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const messageListRef = useRef<MessageListHandle>(null)
  const [following, setFollowing] = useState(true)
  const title = session.title || t('untitledChat')
  return (
    <div className={styles.view}>
      {isMobile ? (
        <MobileHeader title={title} />
      ) : (
        <div className={styles.header}>
          <div className={clsx(styles.title, siderCollapsed && styles.withCollapsedSider)}>
            {title}
          </div>
        </div>
      )}
      <MessageList
        ref={messageListRef}
        session={session}
        streaming={streaming}
        onFollowingChange={setFollowing}
        footer={
          <div className={styles.inputContainer}>
            <ChatInput sessionId={session.id} />
            <SessionMetrics session={session} streaming={streaming} />
            {!following ? (
              <button
                type="button"
                className={styles.toBottom}
                aria-label={t('scrollToBottom')}
                onClick={() => messageListRef.current?.scrollToBottom()}
              >
                <IconChevronDownOutline14 />
              </button>
            ) : null}
          </div>
        }
      />
    </div>
  )
}
