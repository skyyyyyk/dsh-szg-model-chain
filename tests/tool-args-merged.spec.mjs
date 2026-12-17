/**
 * 「并行 tool-call 被上游合并」的形态细分与复发升级回归（实测定位）。
 *
 * ## 事故
 *
 * `Tool call "browser_status": Unexpected non-whitespace character after JSON at position 2
 * (line 1 column 3)\n\nReceived arguments:\n{}{"action": "list"}`
 *
 * 旧分类只认「模型这一发写坏了」⇒ `transient` + 原路重试。但这条的两个特征都不是「随机手抖」：
 *   ① 参数是 `{}` 后**再接**一个完整对象 —— 这是**并行 tool-call 被合进同一个块**的指纹；
 *   ② 同一 (turn, step) 连撞 3 次（实测日志里连续三次），
 *      同一路由稳定复现 = 确定性缺陷。
 * 原路重试把 `wsMaxRetries` 次预算烧在同一条坏路上，最后还是失败 —— 这正是本轮体验。
 *
 * ## 期望
 *
 * · 形态细分：`{…}{…}` / `{}{…}` → `toolArgs === 'merged'`；半截/非法转义 → `'malformed'`。
 * · 分类仍是 `transient` + `scope=none`（**不记账号冷却**，这一点不能回退）。
 * · 参数原文里的 `}{` 是字符串内容时**不得**误判成合并型（命令/正文里花括号是常态）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure } from '../src/chain.ts'

/** 实测报文（逐字取自失败日志）。 */
const reportedBrowserStatus = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "browser_status": Unexpected non-whitespace character after JSON at position 2 (line 1 column 3)\n\n'
    + 'Received arguments:\n{}{"action": "list"}',
}

/** 真正的并行双调用被合并（两个完整 queries 对象相连）。 */
const mergedTwoQueries = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "web_search": Unexpected non-whitespace character after JSON at position 154 (line 1 column 155)\n\n'
    + 'Received arguments:\n'
    + '{"queries": ["A 甲", "A 乙"]}'
    + '{"queries": ["B 甲", "B 乙"]}',
}

/** 半截形态（156/162 条）：第二个对象没写完。 */
const truncatedSecond = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "pwsh": Unexpected non-whitespace character after JSON at position 319 (line 1 column 320)\n\n'
    + 'Received arguments:\n{"command": "$ErrorActionPreference=\'SilentlyContinue\'\\nWri',
}

test('本轮报的 {}{...} 判成 merged（不是随机写坏）', () => {
  const c = classifyFailure(reportedBrowserStatus)
  assert.equal(c.toolArgs, 'merged')
  assert.equal(c.kind, 'transient', '仍走原路重试：首发可能自愈')
  assert.equal(c.scope, 'none', '绝不给账号记冷却')
  assert.equal(c.failover, false)
})

test('两个完整对象相连也判成 merged', () => {
  const c = classifyFailure(mergedTwoQueries)
  assert.equal(c.toolArgs, 'merged')
  assert.equal(c.scope, 'none')
})

test('半截参数判成 malformed（模型这一发手抖，不是合并）', () => {
  const c = classifyFailure(truncatedSecond)
  assert.equal(c.toolArgs, 'malformed')
  assert.equal(c.kind, 'transient')
  assert.equal(c.scope, 'none')
})

test('参数里的字符串内容含 }{ 时不得误判成合并（括号深度扫描而非正则）', () => {
  const inString = {
    code: 'MALFORMED_RESPONSE',
    message: 'Tool call "pwsh": Unexpected non-whitespace character after JSON at position 88 (line 1 column 89)\n\n'
      + 'Received arguments:\n'
      + '{"command": "echo \\"a}{b\\" ; echo \\"{}\\"", "description": "print braces"',
  }
  const c = classifyFailure(inString)
  assert.notEqual(c.toolArgs, 'merged', '字符串里的 }{ 不是两个对象')
})

test('嵌套对象不得被当成顶层第二个对象', () => {
  const nested = {
    code: 'MALFORMED_RESPONSE',
    message: 'Tool call "x": Unexpected non-whitespace character at position 30\n\n'
      + 'Received arguments:\n{"a": {"b": 1}, "c": 2',
  }
  const c = classifyFailure(nested)
  assert.equal(c.toolArgs, 'malformed')
})

test('合并型的 reason 说明「换路由」，malformed 说明「原路重试」', () => {
  assert.match(classifyFailure(reportedBrowserStatus).reason, /换路由/)
  assert.match(classifyFailure(truncatedSecond).reason, /原路重试/)
})

test('非工具参数类失败不带 toolArgs（不污染既有分类）', () => {
  const c = classifyFailure({ code: 'RATE_LIMIT', message: 'rate limited' })
  assert.equal(c.toolArgs, undefined)
  assert.equal(c.kind, 'transient')
})
