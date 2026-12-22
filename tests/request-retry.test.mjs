import test from 'node:test'
import assert from 'node:assert/strict'
import {
  fetchWithRetry,
  normalizeRequestRetries,
  parseRetryAfter,
} from '../server/upstream-retry.js'

const networkError = (code) =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) })

test('retries retryable network failures with exponential backoff', async () => {
  let calls = 0
  const waits = []
  const retries = []
  const response = await fetchWithRetry({
    retries: 2,
    random: () => 0.5,
    sleep: async (ms) => waits.push(ms),
    request: async () => {
      calls += 1
      if (calls < 3) {
        throw networkError('ECONNRESET')
      }
      return new Response('ok', { status: 200 })
    },
    onRetry: (info) => retries.push(info),
  })
  assert.equal(response.status, 200)
  assert.equal(calls, 3)
  assert.deepEqual(waits, [500, 1000])
  assert.deepEqual(
    retries.map((item) => [item.retry, item.retries]),
    [
      [1, 2],
      [2, 2],
    ]
  )
})

test('retries temporary HTTP responses and honors Retry-After', async () => {
  let calls = 0
  const waits = []
  const response = await fetchWithRetry({
    retries: 2,
    sleep: async (ms) => waits.push(ms),
    request: async () => {
      calls += 1
      if (calls === 1) {
        return new Response('busy', { status: 429, headers: { 'retry-after': '2' } })
      }
      if (calls === 2) {
        return new Response('busy', { status: 503, headers: { 'retry-after': '0' } })
      }
      return new Response('ok', { status: 200 })
    },
  })
  assert.equal(response.status, 200)
  assert.equal(calls, 3)
  assert.deepEqual(waits, [2000, 0])
})

test('returns non-retryable HTTP responses without retrying', async () => {
  let calls = 0
  const response = await fetchWithRetry({
    retries: 3,
    request: async () => {
      calls += 1
      return new Response('bad request', { status: 400 })
    },
  })
  assert.equal(response.status, 400)
  assert.equal(calls, 1)
})

test('returns the final response after exhausting configured retries', async () => {
  let calls = 0
  const response = await fetchWithRetry({
    retries: 1,
    sleep: async () => {},
    request: async () => {
      calls += 1
      return new Response('busy', { status: 503 })
    },
  })
  assert.equal(response.status, 503)
  assert.equal(calls, 2)
})

test('returns immediately when Retry-After exceeds the wait budget', async () => {
  let calls = 0
  const waits = []
  const response = await fetchWithRetry({
    retries: 2,
    sleep: async (ms) => waits.push(ms),
    request: async () => {
      calls += 1
      return new Response('busy', { status: 503, headers: { 'retry-after': '31' } })
    },
  })
  assert.equal(response.status, 503)
  assert.equal(calls, 1)
  assert.deepEqual(waits, [])
})

test('stops before a retry that would exceed the wait budget', async () => {
  let calls = 0
  const waits = []
  const response = await fetchWithRetry({
    retries: 2,
    sleep: async (ms) => waits.push(ms),
    request: async () => {
      calls += 1
      return new Response('busy', {
        status: 503,
        headers: { 'retry-after': calls === 1 ? '30' : '1' },
      })
    },
  })
  assert.equal(response.status, 503)
  assert.equal(calls, 2)
  assert.deepEqual(waits, [30000])
})

test('does not retry permanent network errors', async () => {
  const error = networkError('CERT_HAS_EXPIRED')
  let calls = 0
  await assert.rejects(
    fetchWithRetry({
      retries: 3,
      sleep: async () => {},
      request: async () => {
        calls += 1
        throw error
      },
    }),
    (value) => value === error
  )
  assert.equal(calls, 1)
})

test('stops retrying when the caller aborts during the wait', async () => {
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(
    fetchWithRetry({
      retries: 3,
      signal: controller.signal,
      sleep: async () => controller.abort(new Error('stop')),
      request: async () => {
        calls += 1
        return new Response('busy', { status: 503 })
      },
    }),
    /stop/
  )
  assert.equal(calls, 1)
})

test('normalizes retry counts within the supported range', () => {
  assert.equal(normalizeRequestRetries(0), 0)
  assert.equal(normalizeRequestRetries(5), 5)
  assert.equal(normalizeRequestRetries(-1), null)
  assert.equal(normalizeRequestRetries(6), null)
  assert.equal(normalizeRequestRetries(1.5), null)
  assert.equal(normalizeRequestRetries('2'), null)
})

test('parses Retry-After seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('2', 0), 2000)
  assert.equal(parseRetryAfter('Thu, 01 Jan 1970 00:00:03 GMT', 0), 3000)
  assert.equal(parseRetryAfter('not-a-date', 0), null)
  assert.equal(parseRetryAfter(null, 0), null)
})

