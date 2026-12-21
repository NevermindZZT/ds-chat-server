import type { AssistantMessage } from '../chat/types.js'
import { ApiError, request } from './client.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type { CreateMessageRequest, MessageStreamEvent } from './types.js'

export type GenerationStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'interrupted'

export type GenerationInfo = {
  id: string
  sessionId: string | null
  assistantMessageId: string | null
  status: GenerationStatus
  title: string | null
  assistant: AssistantMessage | null
  error: string | null
  errorCode: string | null
  seq: number
  cancelRequested: boolean
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export type GenerationSummary = Omit<GenerationInfo, 'assistant'>

export type CreatedGeneration = {
  id: string
  status: GenerationStatus
  sessionId: string | null
  assistantMessageId: string | null
  seq: number
  createdAt: string
}

export type GenerationSnapshot = {
  generationId: string
  status: GenerationStatus
  seq: number
  message: AssistantMessage | null
  title: string | null
  error: string | null
  errorCode: string | null
  blockIndexes?: [number, number][]
}

export type GenerationStatusEvent = GenerationSnapshot

export type CreationInput = {
  id: string
  sessionId: string
  assistant: AssistantMessage
  request: CreateMessageRequest
}

export const createGeneration = async (
  input: CreationInput,
  signal?: AbortSignal
): Promise<CreatedGeneration> => {
  const response = await request('/api/v1/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  })
  return (await response.json()) as CreatedGeneration
}

export const getGeneration = async (
  id: string,
  signal?: AbortSignal
): Promise<GenerationInfo> => {
  const response = await request(`/api/v1/generations/${encodeURIComponent(id)}`, { signal })
  return (await response.json()) as GenerationInfo
}

export const listSessionGenerations = async (
  sessionId: string,
  signal?: AbortSignal
): Promise<GenerationSummary[]> => {
  const response = await request(
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/generations`,
    { signal }
  )
  return (await response.json()) as GenerationSummary[]
}

export const cancelGeneration = async (id: string): Promise<void> => {
  await request(`/api/v1/generations/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
  })
}

const readSeq = (lastEventId: string, fallback: number) => {
  const seq = Number(lastEventId)
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : fallback
}

/**
 * Subscribe to one generation. The server first sends a snapshot, then live events, then a
 * terminal status. A dropped connection throws and the caller reconnects; it never cancels the job.
 */
export async function streamGeneration(
  id: string,
  handlers: {
    onSnapshot(snapshot: GenerationSnapshot): void
    onEvent(event: MessageStreamEvent, seq: number): void
    onStatus(status: GenerationStatusEvent): void
  },
  signal: AbortSignal
): Promise<GenerationStatusEvent> {
  const response = await request(`/api/v1/generations/${encodeURIComponent(id)}/events`, {
    headers: { Accept: 'text/event-stream' },
    signal,
  })
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    throw new ApiError('protocol', 'Generation events are not a text/event-stream response.')
  }
  let lastSeq = 0
  for await (const { data, lastEventId } of readServerSentEvents(response.body, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      continue
    }
    if (!payload || typeof payload !== 'object') {
      continue
    }
    const value = payload as { type?: unknown }
    lastSeq = readSeq(lastEventId, lastSeq)
    if (value.type === 'generation_snapshot') {
      handlers.onSnapshot(payload as GenerationSnapshot)
      continue
    }
    if (value.type === 'generation_status') {
      const status = payload as GenerationStatusEvent
      handlers.onStatus(status)
      return status
    }
    const event = readMessageEvent(payload)
    if (event) {
      handlers.onEvent(event, lastSeq)
    }
  }
  throw new ApiError('interrupted', '')
}
