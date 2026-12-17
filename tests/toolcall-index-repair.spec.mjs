/**
 * 工具调用索引修复的回归：实测流片段 → 重编号 → 宿主按 index 归档后必须得到两个完整 JSON。
 *
 * 用的是从上游实测抓到的畸形流形态（两个调用都带
 * index=0，参数增量块不带 id），可以逐字节复现事故。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reindexSseText, SseReindexer, newReindexState, reindexToolCalls } from '../src/toolcall-repair.ts'

/** 实测畸形流：两个调用共用 index=0。 */
const malformed = [
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"type":"function","id":"call_a","function":{"name":"read_a","arguments":""}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"p\\": 1}"}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"type":"function","id":"call_b","function":{"name":"read_b","arguments":""}}]}}]}',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"p\\": 2}"}}]}}]}',
  '',
  'data: [DONE]',
  '',
].join('\n')

/** 把 SSE 文本按「宿主累加器」的方式归档：index → 拼接后的参数串。 */
function reassemble(text) {
  const acc = new Map()
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload.startsWith('{')) continue
    const obj = JSON.parse(payload)
    for (const choice of obj.choices ?? []) {
      for (const call of choice.delta?.tool_calls ?? []) {
        const key = typeof call.index === 'number' ? call.index : 0
        acc.set(key, (acc.get(key) ?? '') + (call.function?.arguments ?? ''))
      }
    }
  }
  return acc
}

test('畸形流（两个调用都 index=0）重编号后拆成两个独立块', () => {
  const before = reassemble(malformed)
  assert.equal(before.size, 1, '前提：原始流会让宿主只建一个块')
  assert.throws(() => JSON.parse(before.get(0)), /Unexpected non-whitespace character after JSON/)

  const { text, collisions } = reindexSseText(malformed)
  assert.equal(collisions, 1, '检测到一次 index 冲突')

  const after = reassemble(text)
  assert.equal(after.size, 2, '拆成两个块')
  assert.deepEqual(JSON.parse(after.get(0)), { p: 1 })
  assert.deepEqual(JSON.parse(after.get(1)), { p: 2 })
})

test('正常流零改动（索引本来就是 0,1）', () => {
  const healthy = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"a","arguments":"{}"}}]}}]}',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"b","arguments":"{}"}}]}}]}',
    '',
  ].join('\n')
  const { text, repaired, collisions } = reindexSseText(healthy)
  assert.equal(collisions, 0)
  assert.equal(repaired, 0)
  assert.equal(text, healthy, '逐字节不变')
})

test('参数原文不被改写（含换行转义与中文）', () => {
  const tricky = '{"command": "写一行\\n中文 $env:x", "n": [1,2]}'
  const payload = JSON.stringify({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { arguments: tricky } }] } }],
  })
  const stream = `data: ${payload}\ndata: [DONE]\n`
  const { text } = reindexSseText(stream)
  const first = text.split('\n')[0].slice(5).trim()
  const arg = JSON.parse(first).choices[0].delta.tool_calls[0].function.arguments
  assert.equal(arg, tricky, '参数字节一致')
})

test('字符串里出现 }{ 不会被误判（只按 id 判冲突）', () => {
  const state = newReindexState()
  reindexToolCalls([{ index: 0, id: 'c1', function: { arguments: '{"a":"}{"}' } }], state)
  reindexToolCalls([{ index: 1, id: 'c2', function: { arguments: '{"b":2}' } }], state)
  assert.equal(state.collisions, 0)
  assert.equal(state.next, 2)
})

test('流式切块（半个行）也能修复', () => {
  const chunks = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"a","function":{"arguments":"{}"}}]}}]}\n',
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"b","function":{"arguments":"{\\"x\\":1}"}}]}}]}\n',
  ]
  const r = new SseReindexer()
  const out = chunks.map((c) => r.push(c)).join('') + r.flush()
  const acc = reassemble(out)
  assert.equal(acc.size, 2)
  assert.deepEqual(JSON.parse(acc.get(1)), { x: 1 })
})
