/**
 * 订阅账号池规格（P2）：族展开 / 冷却表 / 失败归属判定。
 *
 * 跑法：`node tests/subscriptions.spec.mjs`
 * 这些是**决策逻辑**的判据；跨插件的文件契约需在实际 profile 里另行验收。
 *
 * @module dsh-szg-model-chain/tests/subscriptions
 */

import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Subscriptions, parseResetAt, COOLDOWN_MS } from '../src/subscriptions.ts'
import { classifyEvidence } from '../src/failure.ts'
import { CHAINABLE_CODES, failureEvidence } from '../src/chain.ts'

let checks = 0
let failures = 0
/** 断言。 */
function ok(condition, label, detail = '') {
  checks += 1
  if (condition) return
  failures += 1
  console.error(`✗ ${label}${detail === '' ? '' : ` — ${detail}`}`)
}
/** 等值断言。 */
function equal(actual, expected, label) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  ok(left === right, label, `实际 ${left} / 期望 ${right}`)
}

/** 造一个临时 home（含 families.json）。 */
function home(families) {
  const dir = mkdtempSync(join(tmpdir(), 'szg-p2-'))
  mkdirSync(join(dir, 'szg-accounts'), { recursive: true })
  mkdirSync(join(dir, 'szg-model-chain'), { recursive: true })
  if (families !== null) {
    writeFileSync(join(dir, 'szg-accounts', 'families.json'), JSON.stringify({ version: 1, families }), 'utf8')
  }
  return dir
}

const FAMILY = {
  'orbit': {
    baseRoute: 'orbit',
  displayName: 'Orbit',
    accounts: [
    { route: 'orbit', credentialRef: 'PRIMARY_API_KEY', role: 'primary', priority: 50, enabled: true },
    { route: 'orbit2', credentialRef: 'OVERFLOW_API_KEY_1', role: 'overflow', priority: 49, enabled: true },
    { route: 'orbit3', credentialRef: 'OVERFLOW_API_KEY_2', role: 'overflow', priority: 48, enabled: false },
    ],
  },
}

// ── 1. 族读取与展开 ──
const pool = new Subscriptions(home(FAMILY))
equal(Object.keys(pool.families()), ['orbit'], '读到族')
const chain = [{ provider: 'orbit', model: 'model-x', reasoningEffort: 'max' }]
const expanded = pool.expand(chain)
equal(expanded.map(entry => entry.provider), ['orbit', 'orbit2'], '展开：本账号在前、启用的兄弟账号紧随其后（停用的 orbit3 被跳过）')
equal(expanded[1].model, 'model-x', '兄弟账号用**同一个模型**')
equal(expanded[1].reasoningEffort, 'max', '兄弟账号继承同一思考档位')
equal(pool.expand([{ provider: 'zhipu', model: 'glm-4.7' }]).length, 1, '非族路由不展开（原有链行为不变）')
const noFamily = new Subscriptions(home(null))
equal(noFamily.expand(chain).length, 1, 'families.json 缺失时退化为原样（不抛错）')

// ── 2. 冷却：记入 / 跳过 / 到期 ──
const now = Date.parse('2026-10-14T00:30:00Z')
const record = pool.record('orbit', 'usage-window', '订阅窗口受限', 'Weekly limit reached; resets at 2026-10-14T03:00:00Z', now)
equal(record.state, 'cooldown', '记入冷却')
equal(record.until, Date.parse('2026-10-14T03:00:00Z'), '冷却到上游给的重置时间（而不是默认 30 分钟）')
equal(record.failures, 1, '失败计数从 1 开始')
const cooled = pool.expand(chain, now)
equal(cooled.map(entry => entry.provider), ['orbit', 'orbit2'], '冷却账号自己仍在序列里（展开不擅自删原条目）')
ok(pool.cooling('orbit', now) !== null, 'cooling 能查到')
ok(pool.cooling('orbit', Date.parse('2026-10-14T03:00:01Z')) === null, '过了重置时间即自动解除（无需清理任务）')
equal(pool.expand([{ provider: 'orbit2', model: 'model-x' }], now).map(entry => entry.provider), ['orbit2'], '从溢出账号往外展开时，冷却中的主账号被跳过')
// 两个账号都冷却 → 无可用兄弟
pool.record('orbit2', 'auth', '鉴权失败', 'Invalid credential', now)
equal(pool.expand([{ provider: 'orbit', model: 'm' }], now).map(entry => entry.provider), ['orbit'], '全族冷却时不硬塞任何账号')
const authRecord = pool.cooling('orbit2', now)
equal(authRecord?.until, now + COOLDOWN_MS.auth, '鉴权失败按 24 小时冷却（不会自愈，别频繁重试）')
pool.clear('orbit2')
ok(pool.cooling('orbit2', now) === null, 'clear 能立即解除冷却')

