/**
 * 状态落盘 + 会话运行时契约测试（用临时目录，不碰真实 $DSH_HOME）。
 *
 * 跑法：`node tests/store.spec.mjs`
 *
 * @module dsh-szg-model-chain/tests/store.spec
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChainRuntime } from '../src/runtime.ts'
import { ChainStore } from '../src/store.ts'

let passed = 0
const failures = []
const tempRoots = []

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

/** 建一个临时 dsh home。 */
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'szg-model-chain-'))
  tempRoots.push(dir)
  return dir
}

/** 建一个带默认参数的 store。 */
function makeStore(dir) {
  return new ChainStore(dir, { maxEntries: 12, auditCompactAt: 100, auditKeep: 5 })
}

console.log('状态落盘（store.ts）')

test('出厂状态：功能关闭 + 空链（保守默认）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  const state = store.current()
  assert.equal(state.chainEnabled, false)
  assert.deepEqual(state.entries, [])
  assert.deepEqual(store.activeEntries(), [], '关闭时 activeEntries 必须为空')
})

test('保存后立即可读（同进程内热生效）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.save({ chainEnabled: true, entries: [{ provider: 'ark', model: 'm1' }] }, 'web')
  const state = store.current()
  assert.equal(state.chainEnabled, true)
  assert.deepEqual(state.entries, [{ provider: 'ark', model: 'm1' }])
  assert.equal(state.source, 'web')
  assert.ok(state.updatedAt.length > 0, 'updatedAt 应被写入')
})

test('文件真的落盘且内容可解析（原子写产物存在）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.save({ chainEnabled: true, entries: 'ark|m1,zhipu|m2' }, 'web')
  const file = join(dir, 'szg-model-chain', 'chain.json')
  assert.equal(existsSync(file), true, 'chain.json 应存在')
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parsed.chainEnabled, true)
  assert.deepEqual(parsed.entries, [{ provider: 'ark', model: 'm1' }, { provider: 'zhipu', model: 'm2' }])
  assert.equal(existsSync(`${file}.tmp`), false, '临时文件必须已被 rename 掉')
})

test('外部编辑文件后热重载（mtime/size 变化即重读）', async () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.save({ chainEnabled: false, entries: [] }, 'web')
  const file = join(dir, 'szg-model-chain', 'chain.json')
  // 模拟「用户手工编辑配置文件」：内容全换，尺寸必变。
  writeFileSync(file, `${JSON.stringify({
    chainEnabled: true,
    entries: [{ provider: 'kimi', model: 'k3' }],
    updatedAt: new Date().toISOString(),
    source: 'manual',
  }, null, 2)}\n`, 'utf8')
  const state = store.current()
  assert.equal(state.chainEnabled, true)
  assert.deepEqual(state.entries, [{ provider: 'kimi', model: 'k3' }])
  assert.equal(store.activeEntries().length, 1)
})

test('坏 JSON 不清空已知良好状态（静默失去降级能力是最坏的失败）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.save({ chainEnabled: true, entries: [{ provider: 'ark', model: 'm1' }] }, 'web')
  const file = join(dir, 'szg-model-chain', 'chain.json')
  writeFileSync(file, '{ 这不是 JSON', 'utf8')
  const state = store.current()
  // 内容坏了 → 保持上一次的已知良好状态（仍然开启、仍有一条），而不是退化成空链。
  assert.equal(state.chainEnabled, true)
  assert.equal(state.entries.length, 1)
})

test('功能关闭时 activeEntries 为空（开关收口在 store 一处）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.save({ chainEnabled: false, entries: [{ provider: 'ark', model: 'm1' }] }, 'web')
  assert.equal(store.current().entries.length, 1, '链本身仍然保留（配置不丢）')
  assert.deepEqual(store.activeEntries(), [], '但生效链为空 ⇒ 不会切换')
})

test('条目上限由 store 收口（配置 maxEntries 生效）', () => {
  const dir = tempHome()
  const store = new ChainStore(dir, { maxEntries: 2, auditCompactAt: 100, auditKeep: 5 })
  store.save({
    chainEnabled: true,
    entries: [
      { provider: 'a', model: '1' },
      { provider: 'b', model: '2' },
      { provider: 'c', model: '3' },
    ],
  }, 'web')
  assert.equal(store.current().entries.length, 2)
})

test('审计：追加与读取（新→旧）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  for (const code of ['QUOTA', 'AUTH']) {
    store.appendSwitch({
      time: new Date().toISOString(), sessionId: 's1', from: 'a/m', to: 'b/n', ordinal: 1, code, message: 'x',
    })
  }
  const recent = store.recentSwitches(10)
  assert.equal(recent.length, 2)
  assert.equal(recent[0].code, 'AUTH', '最近一条应排在最前')
  assert.equal(store.switchCount(), 2)
})

test('审计：超过阈值自动压缩，行数有界（阈值 + 保留数）', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  for (let index = 0; index < 120; index += 1) {
    store.appendSwitch({
      time: new Date().toISOString(), sessionId: 's1', from: 'a/m', to: 'b/n', ordinal: 1, code: `C${String(index)}`, message: '',
    })
  }
  const count = store.switchCount()
  // 有界性才是真正要守的性质：每超阈值一次就压到 keep 条，所以行数上界 = 阈值 + 保留数。
  // （不是「压到只剩 keep 条」——那样每追加一条都要重写文件，代价荒谬。）
  assert.ok(count <= 100 + 5, `压缩后行数应不超过 阈值+保留数，实际 ${String(count)}`)
  assert.ok(count < 120, `压缩确实发生过（否则 120 行原样堆积），实际 ${String(count)}`)
  const recent = store.recentSwitches(1)
  assert.equal(recent[0].code, 'C119', '最近一条必须保住')
})

