/** Exercise the shipped Client factory and session-scoped badge contribution. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
let factory
const styles = []
const context = {
  window: { __ModuleLoader__: { load: entry => { factory = entry.factory } } },
  document: { querySelector: () => null, createElement: () => ({ dataset: {}, set textContent(value) { styles.push(value) } }), head: { appendChild() {} } },
  console,
}
runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), context)
const exports = factory(spec => {
  if (spec === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) }
  if (spec === 'react') return {}
  throw new Error(`Unexpected module ${spec}`)
})
// The transport is covered separately; keep this factory test offline.
context.window = undefined
const registrations = []
const effects = []
exports.apply({ get: () => ({ inject: (_name, setup) => setup(), register: (options, Component) => registrations.push({ options, Component }) }), effect: setup => { effects.push(setup) } })
const badge = registrations.find(row => row.options.id === 'szg-model-chain-status')
assert.ok(badge, 'additive dock entry registered')
assert.equal(badge.options.name, 'conversation.composer.dock')
assert.equal(badge.options.order, 20)
const snapshot = { status: 'ready', data: { enabled: true, sessions: [{ sessionId: 'a', activeIdx: 2, activeEntry: { provider: 'openrouter', model: 'deepseek/test' } }] } }
const render = (sessionId, value = snapshot) => badge.Component({ sessionId, useChainState: selector => selector(value) })
const view = render('a')
assert.equal(view.props.children, '多模型使用顺序功能已开启 · 当前使用模型为顺位 2 · openrouter · deepseek/test')
assert.equal(view.props['data-chain-session'], 'a')
assert.equal(view.props['data-chain-ordinal'], 2)
assert.equal(render('b'), null, 'another session does not inherit the badge')
assert.equal(render('a', { ...snapshot, data: { ...snapshot.data, enabled: false } }), null)
assert.equal(render('a', { ...snapshot, data: { ...snapshot.data, sessions: [] } }), null)
assert.equal(render('a', { ...snapshot, status: 'error' }), null)
assert.equal(render('a', { ...snapshot, data: { ...snapshot.data, sessions: [{ sessionId: 'a', activeIdx: 0, activeEntry: null, pendingIdx: 1 }] } }), null, 'pending candidate must not claim success')
assert.ok(styles.join('\n').includes('.szgmc-status-badge'))
for (const setup of effects) { const dispose = setup(); if (typeof dispose === 'function') dispose() }
console.log('PASS badge: registration, exact szg copy, session isolation, disabled/reset/error/pending hidden, styles and disposal')
