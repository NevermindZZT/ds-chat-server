import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

async function fixture() {
  let source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const marker = "    return {\n      inject: ['slots', 'locale'],"
  assert.equal(source.split(marker).length, 2)
  source = source.replace(marker, "    globalThis.__frameTest = { persistentFrame, applyFrameTarget, handleFrameMessage, updateFrameSession, markFrameReady }\n" + marker)
  let load
  class Element {
    constructor(tag) { this.tag = tag; this.style = {}; this.children = []; this.attrs = {}; this.contentWindow = { calls: [], postMessage(...args) { this.calls.push(args) } } }
    setAttribute(key, value) { this.attrs[key] = value }
    getAttribute(key) { return this.attrs[key] ?? null }
    set src(value) { this.attrs.src = value }
    appendChild(child) { this.children.push(child); child.parent = this }
    replaceWith(next) { const i = this.parent.children.indexOf(this); assert.notEqual(i, -1); this.parent.children[i] = next; next.parent = this.parent }
    addEventListener(event, fn) { if (event === 'load') this.onLoad = fn }
  }
  const body = new Element('body')
  const timers = []
  const context = {
    URL,
    URLSearchParams,
    setTimeout: (fn) => {
      timers.push(fn)
      return timers.length
    },
    document: { body, createElement: tag => new Element(tag) },
    window: { __ModuleLoader__: { load(definition) { load = definition.factory } } },
  }
  runInNewContext(source, context)
  load(name => { assert.equal(name, 'react'); return { createElement() {} } })
  return {
    ...context.__frameTest,
    runTimers() {
      for (const fn of timers.splice(0)) {
        fn()
      }
    },
  }
}

test('reload replaces the document even when src is unchanged', async () => {
  const f = await fixture()
  const src = 'https://chat.example/#dshToken=example'
  f.persistentFrame.src = src
  f.applyFrameTarget({ src, revision: 0 })
  const original = f.persistentFrame.frame
  f.applyFrameTarget({ src, revision: 0 })
  assert.equal(f.persistentFrame.frame, original)
  f.persistentFrame.reloading = true
  f.persistentFrame.requestRevision = 1
  f.applyFrameTarget({ src, revision: 1 })
  assert.notEqual(f.persistentFrame.frame, original)
  assert.equal(f.persistentFrame.frame.getAttribute('src'), src)
  assert.equal(f.persistentFrame.reloading, false)
  const calls = f.persistentFrame.frame.contentWindow.calls.length
  f.persistentFrame.frame.onLoad()
  assert.equal(f.persistentFrame.frame.contentWindow.calls.length, calls + 1)
})

test('stale target and stale or foreign frame messages are rejected', async () => {
  const f = await fixture()
  const src = 'https://chat.example/'
  f.persistentFrame.src = src
  f.applyFrameTarget({ src, revision: 0 })
  const oldWindow = f.persistentFrame.frame.contentWindow
  f.persistentFrame.reloading = true
  f.persistentFrame.requestRevision = 2
  f.handleFrameMessage({ source: oldWindow, origin: 'https://chat.example', data: { type: 'dsh-chat-session', sessionId: 'stale' } })
  f.applyFrameTarget({ src: src + '#older', revision: 1 })
  assert.equal(f.persistentFrame.frame.contentWindow, oldWindow)
  assert.equal(f.persistentFrame.reloading, true)
  assert.equal(f.persistentFrame.sessionId, '')
  f.applyFrameTarget({ src, revision: 2 })
  const current = f.persistentFrame.frame.contentWindow
  f.handleFrameMessage({ source: oldWindow, origin: 'https://chat.example', data: { type: 'dsh-chat-session', sessionId: 'old' } })
  f.handleFrameMessage({ source: current, origin: 'https://elsewhere.example', data: { type: 'dsh-chat-session', sessionId: 'foreign' } })
  assert.equal(f.persistentFrame.sessionId, '')
  f.handleFrameMessage({ source: current, origin: 'https://chat.example', data: { type: 'dsh-chat-session', sessionId: 'current' } })
  assert.equal(f.persistentFrame.sessionId, 'current')
})

test('the loading skeleton stays until the chat page reports itself', async () => {
  const f = await fixture()
  const src = 'https://chat.example/#dshToken=example'
  f.persistentFrame.src = src
  f.applyFrameTarget({ src, revision: 0 })
  assert.equal(f.persistentFrame.ready, false)
  f.persistentFrame.frame.onLoad()
  // A page that never posts its session must not be hidden forever.
  assert.equal(f.persistentFrame.ready, false)
  f.runTimers()
  assert.equal(f.persistentFrame.ready, true)
})

test('a session message reveals the frame and a new document covers it again', async () => {
  const f = await fixture()
  const src = 'https://chat.example/'
  f.persistentFrame.src = src
  f.applyFrameTarget({ src, revision: 0 })
  const current = f.persistentFrame.frame.contentWindow
  f.handleFrameMessage({ source: current, origin: 'https://chat.example', data: { type: 'dsh-chat-session', sessionId: 'session-1' } })
  assert.equal(f.persistentFrame.ready, true)
  f.persistentFrame.reloading = true
  f.persistentFrame.requestRevision = 1
  f.applyFrameTarget({ src, revision: 1 })
  assert.equal(f.persistentFrame.ready, false)
  f.persistentFrame.frame.onLoad()
  f.runTimers()
  assert.equal(f.persistentFrame.ready, true)
})