test('审计：单行残片不影响其余行', () => {
  const dir = tempHome()
  const store = makeStore(dir)
  store.appendSwitch({ time: 't', sessionId: 's', from: 'a', to: 'b', ordinal: 1, code: 'QUOTA', message: '' })
  const file = join(dir, 'szg-model-chain', 'switches.jsonl')
  writeFileSync(file, `${readFileSync(file, 'utf8')}{ 半截\n`, 'utf8')
  assert.equal(store.recentSwitches(10).length, 1)
})

console.log('\n会话运行时（runtime.ts）')

test('新会话：无降级态、无 origin、无尝试记录', () => {
  const runtime = new ChainRuntime()
  assert.equal(runtime.activeEntry('s1'), null)
  assert.equal(runtime.originOf('s1'), null)
  assert.equal(runtime.triedCount('s1'), 0)
  assert.deepEqual(runtime.degradedSessions(), [])
})

test('origin 只记第一次（多级降级时起始路由不被覆盖）', () => {
  const runtime = new ChainRuntime()
  runtime.rememberOrigin('s1', 'ark', 'main')
  runtime.rememberOrigin('s1', 'zhipu', 'backup1')
  assert.deepEqual(runtime.originOf('s1'), { provider: 'ark', model: 'main' })
})

test('切换成功后进入降级态，且出现在 degradedSessions', () => {
  const runtime = new ChainRuntime()
  runtime.markSwitched('s1', { provider: 'zhipu', model: 'glm' }, 2, 'QUOTA')
  assert.deepEqual(runtime.activeEntry('s1'), { provider: 'zhipu', model: 'glm' })
  const degraded = runtime.degradedSessions()
  assert.equal(degraded.length, 1)
  assert.equal(degraded[0].activeIdx, 2)
  assert.equal(degraded[0].lastCode, 'QUOTA')
  assert.equal(runtime.switchCount, 1)
})

test('只列真正降级的会话（未切换的不进列表，防误报「功能已生效」）', () => {
  const runtime = new ChainRuntime()
  runtime.markTried('s1', { provider: 'a', model: 'b' })
  assert.deepEqual(runtime.degradedSessions(), [], '仅「尝试过」不算已切换')
})

test('回合起点复位：清尝试记录并回到主模型，但保留 origin', () => {
  const runtime = new ChainRuntime()
  runtime.rememberOrigin('s1', 'ark', 'main')
  runtime.markTried('s1', { provider: 'a', model: 'b' })
  runtime.markSwitched('s1', { provider: 'zhipu', model: 'glm' }, 1, 'QUOTA')
  const restored = runtime.resetForNewTurn('s1')
  assert.equal(restored, true, '从降级态恢复应返回 true')
  assert.equal(runtime.activeEntry('s1'), null)
  assert.equal(runtime.triedCount('s1'), 0)
  // ★origin 必须留着：它是「回合起点把内核手里的备用路由拉回主模型」的落点。
  //   若此处一并清掉，下一轮的 agent/request 就没有可回的目标，会话会被永久留在备用模型上。
  assert.deepEqual(runtime.originOf('s1'), { provider: 'ark', model: 'main' }, 'origin 不该被复位清掉')
  assert.equal(runtime.resetForNewTurn('s1'), false, '本来就没降级 ⇒ 返回 false')
})

test('clear 清掉全部（含 origin）——用户手动换模型后交权', () => {
  const runtime = new ChainRuntime()
  runtime.rememberOrigin('s1', 'ark', 'main')
  runtime.markSwitched('s1', { provider: 'zhipu', model: 'glm' }, 1, 'QUOTA')
  runtime.clear('s1')
  assert.equal(runtime.originOf('s1'), null)
  assert.equal(runtime.activeEntry('s1'), null)
  runtime.markSwitched('s2', { provider: 'p', model: 'm' }, 1, 'QUOTA')
  runtime.clear()
  assert.deepEqual(runtime.degradedSessions(), [])
})

test('会话之间互相隔离（一个降级不影响另一个）', () => {
  const runtime = new ChainRuntime()
  runtime.markSwitched('s1', { provider: 'zhipu', model: 'glm' }, 1, 'QUOTA')
  assert.equal(runtime.activeEntry('s2'), null)
  assert.equal(runtime.degradedSessions().length, 1)
})

test('triedSet 对未知会话返回空集合（不建状态、不抛错）', () => {
  const runtime = new ChainRuntime()
  assert.equal(runtime.triedSet('nobody').size, 0)
})

// 清理临时目录（幂等；失败也不该影响测试结论）。
for (const dir of tempRoots) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 临时目录清理失败无关紧要（系统会回收 temp）。
  }
}

console.log(`\n${String(passed)} 通过 / ${String(failures.length)} 失败`)
if (failures.length > 0) {
  console.log('\n失败用例：')
  for (const row of failures) console.log(`  · ${row.name}\n    ${row.error.stack ?? row.error.message}`)
  process.exitCode = 1
}
