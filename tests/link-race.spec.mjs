/** Delayed HTTP must never roll back a newer SSE state; disposal is terminal. */
import assert from 'node:assert/strict'
import { createChainLink } from '../src/client/link.ts'
const pending = []
let eventSource
let intervalId = 0
const listeners = new Map()
const saved = { window: globalThis.window, document: globalThis.document, EventSource: globalThis.EventSource, fetch: globalThis.fetch }
globalThis.window = { setInterval: () => ++intervalId, clearInterval() {}, clearTimeout() {} }
globalThis.document = { hidden: false, addEventListener: (type, callback) => listeners.set(type, callback), removeEventListener: type => listeners.delete(type) }
globalThis.fetch = () => new Promise(resolve => pending.push(resolve))
globalThis.EventSource = class {
  handlers = new Map()
  constructor() { eventSource = this }
  addEventListener(type, callback) { this.handlers.set(type, callback) }
  close() { this.closed = true }
  push(state) { this.handlers.get('state')({ data: JSON.stringify({ ok: true, ...state }) }) }
}
const response = state => ({ json: async () => ({ ok: true, ...state }) })
const tick = async () => { await new Promise(resolve => setImmediate(resolve)) }
try {
  const link = createChainLink()
  const fresh = { enabled: true, sessions: [{ sessionId: 'test', activeIdx: 2 }] }
  eventSource.push(fresh)
  pending.shift()(response({ enabled: false, sessions: [] }))
  await tick()
  assert.equal(link.state.getSnapshot().data.enabled, true)
  assert.equal(link.state.getSnapshot().data.sessions[0].activeIdx, 2)
  link.save(false, [])
  assert.equal(pending.length, 1)
  link.save(false, [])
  assert.equal(pending.length, 1, 'duplicate writes are guarded')
  eventSource.push({ enabled: false, sessions: [] })
  pending.shift()(response(fresh))
  await tick()
  assert.equal(link.state.getSnapshot().data.enabled, false, 'late write reply cannot resurrect failover')
  assert.equal(link.state.getSnapshot().saving, false)
  assert.equal(pending.length, 1, 'refresh after a raced write')
  const latest = link.state.getSnapshot()
  link.dispose()
  pending.shift()(response(fresh))
  await tick()
  assert.equal(link.state.getSnapshot(), latest, 'no post-disposal publications')
  assert.equal(eventSource.closed, true)
  assert.equal(listeners.size, 0)
  console.log('PASS transport: SSE beats delayed GET/POST, write guard, refresh and disposal')
} finally {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete globalThis[key]
    else globalThis[key] = value
  }
}
