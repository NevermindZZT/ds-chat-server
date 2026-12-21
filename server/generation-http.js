import { encodeSseFrame, writeRaw } from './stream-output.js'

const HEARTBEAT_INTERVAL_MS = 15_000

const sseHead = (reply) => {
  reply.hijack()
  reply.raw.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  reply.raw.flushHeaders?.()
}

const snapshotFrame = (item) =>
  encodeSseFrame(
    'generation_snapshot',
    {
      type: 'generation_snapshot',
      generationId: item.generationId,
      status: item.status,
      seq: item.seq,
      message: item.assistant,
      title: item.title,
      error: item.error,
      errorCode: item.errorCode,
      blockIndexes: item.blockIndexes ?? [],
    },
    item.seq
  )

const statusFrame = (item) =>
  encodeSseFrame(
    'generation_status',
    {
      type: 'generation_status',
      generationId: item.generationId,
      status: item.status,
      seq: item.seq,
      message: item.assistant,
      title: item.title,
      error: item.error,
      errorCode: item.errorCode,
      blockIndexes: item.blockIndexes ?? [],
    },
    item.seq
  )

const errorFrame = (message) =>
  encodeSseFrame('error', {
    type: 'error',
    error: { type: 'api_error', message: message || 'Model request failed.' },
  })

/**
 * Pipe one generation subscription to an HTTP response.
 * A closed socket removes only this subscriber; the generation job is never aborted here.
 */
export async function writeGenerationSubscription(
  reply,
  subscription,
  { forwardSnapshot = true, forwardStatus = true, log = () => {} } = {}
) {
  sseHead(reply)
  const raw = reply.raw
  const localAbort = new AbortController()
  const onClose = () => {
    if (!raw.writableEnded) {
      localAbort.abort(new Error('Client disconnected from generation stream.'))
    }
  }
  raw.once('close', onClose)
  let sawErrorEvent = false

  try {
    for (;;) {
      if (localAbort.signal.aborted) {
        break
      }
      const item = await subscription.next(HEARTBEAT_INTERVAL_MS)
      if (item === undefined) {
        await writeRaw(raw, ': keep-alive\n\n', localAbort.signal)
        continue
      }
      if (item === null) {
        break
      }
      if (item.kind === 'snapshot') {
        if (forwardSnapshot) {
          await writeRaw(raw, snapshotFrame(item), localAbort.signal)
        }
        continue
      }
      if (item.kind === 'status') {
        const failed = item.status === 'error' || item.status === 'interrupted'
        if (forwardStatus) {
          await writeRaw(raw, statusFrame(item), localAbort.signal)
        } else if (failed && !sawErrorEvent) {
          await writeRaw(raw, errorFrame(item.error), localAbort.signal)
        }
        if (item.status !== 'running' && item.status !== 'queued') {
          break
        }
        continue
      }
      if (item.kind === 'event') {
        if (item.eventName === 'error' || item.data?.type === 'error') {
          sawErrorEvent = true
        }
        await writeRaw(
          raw,
          encodeSseFrame(item.eventName, item.data, item.seq),
          localAbort.signal
        )
      }
    }
  } catch (error) {
    if (!localAbort.signal.aborted) {
      log({ err: error }, 'Generation SSE subscription failed')
    }
  } finally {
    raw.removeListener('close', onClose)
    subscription.unsubscribe()
    if (raw.writable && !raw.writableEnded) {
      raw.end()
    }
  }
}