// ── 3. 失败归属（scope）──
const scopeOf = (evidence) => classifyEvidence(evidence, CHAINABLE_CODES).scope
equal(scopeOf({ code: 'INVALID_REQUEST', status: 400, message: "This Go model requires Global regions. Select Global in your workspace's Privacy settings" }), 'account', '区域/工作区策略 → account（换账号有意义）')
equal(scopeOf({ code: 'INVALID_REQUEST', status: 400, message: 'unsupported reasoning effort: max' }), 'model', '能力不兼容 → model（换账号白搭）')
equal(scopeOf({ code: 'HTTP_429', status: 429, message: 'Weekly usage limit reached' }), 'account', '用量窗口 → account')
equal(scopeOf({ code: 'HTTP_429', status: 429, message: 'Insufficient balance' }), 'account', '计费额度 → account')
equal(scopeOf({ code: 'HTTP_500', status: 500, message: 'upstream 502 bad gateway' }), 'none', '瞬时错误 → none（原路重试，不换账号也不记冷却）')
equal(scopeOf({ code: 'ABORTED', message: 'request aborted' }), 'none', '取消 → none')
ok(typeof failureEvidence === 'function', '证据抽取函数可用')

// ── 3b. 账号**区域策略**的原因必须可执行 ──
// 实测报文：上游 400 + 这段 message。旧逻辑落到通用 route 分支，
// 冷却原因显示成「路由/请求能力不兼容；并非额度耗尽」——用户看不出要去控制台选 Global。
const regionEvidence = {
  code: 'INVALID_REQUEST',
  upstreamCode: 'server_error',
  status: 400,
  message: "Upstream request failed: This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it.",
}
const region = classifyEvidence(regionEvidence, CHAINABLE_CODES)
ok(region.reason.includes('Privacy') && region.reason.includes('Global'), '区域策略的原因直接给出控制台动作', region.reason)
ok(!region.reason.includes('路由/请求能力不兼容'), '区域策略不再复用通用 route 文案', region.reason)
equal(region.kind, 'route', '区域策略仍走 route 类（下游处置不变）')
equal(region.scope, 'account', '区域策略归属账号级（换同族账号有效）')
equal(region.failover, true, '区域策略允许切换')
const genericRoute = classifyEvidence({ code: 'INVALID_REQUEST', status: 400, message: 'unsupported reasoning effort: max' }, CHAINABLE_CODES)
equal(genericRoute.reason, '路由/请求能力不兼容；并非额度耗尽', '其它 route 失败仍用通用文案（没被新分支吃掉）')
equal(genericRoute.scope, 'model', '能力不兼容仍是模型级')

// ── 4. siblingOf：起始账号冷却时，回同族哪条路由（实测缺陷的修复判据）──
//
// 现场：acme 主账号冷却，同族 acme2 可用；旧实现不选兄弟账号，
// 而是把会话留在**另一家的备用模型** orbit3 上（用户报「没切回触发之前的模型」）。
const POOL = {
  acme: {
    baseRoute: 'acme',
  displayName: 'Acme',
    accounts: [
      { route: 'acme', credentialRef: 'A', role: 'primary', priority: 100, enabled: true },
      { route: 'acme2', credentialRef: 'B', role: 'overflow', priority: 49, enabled: true, models: ['model-x'] },
      { route: 'acme3', credentialRef: 'C', role: 'overflow', priority: 80, enabled: true, models: ['claude-fable-5'] },
      { route: 'acme4', credentialRef: 'D', role: 'overflow', priority: 90, enabled: false },
    ],
  },
}
const pool2 = new Subscriptions(home(POOL))
equal(pool2.siblingOf('acme', 'model-x')?.route, 'acme2',
  'siblingOf：选覆盖该模型、启用中的同族账号')
equal(pool2.siblingOf('acme', 'claude-fable-5')?.route, 'acme3',
  'siblingOf：按模型覆盖选择（不把 deepseek 的账号硬塞给 claude）')
equal(pool2.siblingOf('acme', 'no-such-model'), null,
  'siblingOf：没有账号覆盖该模型时返回 null（宁可不回，也不发必 403 的请求）')
ok(pool2.siblingOf('zhipu', 'glm-4.7') === null, 'siblingOf：非族路由返回 null')
equal(pool2.expand([{ provider: 'acme', model: 'model-x' }]).map(entry => entry.provider),
  ['acme', 'acme2'],
  'expand：冷却/不覆盖该模型的兄弟账号都不展开')
pool2.record('acme2', 'auth', '鉴权失败', 'Invalid credential')
ok(pool2.siblingOf('acme', 'model-x') === null,
  'siblingOf：唯一覆盖该模型的兄弟也在冷却 ⇒ 返回 null（调用方回起始路由）')

console.log(`\n订阅账号池规格：${String(checks)} 项断言，${String(failures)} 项失败`)
if (failures > 0) process.exitCode = 1
