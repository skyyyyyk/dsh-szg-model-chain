/**
 * 链语义契约测试（纯逻辑，不需要宿主）。
 *
 * 守护的是「迁移是否保真」：szg `szg/core/model_chain.py` 的行为每一条都要有对应断言，
 * 且 dsh 侧的差异（结构化存储、provider 必填）也要被显式钉住——差异是设计决定，
 * 必须写下来，否则下次有人「顺手兼容一下」就会把纪律改掉。
 *
 * 跑法：`node tests/chain.spec.mjs`
 *
 * @module dsh-szg-model-chain/tests/chain.spec
 */

import assert from 'node:assert/strict'
import {
  CHAINABLE_CODES,
  DELEGATED_CODES,
  INSTANT_CODES,
  MAX_ENTRIES,
  describeChain,
  describeEntry,
  formatChain,
  nextCandidate,
  parseChain,
  routeLabel,
  shouldFailover,
} from '../src/chain.ts'

let passed = 0
const failures = []

/** 跑一个用例并记账。 */
function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error.message}`)
  }
}

console.log('链语义（chain.ts）')

// ── 解析 ───────────────────────────────────────────────────────────────────
test('结构化数组：保留顺序，provider 与 model 都留下', () => {
  const entries = parseChain([
    { provider: 'ark', model: 'model-x' },
    { provider: 'zhipu', model: 'glm-4.7' },
  ])
  assert.deepEqual(entries, [
    { provider: 'ark', model: 'model-x' },
    { provider: 'zhipu', model: 'glm-4.7' },
  ])
})

test('扁平串（szg 迁移粘贴形态）：逐条容错解析', () => {
  assert.deepEqual(parseChain('ark|m1,zhipu|m2'), [
    { provider: 'ark', model: 'm1' },
    { provider: 'zhipu', model: 'm2' },
  ])
})

test('扁平串里的空白与引号被清理', () => {
  assert.deepEqual(parseChain('  ark | m1 , "zhipu|m2" '), [
    { provider: 'ark', model: 'm1' },
    { provider: 'zhipu', model: 'm2' },
  ])
})

test('JSON 数组串也可解析（历史/手写容错）', () => {
  assert.deepEqual(parseChain('[{"provider":"a","model":"b"}]'), [{ provider: 'a', model: 'b' }])
})

// ★差异点：dsh 的路由是 (provider, model) 二元组，缺 provider 无法请求。
test('缺 provider 的条目被丢弃（dsh 侧刻意的差异：provider 必填）', () => {
  assert.deepEqual(parseChain('bare-model'), [])
  assert.deepEqual(parseChain([{ model: 'x' }]), [])
  assert.deepEqual(parseChain([{ provider: 'a', model: '' }]), [])
})

test('按 (provider, model) 精确去重，且保留首次出现的位置', () => {
  assert.deepEqual(parseChain([
    { provider: 'a', model: 'm' },
    { provider: 'b', model: 'm' },
    { provider: 'a', model: 'm' },
  ]), [
    { provider: 'a', model: 'm' },
    { provider: 'b', model: 'm' },
  ])
})

test('非法输入一律返回空数组（不抛错、不猜测）', () => {
  assert.deepEqual(parseChain(null), [])
  assert.deepEqual(parseChain(undefined), [])
  assert.deepEqual(parseChain(''), [])
  assert.deepEqual(parseChain('   '), [])
  assert.deepEqual(parseChain(42), [])
  assert.deepEqual(parseChain({ provider: 'a' }), [])
})

test(`条目数量被硬上限 ${String(MAX_ENTRIES)} 截断`, () => {
  const many = Array.from({ length: MAX_ENTRIES + 5 }, (_value, index) => ({ provider: 'p', model: `m${String(index)}` }))
  assert.equal(parseChain(many).length, MAX_ENTRIES)
})

test('parseChain 与 formatChain 往返互逆', () => {
  const raw = 'ark|m1,zhipu|m2'
  assert.equal(formatChain(parseChain(raw)), raw)
  assert.equal(formatChain('  ark | m1 , ark|m1 '), 'ark|m1')
})

// ── 描述文案 ───────────────────────────────────────────────────────────────
test('describeEntry / describeChain / routeLabel 文案稳定', () => {
  assert.equal(describeEntry({ provider: 'ark', model: 'm' }), 'ark / m')
  assert.equal(describeEntry(null), '（未设置）')
  assert.equal(describeEntry({ provider: '', model: 'm' }), 'm')
  assert.equal(describeChain([{ provider: 'a', model: 'm1' }, { provider: 'b', model: 'm2' }]), '1.a / m1 → 2.b / m2')
  assert.equal(describeChain([]), '')
  assert.equal(routeLabel('ark', 'm'), 'ark/m')
})

// ── 切换判据（★最核心的一条） ──────────────────────────────────────────────
test('「此路不通」类失败触发切换', () => {
  for (const code of CHAINABLE_CODES) {
    assert.equal(shouldFailover(code), true, `${code} 应当触发切换`)
  }
})

test('瞬时类失败绝不触发切换（交给官方 dsh-llm-retry 退避重试）', () => {
  for (const code of INSTANT_CODES) {
    assert.equal(shouldFailover(code), false, `${code} 不该触发切换`)
  }
})

test('专属恢复码主动让位（不代表「此路不通」）', () => {
  for (const code of DELEGATED_CODES) {
    assert.equal(shouldFailover(code), false, `${code} 应交给官方恢复机制`)
  }
})

test('用户取消 / 未知码不切换（信息不足时不擅自降级）', () => {
  assert.equal(shouldFailover('ABORTED'), false)
  assert.equal(shouldFailover('WHATEVER_NEW_CODE'), false)
  assert.equal(shouldFailover(''), false)
  assert.equal(shouldFailover(undefined), false)
})

test('上游不明确 4xx 不盲切，仅明确鉴权可切换', () => {
  assert.equal(shouldFailover('HTTP_403'), true)
  assert.equal(shouldFailover('HTTP_400'), false)
  assert.equal(shouldFailover('HTTP_404'), false)
  assert.equal(shouldFailover('HTTP_429'), false, '429 是限流（瞬时类），不该切换')
  assert.equal(shouldFailover('HTTP_500'), false, '5xx 是服务端抖动（瞬时类），不该切换')
})

test('失败码大小写/空白不敏感', () => {
  assert.equal(shouldFailover(' quota '), true)
  assert.equal(shouldFailover('rate_limit'), false)
})

// ── 候选选择 ───────────────────────────────────────────────────────────────
const CHAIN = [
  { provider: 'ark', model: 'm1' },
  { provider: 'zhipu', model: 'm2' },
  { provider: 'kimi', model: 'm3' },
]

test('跳过与当前路由相同的条目（切到自己等于没切）', () => {
  const hit = nextCandidate(CHAIN, 'ark', 'm1', new Set())
  assert.deepEqual(hit, { entry: { provider: 'zhipu', model: 'm2' }, index: 1 })
})

test('跳过本回合已尝试过的条目（不撞同一死路）', () => {
  const tried = new Set(['zhipu\u0000m2'])
  const hit = nextCandidate(CHAIN, 'ark', 'm1', tried)
  assert.deepEqual(hit, { entry: { provider: 'kimi', model: 'm3' }, index: 2 })
})

test('候选耗尽返回 null（如实失败，不做无意义循环）', () => {
  const tried = new Set(['zhipu\u0000m2', 'kimi\u0000m3'])
  assert.equal(nextCandidate(CHAIN, 'ark', 'm1', tried), null)
})

test('首条即命中时返回链上下标 0', () => {
  const hit = nextCandidate(CHAIN, 'other', 'other', new Set())
  assert.deepEqual(hit, { entry: { provider: 'ark', model: 'm1' }, index: 0 })
})

test('空链永远没有候选', () => {
  assert.equal(nextCandidate([], 'ark', 'm1', new Set()), null)
})

// ── 判据与内核默认口径的一致性（防漂移） ────────────────────────────────────
test('INSTANT_CODES 与内核 DEFAULT_RETRYABLE_CODES 逐字一致（5 个）', () => {
  // ★这份名单必须与 @deepseek-ai/dsh-llm/lib/types/retry-policy.js 的
  //   DEFAULT_RETRYABLE_CODES 保持一致；内核升级后若变了，这里要跟着改。
  assert.deepEqual([...INSTANT_CODES].sort(), ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'].sort())
})

test('判据集合无交集（瞬时类 / 专属恢复 / 可切换 互斥）', () => {
  for (const code of INSTANT_CODES) assert.equal(CHAINABLE_CODES.includes(code), false, `${code} 同时出现在两档`)
  for (const code of DELEGATED_CODES) assert.equal(CHAINABLE_CODES.includes(code), false, `${code} 同时出现在两档`)
})

console.log(`\n${String(passed)} 通过 / ${String(failures.length)} 失败`)
if (failures.length > 0) {
  console.log('\n失败用例：')
  for (const row of failures) console.log(`  · ${row.name}\n    ${row.error.stack ?? row.error.message}`)
  process.exitCode = 1
}
