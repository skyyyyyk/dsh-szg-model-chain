/**
 * 「模型把工具参数写坏了」的分类回归（实测定位）。
 *
 * ## 事故
 *
 * 实测日志里的 `MALFORMED_RESPONSE` 样例全部落在同一个模型的两个账号上。
 * 旧分类把它当成 `route` ⇒ 又因 message 里出现 `workspace`（几乎都是
 * `default-workspace` 路径）被判成 `scope=account` ⇒ **给账号记冷却**。
 * 一个与账号毫无关系的生成缺陷，把可用账号打进冷宫，还白烧一个备用顺位。
 *
 * ## 判据来源（可复算）
 *
 * `MALFORMED_RESPONSE` 的唯一来源是 `dsh-llm-pi-ai` 在 `toolcall_end` 把
 * `argumentsError` 抛成 `LlmError(..., 'MALFORMED_RESPONSE')`；
 * `argumentsError` 由 `@earendil-works/pi-ai/dist/utils/json-parse.js` 的
 * `parseToolCallArguments` 组装，`Received arguments:` 只出现在那个文件里。
 * 也就是说：这条报文的含义永远是「模型产出的 tool-call 参数不是合法 JSON」。
 *
 * ## 期望
 *
 * `transient` + `scope=none`：原路有界重试，**不换账号、不换模型、不记冷却**。
 * 与官方口径一致（`EMPTY_RESPONSE` 同样是「模型这一发不可用」，也在
 * `DEFAULT_RETRYABLE_CODES` 里走重试）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, failureEvidence } from '../src/chain.ts'

/** 逐字取自实测报文：一个 read 调用被写成两个 JSON 对象。 */
const realStep17 = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "read": Unexpected non-whitespace character after JSON at position 145 (line 1 column 146)\n\n'
    + 'Received arguments:\n'
    + '{"file_path": "C:\\\\work\\\\demo-project\\\\docs\\\\CONTRACT.md", "limit": 82}'
    + '{"file_path": "C:\\\\work\\\\demo-project\\\\ui\\\\options.js", "limit": 120, "offset": 150}',
}

/**
 * 病态样本：**参数原文里带 ACCOUNT_SCOPED 关键词**（`workspace`）。
 * 这正是旧分类误判成 account 的原因（实测样例如是）。
 * 判据必须只看 `Received arguments:` 这个信封标记，不看参数内容。
 */
const realWorkspaceProse = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "read_image": Unexpected non-whitespace character after JSON at position 92 (line 1 column 93)\n\n'
    + 'Received arguments:\n'
    + '{"file_path": "C:\\\\work\\\\demo\\\\frames\\\\crop_left_t0.png"}'
    + '{"file_path": "C:\\\\work\\\\demo\\\\frames\\\\crop_right_t0.png", '
    + '"detail": "workspace privacy region plan"}',
}

/** 第二个对象是半截（实测样例如此）——同样只是「模型写坏了」，不是别的失败。 */
const realTruncatedSecond = {
  code: 'MALFORMED_RESPONSE',
  message: 'Tool call "pwsh": Unexpected non-whitespace character after JSON at position 319 (line 1 column 320)\n\n'
    + 'Received arguments:\n{"command": "$ErrorActionPreference=\'SilentlyContinue\'\\nWri',
}

test('真实报文：工具参数 JSON 解析失败 → transient / scope=none / 不降级', () => {
  for (const [label, failure] of [
    ['双对象（完整）', realStep17],
    ['双对象（参数含 workspace 散文）', realWorkspaceProse],
    ['双对象（第二个半截）', realTruncatedSecond],
  ]) {
    const c = classifyFailure(failure)
    assert.equal(c.kind, 'transient', label)
    assert.equal(c.scope, 'none', label + '：不能给账号记冷却')
    assert.equal(c.failover, false, label + '：不该换模型/账号')
  }
})

test('真实报文：不做成 workspace 关键词的误判（账号冷却是真实损害）', () => {
  // 旧逻辑：ACCOUNT_SCOPED 扫 message 命中 default-workspace ⇒ scope=account ⇒ 30 分钟冷却。
  const c = classifyFailure(realWorkspaceProse)
  assert.notEqual(c.scope, 'account')
  assert.equal(c.kind, 'transient')
})

test('pi-ai 的两种信封都认（toolcall_end 与 validation 两条组装路径）', () => {
  const validation = {
    code: 'MALFORMED_RESPONSE',
    message: 'Validation failed for tool "read":\n  - file_path: Expected string\n\n'
      + 'Received arguments:\n{\n  "file_path": 1\n}',
  }
  const c = classifyFailure(validation)
  assert.equal(c.kind, 'transient')
  assert.equal(c.scope, 'none')
  assert.equal(c.failover, false)
})

test('边界：只有前半句、没有 Received arguments 的 MALFORMED_RESPONSE 保持原有分类', () => {
  // 不是 pi-ai 的工具参数信封（换 provider 可能真能好），仍按 chainable 的既有语义处理。
  const c = classifyFailure({ code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages SSE contains invalid JSON' })
  assert.equal(c.kind, 'route')
  assert.equal(c.failover, true)
})

test('边界：参数原文里出现额度/上下文措辞，不得改判成 quota/context', () => {
  // 参数是任意用户内容（命令、文件路径、网页标题）——不许拿它的措辞当证据。
  const failure = {
    code: 'MALFORMED_RESPONSE',
    message: 'Tool call "pwsh": Unexpected non-whitespace character after JSON at position 40 (line 1 column 41)\n\n'
      + 'Received arguments:\n'
      + '{"command": "echo insufficient balance / quota exceeded / context length exceeded"}'
      + '{"command": "echo 余额不足 上下文超限"}',
  }
  const c = classifyFailure(failure)
  assert.equal(c.kind, 'transient', '参数散文不得改判成额度/上下文类')
  assert.equal(c.scope, 'none')
})

test('证据不受影响：code / 原文仍可读（审计要能查到到底写了什么）', () => {
  const e = failureEvidence(realStep17)
  assert.equal(e.code, 'MALFORMED_RESPONSE')
  assert.match(e.message, /Received arguments:/)
  assert.match(e.message, /CONTRACT\.md/)
})
