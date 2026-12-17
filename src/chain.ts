/**
 * 多模型使用顺序 · 链语义（纯逻辑，零宿主依赖、零 I/O）。
 *
 * 设计目标：主模型额度耗尽 / 鉴权失效时自动切换备用模型。
 * 保真的部分：
 *   · **链 = 主模型之后的备选序列**（不含主模型）：主模型是配置权威，链是降级序列；
 *   · **去重按 (provider, model)**、去空白、剥引号、跳过空条目、条目数量上限；
 *   · **切换判据 = 「此路不通」**（额度 / 配额 / 鉴权 / 套餐不含 / 上游拒绝），
 *     而**瞬时类**（限流 / 5xx / 网络抖动 / 空响应）**不切换**——它们交给既有退避重试链。
 *
 * 刻意改进的部分（dsh 平台比 szg 更干净的地方）：
 *   · **存储形态 = 结构化条目数组**，不再是扁平字符串：szg 用
 *     `provider|model,...` 扁平串是因为它的设置回写走「行级受控回写」，
 *     列表值会被 `_fmt_yaml_value` 退化成 Python repr 再被 YAML 读回成字符串
 *     （语义静默漂移）。dsh 的 settings 服务原生支持嵌套/数组字段，
 *     扁平串这一层为了绕开旧平台限制而存在的复杂度**不需要带过来**。
 *     扁平串仅作为**输入容错形态**保留（用户手贴 / 从 szg 迁移粘贴）。
 *   · **provider 必填**：dsh 的路由标识是 `provider` + `model` 两个字段
 *     （`GenerateOptions.provider` 不可省略），没有 szg 那种「按模型名反查供应商」
 *     的兜底——那是 szg 自研 LLM 客户端的私有逻辑，dsh 内核不提供。
 *
 * @module dsh-szg-model-chain/chain
 */

import type { ChainEntry } from './protocol.ts'

/** 条目上限：每条都会参与降级尝试，实际用得上的远不到这个数。 */
export const MAX_ENTRIES = 12
/** 单字段长度上限（防超长值落盘）。 */
export const MAX_FIELD_LEN = 200

/**
 * 「此路不通」失败码 —— 命中即按链切换。
 *
 * ★分类依据（dsh 内核源码实测，不是猜的）：
 *   · `@deepseek-ai/dsh-llm/lib/types/retry-policy.js` 的 `DEFAULT_RETRYABLE_CODES`
 *     = `EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT` ⇒ 这五个正是
 *     **瞬时类**，官方 `dsh-llm-retry` 会自己退避重试，我**绝不能**在这里切换
 *     （否则等于把「限流」降级成「换个更差的模型」）。
 *   · 其余码来自各 adapter 的 `classify*Error`：`AUTH`(401/403) / `QUOTA` / `AUTH`…
 *     —— 重发多少次都不会恢复，切换才有意义。
 */
export const CHAINABLE_CODES: readonly string[] = [
  // 额度 / 计费
  'QUOTA',
  'ACCOUNT_QUOTA',
  // 鉴权 / 凭据
  'AUTH',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  // 路由 / 目录
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'INVALID_CONFIG',
  // 请求被上游拒绝（套餐不含该模型 / 该模型不支持本次内容）
  'INVALID_REQUEST',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
  // 上游返回畸形响应（换一个通道往往就正常了）
  'MALFORMED_RESPONSE',
  'INVALID_RESPONSE',
  // pi-ai 的兜底终态（terminal pending/deferred）

  // 坏掉的 replay 状态绑定在具体 provider/model 上（同 route 必复现，换 route 即绕开）
  'INVALID_REPLAY_STATE',
] as const

/**
 * 交给**专属恢复机制**的失败码 —— 明确不切换。
 *
 * 这两个码各有官方插件负责，且它们的恢复动作本身比「换模型」更正确：
 *   · `CONTEXT_WINDOW_EXCEEDED` → `@deepseek-ai/dsh-compaction-basic` 会压缩历史后
 *     重试（切换模型只是把问题推给一个上下文更大的模型，且丢掉压缩语义）；
 *   · `IMAGE_OFFLOAD_REQUIRED` → `@deepseek-ai/dsh-compaction-image-offload` 会把最老的
 *     图片换成占位符后重试。
 * 我在这两个码上**主动 next() 委托**（见 index.ts 的「下游优先」姿态），
 * 与官方 `dsh-llm-retry` 的 always 模式同款做法。
 */
export const DELEGATED_CODES: readonly string[] = [
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
] as const

/** 用户取消 / 主动中止：既不是「此路不通」也不是瞬时错误，不切换。 */
export const ABORTED_CODES: readonly string[] = ['ABORTED'] as const

/**
 * 去空白 + 剥外层引号（用户手贴 YAML/JSON 片段时常见）。
 * @param value - 原始值。
 * @returns 清理后的字符串。
 */
