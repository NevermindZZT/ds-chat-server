const LINE_BREAK = /\r\n|\r|\n/

/** Encode one SSE frame; `id` is used by resumable generation subscriptions. */
export function encodeSseFrame(eventName, data, id) {
  const lines = []
  if (id !== undefined && id !== null) {
    lines.push(`id: ${id}`)
  }
  if (eventName && eventName !== 'message') {
    lines.push(`event: ${eventName}`)
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data)
  for (const line of text.split(LINE_BREAK)) {
    lines.push(`data: ${line}`)
  }
  return `${lines.join('\n')}\n\n`
}

/** Write a chunk, waiting for socket drain without letting a slow client block generation. */
export async function writeRaw(raw, text, signal) {
  if (!raw.writable) {
    throw new Error('Client connection is closed.')
  }
  if (raw.write(text)) {
    return
  }

  await new Promise((resolve, reject) => {
    const cleanup = () => {
      raw.removeListener('drain', onDrain)
      raw.removeListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('Client connection is closed.'))
    }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason ?? new Error('Stream aborted.'))
    }
    raw.once('drain', onDrain)
    raw.once('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function writeSseFrame(raw, eventName, data, signal, id) {
  await writeRaw(raw, encodeSseFrame(eventName, data, id), signal)
}

function beginBrowserStream(reply, upstream) {
  const requestId = upstream.headers.get('x-ds-request-id')
  reply.hijack()
  reply.raw.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...(requestId ? { 'x-ds-request-id': requestId } : {}),
  })
}

/** Output adapter that preserves the original Fastify streaming response behavior. */
export function createHttpOutput(reply) {
  return {
    mode: 'http',
    begin(upstream) {
      beginBrowserStream(reply, upstream)
    },
    write(eventName, data, signal) {
      return writeSseFrame(reply.raw, eventName, data, signal)
    },
    preStreamError(status, message, code) {
      reply.code(status).type('application/json').send({ error: { message, code } })
    },
    async streamError(message, signal) {
      if (signal?.aborted) {
        if (reply.raw.writable) {
          reply.raw.end()
        }
        return
      }
      if (!reply.raw.writable) {
        return
      }
      const safeMessage = String(message).slice(0, 8192)
      try {
        await writeSseFrame(reply.raw, 'error', {
          type: 'error',
          error: { type: 'api_error', message: safeMessage },
        })
      } catch {
        // The browser may disconnect while the error is being sent.
      }
      if (reply.raw.writable) {
        reply.raw.end()
      }
    },
    end() {
      if (reply.raw.writable) {
        reply.raw.end()
      }
    },
    isWritable() {
      return reply.raw.writable
    },
  }
}

/** Output adapter backed by a detached generation job, independent of any HTTP subscriber. */
export function createJobOutput(emit, signal) {
  return {
    mode: 'job',
    begin() {},
    async write(eventName, data) {
      if (signal?.aborted) {
        return
      }
      await emit(eventName, data)
    },
    preStreamError() {},
    async streamError() {},
    end() {},
    isWritable() {
      return !signal?.aborted
    },
  }
}
