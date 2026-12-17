/**
 * 端到端：真的 fetch 一个畸形 SSE 响应，走 installToolCallIndexRepair 的包装层，
 * 断言下游拿到的是「两个 index 各自的完整参数」，且响应头不再带 content-encoding。
 *
 * 这里不碰网络：注入一个返回 SSE 的假 fetch，证明包装层只在 http(s) SSE 上生效。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installToolCallIndexRepair } from '../src/toolcall-repair.ts'

const sse = [
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read_a","arguments":"{\\"p\\":1}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"b","function":{"name":"read_b","arguments":"{\\"p\\":2}"}}]}}]}',
  '',
  'data: [DONE]',
  '',
].join('\n')

function fakeFetch(body, contentType) {
  return async () => new Response(body, {
    status: 200,
    headers: { 'content-type': contentType, 'content-encoding': 'gzip', 'content-length': '999' },
  })
}

async function collect(response) {
  const text = await response.text()
  const acc = new Map()
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload.startsWith('{')) continue
    for (const choice of JSON.parse(payload).choices ?? []) {
      for (const call of choice.delta?.tool_calls ?? []) {
        const key = call.index
        acc.set(key, (acc.get(key) ?? '') + (call.function?.arguments ?? ''))
      }
    }
  }
  return acc
}

test('SSE 响应被重编号，且 content-encoding 被剥掉', async () => {
  const original = globalThis.fetch
  let restored = false
  const ctx = { effect: (fn) => { restored = fn } }
  installToolCallIndexRepair(ctx, { fetchImpl: fakeFetch(sse, 'text/event-stream; charset=utf-8') })
  try {
    const response = await globalThis.fetch('https://example.invalid/v1/chat/completions')
    assert.equal(response.headers.get('content-encoding'), null, '不能再声称 gzip')
    assert.equal(response.headers.get('content-length'), null)
    const acc = await collect(response)
    assert.equal(acc.size, 2)
    assert.deepEqual(JSON.parse(acc.get(0)), { p: 1 })
    assert.deepEqual(JSON.parse(acc.get(1)), { p: 2 })
  } finally {
    globalThis.fetch = original
    restored()
  }
})

test('非 SSE 响应原样透传（不碰字节、不碰头）', async () => {
  const original = globalThis.fetch
  const ctx = { effect: () => () => {} }
  installToolCallIndexRepair(ctx, { fetchImpl: fakeFetch('{"ok":true}', 'application/json') })
  try {
    const response = await globalThis.fetch('https://example.invalid/v1/models')
    assert.equal(response.headers.get('content-encoding'), 'gzip', '非 SSE 不改头')
    assert.equal(await response.text(), '{"ok":true}')
  } finally {
    globalThis.fetch = original
  }
})