export function clean(value: unknown): string {
  let text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  text = text.trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1)
  }
  return text.trim()
}

/**
 * 规范化一条链条目。
 * @param provider - 供应商路由。
 * @param model - 模型 id。
 * @returns 规范化条目；model 为空视为非法（由 {@link parseChain} 丢弃）。
 */
export function normalizeEntry(provider: unknown, model: unknown): ChainEntry {
  return {
    provider: clean(provider).slice(0, MAX_FIELD_LEN),
    model: clean(model).slice(0, MAX_FIELD_LEN),
  }
}

/**
 * 单条原始条目 → 规范化条目（容错三种形态）。
 *
 * 接受 `{provider, model}` / `"provider|model"` / `"model"`。
 * ★"model" 单串形态**保留但缺 provider** —— 它不是合法条目（dsh 要求 provider），
 * 解析时会被丢弃；保留这条分支只是为了让「用户从 szg 贴过来的扁平串」
 * 不会因为形态不同而整串炸掉（逐条容错，坏的丢一条而不是全丢）。
 * @param raw - 原始条目。
 * @returns 规范化条目。
 */
export function oneEntry(raw: unknown): ChainEntry {
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>
    const entry = normalizeEntry(record['provider'], record['model'] ?? record['id'] ?? record['name'])
    const effort = record['reasoningEffort']
    if (effort === null) entry.reasoningEffort = null
    else if (typeof effort === 'string' && effort.trim()) entry.reasoningEffort = effort.trim().slice(0, MAX_FIELD_LEN)
    return entry
  }
  const text = clean(raw)
  if (text.length === 0) return { provider: '', model: '' }
  const bar = text.indexOf('|')
  if (bar >= 0) return normalizeEntry(text.slice(0, bar), text.slice(bar + 1))
  return normalizeEntry('', text)
}

/**
 * 原始值 → 链条目列表（顺序即使用顺序）。
 *
 * 容错形态：结构化数组（权威形态）／扁平串 `provider|model,...`／JSON 数组串。
 * **解析失败/非法条目一律跳过，绝不抛错、绝不猜测**（缺信息时保持空，由调用方
 * 按「链为空 = 不切换」处置）——与 szg `parse_chain` 同款纪律。
 * 去重按 `(provider, model)` 精确去重；上游条目上限 {@link MAX_ENTRIES}。
 * @param raw - 原始值（数组或串）。
 * @returns 规范化、去重、限长后的条目列表。
 */
export function parseChain(raw: unknown): ChainEntry[] {
  let sequence: unknown[] | null = null
  if (Array.isArray(raw)) {
    sequence = raw
  } else if (typeof raw === 'string') {
    const text = clean(raw)
    if (text.length === 0) return []
    if (text.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(text)
        if (Array.isArray(parsed)) sequence = parsed
      } catch {
        sequence = null
      }
    }
    if (sequence === null) sequence = text.split(',')
  } else {
    return []
  }

  const out: ChainEntry[] = []
  const seen = new Set<string>()
  for (const item of sequence) {
    const entry = oneEntry(item)
    // provider 与 model 都必填：dsh 的路由是二元组，缺一不可请求。
    if (entry.provider.length === 0 || entry.model.length === 0) continue
    const key = `${entry.provider}\u0000${entry.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
    if (out.length >= MAX_ENTRIES) break
  }
  return out
}

/**
 * 条目列表 → 扁平字符串（与 {@link parseChain} 严格互逆；审计/日志/复制用）。
 * @param entries - 条目列表（或任何 {@link parseChain} 可接受的形态）。
 * @returns `provider|model,provider|model`。
 */
export function formatChain(entries: unknown): string {
  const parsed = parseChain(entries)
  return parsed.some(entry => entry.reasoningEffort !== undefined) ? JSON.stringify(parsed) : parsed.map(entry => `${entry.provider}|${entry.model}`).join(',')
}

/**
 * 单条目人类可读文案（日志 / 通知 / 面板标题共用，防多处拼串漂移）。
 * @param entry - 链条目。
 * @returns `provider / model`。
 */
export function describeEntry(entry: ChainEntry | null | undefined): string {
  if (entry === null || entry === undefined) return '（未设置）'
  const provider = clean(entry.provider)
  const model = clean(entry.model)
  if (provider.length === 0 && model.length === 0) return '（未设置）'
  const label = provider.length > 0 ? `${provider} / ${model}` : model
  return entry.reasoningEffort === undefined ? label : `${label}（思考：${entry.reasoningEffort === null ? '目标默认' : entry.reasoningEffort}）`
}

/**
 * 整链人类可读文案（用于通知 / 日志 / 面板摘要）。
 * @param entries - 条目列表（或任何 {@link parseChain} 可接受的形态）。
 * @returns `1.ark / xxx → 2.zhipu / yyy`；空链返回空串。
 */
export function describeChain(entries: unknown): string {
  return parseChain(entries)
    .map((entry, index) => `${index + 1}.${describeEntry(entry)}`)
    .join(' → ')
}

/**
 * 路由标识（`provider/model`），用于日志与审计。
 * @param provider - 供应商路由。
 * @param model - 模型 id。
 * @returns 可读路由串。
 */
export function routeLabel(provider: string, model: string): string {
  const p = clean(provider)
  const m = clean(model)
  if (p.length === 0) return m
  return `${p}/${m}`
}

/**
 * 失败码 → 是否按链切换（「此路不通，走下一路」）。
 *
 * 判据三档（顺序即优先级）：
 *   ① 瞬时类（官方 `retryableCodes` 五码）⇒ **不切换**（交给 `dsh-llm-retry` 自己退避）；
 *   ② 专属恢复码（`DELEGATED_CODES`）⇒ **不切换**（交给官方 compaction / image-offload）；
 *   ③ 用户取消 ⇒ **不切换**；
 *   ④ 其余：命中 {@link CHAINABLE_CODES} ⇒ 切换；`HTTP_4xx`（上游 4xx 拒绝）⇒ 切换；
 *      未收录的其他码 ⇒ **不切换**并留痕（信息不足时不擅自降级——宁可如实失败，
 *      也不把质量悄悄换掉）。
 * @param code - `LlmFailure.code`（宿主实测形如 `QUOTA` / `AUTH` / `RATE_LIMIT`）。
 * @returns 是否应触发链式切换。
 */
export { failureEvidence, redactFailureText } from './failure.ts'
import { classifyEvidence, type FailureClassification } from './failure.ts'
export type { FailureClassification } from './failure.ts'
export function classifyFailure(raw: unknown): FailureClassification { return classifyEvidence(raw, CHAINABLE_CODES) }
export function shouldFailover(failure: unknown): boolean { return classifyFailure(failure).failover }

/**
 * 瞬时类失败码（官方 normal 模式的默认 `retryableCodes`）。
 *
 * ★这份名单是**从内核源码抄来的对照表**，不是我的判断：
 * 见 `@deepseek-ai/dsh-llm/lib/types/retry-policy.js` 的 `DEFAULT_RETRYABLE_CODES`。
 * 用户若在自己的 provider profile 里改了 `retryPolicy.retryableCodes`，
 * 命中集合会随之偏移——我这里只做「官方默认口径」的保守判断（不切换永远比误切换安全）。
 */
export const INSTANT_CODES: ReadonlySet<string> = new Set([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

/**
 * HTTP 兜底码里**属于瞬时类**的状态码 —— 即使以 `HTTP_<status>` 形态出现也不切换。
 *
 * ★为什么需要这一条：adapter 的分类器用的是**正则优先级**（`dsh-llm-pi-ai` 的
 *   `classifyPiAiError`：先判 401/403 → 配额 → **429/rate-limit** → 413 → 400 → 5xx…
 *   → 兜底 `HTTP_${status}`），所以 429 正常会被判成 `RATE_LIMIT`；但 408 之类
 *   没有专门分支的状态码可能落到 `HTTP_408`。这类状态码语义上是「稍后重试就好」，
 *   与 5xx 同类，**不该**被我的「4xx 即此路不通」兜底规则误收。
 *   —— 本机测试 `tests/chain.spec.mjs` 抓到过这个误收（HTTP_429 判成可切换）。
 */
const INSTANT_HTTP_CODES: ReadonlySet<string> = new Set(['HTTP_408', 'HTTP_429'])

/**
 * 在链上找**下一个可尝试**的条目。
 *
 * 跳过规则（每条都有实证理由）：
 *   · 与**当前路由相同**的条目 → 跳过（切到自己等于没切，会白撞一次）；
 *   · 本回合已尝试过的条目 → 跳过（`tried` 由调用方按回合维护：候选耗尽即如实失败，
 *     不做「同一死路反复撞」的无意义循环——szg 侧的铁律）；
 *   · model 为空的条目（不该出现，防御）。
 * @param entries - 链条目列表。
 * @param currentProvider - 当前路由的供应商。
 * @param currentModel - 当前路由的模型。
 * @param tried - 本回合已尝试过的条目键集合（`provider\u0000model`）。
 * @returns 命中的条目与其链上下标（0 起）；无候选时返回 null。
 */
export function nextCandidate(
  entries: readonly ChainEntry[],
  currentProvider: string,
  currentModel: string,
  tried: ReadonlySet<string>,
): { entry: ChainEntry; index: number } | null {
  const current = `${clean(currentProvider)}\u0000${clean(currentModel)}`
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    const key = `${entry.provider}\u0000${entry.model}`
    if (key === current) continue
    if (tried.has(key)) continue
    if (entry.model.length === 0 || entry.provider.length === 0) continue
    return { entry, index }
  }
  return null
}
