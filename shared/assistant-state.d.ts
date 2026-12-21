import type { MessageStreamEvent } from '../src/services/api/types.js'
import type { AssistantMessage } from '../src/services/chat/types.js'

export declare function applyEvent(
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage

export declare function settleReply(
  reply: AssistantMessage,
  status: 'done' | 'stopped' | 'error',
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage
