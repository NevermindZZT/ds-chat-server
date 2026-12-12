import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseCredentialKey } from '@deepseek-ai/dsh-credentials'
import { apply } from '../index.js'

const BASE_URL_RECORD = 'dsh-chat-server/base-url'

function harness() {
  const records = new Map()
  const warnings = []
  let handler
  const ctx = {
    get() {
      return undefined
    },
    credentials: {
      async readRecord(key) {
        parseCredentialKey(key)
        return records.get(key)
      },
      async modifyRecord(key, fn) {
        parseCredentialKey(key)
        const value = await fn(records.get(key))
        records.set(key, value)
        return value
      },
      async deleteRecord(key) {
        parseCredentialKey(key)
        records.delete(key)
      },
    },
    connection: { fetch: { register(options) { handler = options.fetch; return () => {} } } },
    skills: { registerProvider() {} },
    effect(fn) {
      return fn()
    },
    emit() {},
    logger: { warn(message) { warnings.push(message) } },
  }
  apply(ctx, { baseUrl: 'http://127.0.0.1:3000' })
  return {
    warnings,
    stored: () => records.get(BASE_URL_RECORD)?.payload,
    async call(action, payload = {}) {
      const response = await handler(
        new Request('http://localhost/api/dsh-chat-server/plugin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, ...payload }),
        })
      )
      return { status: response.status, body: await response.json() }
    },
  }
}

test('a local network address needs the private-network opt-in', async () => {
  const plugin = harness()
  const answer = await plugin.call('save-settings', { baseUrl: 'http://192.168.31.61:10093' })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error.code, 'invalid-base-url')
  assert.equal(answer.body.error.detail, 'base-url-http-local')
  assert.equal(plugin.stored(), undefined)
})

test('the opt-in stores a local network address over plain HTTP', async () => {
  const plugin = harness()
  const saved = await plugin.call('save-settings', {
    baseUrl: 'http://192.168.31.61:10093',
    allowPrivateNetwork: true,
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.value.baseUrl, 'http://192.168.31.61:10093')
  assert.equal(saved.body.value.allowPrivateNetwork, true)
  assert.deepEqual(plugin.stored(), {
    baseUrl: 'http://192.168.31.61:10093',
    showRightSidebar: true,
    allowPrivateNetwork: true,
  })
  const settings = await plugin.call('get-settings')
  assert.equal(settings.status, 200)
  assert.equal(settings.body.value.baseUrl, 'http://192.168.31.61:10093')
  assert.equal(settings.body.value.allowPrivateNetwork, true)
})

test('the opt-in cannot be switched off while a local HTTP address is stored', async () => {
  const plugin = harness()
  await plugin.call('save-settings', {
    baseUrl: 'http://192.168.31.61:10093',
    allowPrivateNetwork: true,
  })
  const answer = await plugin.call('save-settings', { allowPrivateNetwork: false })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error.detail, 'base-url-http-local-stored')
  assert.equal(plugin.stored().allowPrivateNetwork, true)
  assert.equal(plugin.stored().baseUrl, 'http://192.168.31.61:10093')
})

test('a public address must use HTTPS even with the opt-in', async () => {
  const plugin = harness()
  const answer = await plugin.call('save-settings', {
    baseUrl: 'http://chat.example.com:3000',
    allowPrivateNetwork: true,
  })
  assert.equal(answer.status, 400)
  assert.equal(answer.body.error.detail, 'base-url-http-public')
  assert.equal(plugin.stored(), undefined)
})

test('loopback HTTP still saves without the opt-in', async () => {
  const plugin = harness()
  const answer = await plugin.call('save-settings', { baseUrl: 'http://127.0.0.1:3000/' })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.value.baseUrl, 'http://127.0.0.1:3000')
  assert.equal(answer.body.value.allowPrivateNetwork, false)
})

test('an unusable address reports a specific reason', async () => {
  const plugin = harness()
  const cases = [
    ['not a url', 'base-url-invalid'],
    ['ftp://127.0.0.1:3000', 'base-url-scheme'],
    ['https://user:secret@127.0.0.1:3000', 'base-url-components'],
    ['https://127.0.0.1:3000/?a=1', 'base-url-components'],
    ['   ', 'base-url-required'],
  ]
  for (const [baseUrl, detail] of cases) {
    const answer = await plugin.call('save-settings', { baseUrl })
    assert.equal(answer.status, 400, baseUrl)
    assert.equal(answer.body.error.code, 'invalid-base-url', baseUrl)
    assert.equal(answer.body.error.detail, detail, baseUrl)
  }
  assert.equal(plugin.stored(), undefined)
})
