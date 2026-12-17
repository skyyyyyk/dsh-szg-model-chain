/** Failure evidence is adapter data, never a prompt. Only the error envelope is inspected. */
export interface FailureEvidence {
  code: string; upstreamCode?: string; status?: number; message: string; retryAfterMs?: number
}
export interface FailureClassification {
  kind: 'abort' | 'context' | 'transient' | 'quota' | 'usage-window' | 'auth' | 'route' | 'unknown'
  reason: string; failover: boolean; websocket?: boolean
  /**
   * 失败的**归属**（P2 新增）：决定「换账号」还是「换模型」。
   *   · `account` —— 这条**路由/账号**的问题：额度窗口、计费额度、鉴权、工作区区域策略。
   *                 处置 = 给该账号记冷却，并优先换到**同族的下一个账号**（同模型）。
   *   · `model`   —— 这个**模型/协议**不兼容（例如不支持某思考档位）：换账号也白搭，直接换模型。
   *   · `none`    —— 瞬时/取消/上下文类：**原路重试**，既不该换账号也不该换模型。
   */
  scope: 'account' | 'model' | 'none'
  /**
   * 重试前的最小退避（毫秒）。只给「已知需要喘口气」的失败（如传输层被动断流）：
   * 默认退避 `wsInitialDelayMs × 2^n`（250ms 起）对连接被上游掐断的场景太短，
   * 立刻重发往往又撞同一堵墙。缺省 = 不设下限。
   */
  retryDelayMsFloor?: number
  /**
   * 工具参数坏掉时的**形态**（仅当判成 {@link FailureClassification} 的工具参数类失败时出现）。
   *
   *   · `merged`    —— 参数串是两个 JSON 对象首尾相接（`…}{…`、`{}…`）：网关把**并行
   *                    tool-call 合并**进同一个块了（不是模型写坏 JSON）。确定性缺陷，
   *                    同一路由重试有自愈机会（模型这发改串行就没事），但**复发就说明
   *                    该路由稳定复现**，再重试只会白烧请求 → 由调用方升级成「换路由」。
   *   · `malformed` —— 其余形态（半截、非法转义等）：模型这一发的随机生成缺陷，
   *                    原路有界重试即可，不该因此换路由。
   */
  toolArgs?: 'merged' | 'malformed'
}
const record = (x: unknown): Record<string, unknown> => typeof x === 'object' && x !== null ? x as Record<string, unknown> : {}
const text = (x: unknown) => typeof x === 'string' ? x.trim() : ''
/** Strip credentials before truncation; do not persist arbitrary upstream bodies or request context. */
export function redactFailureText(value: string): string {
  return value.replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[a-zA-Z0-9_-]+/g, '[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@').slice(0, 500)
}
export function failureEvidence(raw: unknown): FailureEvidence {
  const f = typeof raw === 'object' && raw !== null ? record(raw) : { code: raw }
  let message = text(f.message), envelope = record(f.error)
  // pi-ai puts `402: {"error": ...}` (or a root error object) in LlmFailure.message.
  // No recursive crawl: `context`, `request`, `details` may contain quoted older failures.
  if (message.length <= 16384) {
    const json = message.replace(/^(?:\d{3}\s*:\s*|Codex error:\s*)/i, '')
    if (json.startsWith('{')) try {
      const body = record(JSON.parse(json)); envelope = Object.keys(record(body.error)).length ? record(body.error) : body
    } catch { message = '' /* malformed JSON must not regex quoted request/context */ }
  } else if (/^(?:\d{3}\s*:\s*)?\{/.test(message)) message = ''
  const upstreamCode = text(envelope.code) || text(envelope.type)
  if (text(envelope.message)) message = text(envelope.message)
  else if (Object.keys(envelope).length) message = '' // never regex arbitrary serialized context
  const parsedStatus = /^\s*(\d{3})\s*:/.exec(text(f.message))?.[1] ?? /^HTTP_(\d{3})$/i.exec(text(f.code))?.[1]
  const status = typeof f.status === 'number' ? f.status : parsedStatus ? Number(parsedStatus) : undefined
  const retryAfterMs = typeof f.providerRetryAfterMs === 'number' && Number.isFinite(f.providerRetryAfterMs) ? Math.max(0, f.providerRetryAfterMs) : undefined
  return { code: text(f.code).toUpperCase(), upstreamCode: upstreamCode || undefined, status, message, retryAfterMs }
}
export function classifyEvidence(raw: unknown, chainable: readonly string[]): FailureClassification {
  const e = failureEvidence(raw), code = e.code, upstream = (e.upstreamCode ?? '').toUpperCase(), message = e.message
  const codes = [code, upstream]
  const has = (...values: string[]) => values.some(v => codes.includes(v))
  /**
   * 失败的归属判定（P2）：决定「换同族账号」还是「换模型」。
   *
   * ★`route` 类必须再分一次：实测两类 route 失败的处置完全相反——
   *   · **账号级**：`This Go model requires Global regions. Select Global in your workspace's
   *     Privacy settings`（区域/工作区策略）→ 换账号才有意义；
   *   · **模型级**：`unsupported reasoning effort`（能力不兼容）→ 换账号白搭，必须换模型。
   */
  const ACCOUNT_SCOPED = /region|privacy|workspace|entitlement|not subscribed|subscription|plan\b|区域|工作区|套餐/i
  const scopeOf = (kind: FailureClassification['kind']): FailureClassification['scope'] => {
    if (kind === 'auth' || kind === 'quota' || kind === 'usage-window') return 'account'
    if (kind === 'route') return ACCOUNT_SCOPED.test(message) || ACCOUNT_SCOPED.test(upstream) ? 'account' : 'model'
    return 'none'
  }
  const result = (kind: FailureClassification['kind'], reason: string, failover = false, retryDelayMsFloor?: number, toolArgs?: 'merged' | 'malformed'): FailureClassification => ({
    kind,
    reason,
    failover,
    scope: scopeOf(kind),
    ...(retryDelayMsFloor === undefined ? {} : { retryDelayMsFloor }),
    ...(toolArgs === undefined ? {} : { toolArgs }),
  })
  if (has('ABORTED')) return result('abort', '用户取消')
  /**
   * ★「模型把工具参数写坏了」：报文形如
   *   `Tool call "read": Unexpected non-whitespace character after JSON at position 145
   *   (line 1 column 146)\n\nReceived arguments:\n{...}{...}` —— 是 **pi-ai 解析模型产出的
   *   tool-call 参数失败**，不是供应商/账号/路由的问题。证据链：
   *     ① `MALFORMED_RESPONSE` 的来源是 `dsh-llm-pi-ai` 在 `toolcall_end` 把
   *        `argumentsError` 抛成 `LlmError(..., 'MALFORMED_RESPONSE')`；
   *        `Received arguments:` 这行字来自 pi-ai 的 `parseToolCallArguments`。
   *     ② 实测样例都落在同一模型的两个账号上，报文里是 `{obj1}{obj2}` 首尾相接 —— 模型把
   *        一个工具调用写成了两个 JSON 对象。这是**模型生成行为**，与账号无关。
   *     ③ 旧分类把它落到 `route`，再经 `scopeOf('route')` 的 `ACCOUNT_SCOPED` 正则扫 message ——
   *        而 message 里装着**工具参数原文**（文件路径、命令、网页标题等），可能含
   *        `workspace` 之类的词，从而被误判成 `scope=account`，给账号记冷却。
   *
   *   ★处置 = `transient`（原路有界重试，**不换账号、不换模型、不记冷却**）：
   *     与官方口径一致 —— `EMPTY_RESPONSE`（同样是「模型这一发产出了不可用的东西」）
   *     就在 `DEFAULT_RETRYABLE_CODES` 里，走重试而不是降级；换账号只是同一模型换个出口，
   *     对生成行为零帮助。
   *   ★位置刻意压在 `context`/鉴权/额度**之前**：这些规则的判据都是正则扫 message，
   *     而这里的 message 尾随的是**任意工具参数** —— 让参数原文去"证明"上下文超限或
   *     额度耗尽，是把噪音当证据。先认标记再分类，参数内容一律不进判据。
   */
  const TOOL_ARGS_MALFORMED = /^[ \t]*(?:Tool call "[^"]+"|Validation failed for tool "[^"]+"):[\s\S]*?\n[ \t]*\n[ \t]*Received arguments:/i
  if (TOOL_ARGS_MALFORMED.test(message)) {
    /**
     * ★形态细分：参数串里**出现两个 JSON 对象首尾相接**
     *   （`…}{…`，含 `{}…` 这种先空对象再接一个的）不是「模型手抖写坏」，而是
     *   上游把这些 tool-call delta 合进了同一个块 —— 实测样例里
     *   `{}{"action": "list"}` / 两个 `{"queries":[…]}` 直接相连就是这一形态。
     *   区分它有意义：合并型是**确定性缺陷**，同一路由下一发大概率复现，
     *   原路无界重试只会白烧请求；随机写坏（半截/非法转义）才该原路重试。
     *   —— 判定只取 `Received arguments:` **之后**的原文，前半句是本地拼的信封。
     */
    const envelopeAt = message.search(/Received arguments:/i)
    const payload = envelopeAt >= 0 ? message.slice(envelopeAt + 'Received arguments:'.length).trim() : ''
    /**
     * 合并型判据：顶层有两段完整 JSON 对象相接。用「扫描括号深度」而不是正则去数 `}{`，
     * 因为字符串里的 `}{` 也会被正则误命中（命令/正文里出现花括号是常态）。
     * @returns 顶层出现第二个对象的起始位置（无则 -1）。
     */
    const mergedAt = (() => {
      if (!payload.startsWith('{')) return -1
      let depth = 0; let inString = false; let escaped = false; let closedAt = -1
      for (let i = 0; i < payload.length; i += 1) {
        const ch = payload[i]
        if (escaped) { escaped = false; continue }
        if (inString) {
          if (ch === '\\') escaped = true
          else if (ch === '"') inString = false
          continue
        }
        if (ch === '"') { inString = true; continue }
        if (ch === '{') depth += 1
        else if (ch === '}') {
          depth -= 1
          if (depth === 0 && closedAt < 0) closedAt = i
        }
      }
      return closedAt >= 0 && payload.slice(closedAt + 1).trimStart().startsWith('{') ? closedAt : -1
    })()
    if (mergedAt >= 0) return result('transient', '上游把并行 tool-call 合并进同一块（参数是两个 JSON 对象首尾相接，非模型写坏、非账号/额度问题）：首次原路重试，复发即换路由', false, undefined, 'merged')
    return result('transient', '模型这一发把工具参数写坏了（JSON 解析失败，非账号/额度问题）：原路重试，不换模型也不记冷却', false, undefined, 'malformed')
  }
  if (has('CONTEXT_WINDOW_EXCEEDED','CONTEXT_LENGTH_EXCEEDED','IMAGE_OFFLOAD_REQUIRED') || /context.{0,25}(exceed|length|window)|maximum context|上下文.*(超|长)/i.test(message)) return result('context','上下文专属恢复优先')
  /**
   * ★出站代理不可达：官方 SDK 把连接失败统一包成 `Connection error.`，归因线索（代理没开）
   *   被吞掉，用户只看到「失败原因：Connection error.」+ 退避。
   *   本插件 `egress.ts` 的守卫会在「该走代理但端点无监听」时直接合成一条 424 纯文本响应，
   *   文案固定以「本机代理未运行」开头（pi-ai 对纯文本 body 原样保留 message）。
   *   判据用文案前缀而不是状态码：状态码在 SDK → pi-ai → LlmFailure 的链路上会被丢弃，
   *   文案是唯一稳定到达这里的证据。
   *   处置：`failover: false`（换模型/换账号都没用，代理不在谁也走不了），
   *   且**不重试**（记为 unknown 而非 transient）——重试只会白等退避。
   */
  if (/本机代理未运行|EGRESS_PROXY_UNREACHABLE/.test(message)) return result('unknown','本机代理未运行（本地代理可能已退出）：该请求需经本地代理，直连供应商不受影响')
  if (e.status === 401 || e.status === 403 || has('AUTH','MISSING_CREDENTIAL','INVALID_CREDENTIAL','INVALID_API_KEY') || /invalid api key|authentication failed|unauthorized|invalid.{0,10}token|token.{0,10}expired/i.test(message)) return result('auth','明确鉴权失败',true)
  // Specific upstream billing codes outrank HTTP 429, which has two official meanings.
  if (has('INSUFFICIENT_QUOTA','INSUFFICIENT_BALANCE','BILLING_HARD_LIMIT_REACHED','ACCOUNT_QUOTA','CREDIT_BALANCE_EXHAUSTED','ORGANIZATION_SPEND_LIMIT_EXCEEDED','PROJECT_SPEND_LIMIT_EXCEEDED','ORGANIZATION_USAGE_LIMIT_EXCEEDED') || /insufficient.{0,15}(balance|credit|fund)|credit.{0,15}exhaust|billing.{0,15}(limit|hard)|余额不足/i.test(message)) return result('quota','计费额度或余额不可用',true)
  // ★订阅「使用窗口」额度耗尽（实测漏判，已修复）：
  //   上游 429 报文 = {"code":"AccountQuotaExceeded","message":"You have exceeded the 5-hour
  //   usage quota. It will reset at <时间>"}。旧逻辑两处漏：
  //     ① 上游 `code` 字段叫 **AccountQuotaExceeded**（无下划线），规则 `has('ACCOUNT_QUOTA')`
  //        是**精确相等**比较，永不命中；② pi-ai 归一化后上游 code 落到 upstreamCode，
  //        而归一化 code = `RATE_LIMIT` → 先被下面的『明确结构化速率限制』短路径吃掉，
  //        于是真正的额度耗尽被判成**瞬时限流**（transient 不切换），一次都不降级。
  //   ★判定顺序同理：本条必须排在 `RATE_LIMIT` 分流之前（结构化计费证据优先于 429 语义）。
  //   ★归一化：先去掉分隔符再比对，才能同时接住 AccountQuotaExceeded / ACCOUNT_QUOTA。
  const compact = (v: string) => v.replace(/[^A-Za-z0-9]/g, '')
  if (has('ACCOUNTQUOTAEXCEEDED','ACCOUNTQUOTA','QUOTAEXCEEDED','USAGEQUOTAEXCEEDED','FREQUENCYQUOTAEXCEEDED') || codes.some(c => ['ACCOUNTQUOTAEXCEEDED','ACCOUNTQUOTA','QUOTAEXCEEDED','USAGEQUOTAEXCEEDED','FREQUENCYQUOTAEXCEEDED'].includes(compact(c)))) return result('usage-window','账户订阅额度/使用窗口已耗尽（上游明确报额度超限，非瞬时限流）',true)
  // ★5xx / 服务端重载必须优先于「散文式额度措辞」：服务端挂了时上游常把 "usage limit"
  //   之类文案顺手带出来（既有契约 `503 beats usage prose`）；此时该按瞬时错误重试，
  //   不该当成已耗完额度去换模型。故本判定排在新 usage-window 别名规则之前。
  if (has('SERVER_IS_OVERLOADED','SERVICE_UNAVAILABLE_ERROR') || (e.status !== undefined && e.status >= 500)) return result('transient','服务端瞬时错误，保留原模型')
  /**
   * ★订阅「周额度/使用窗口」的**别名报文**（实测漏判，code RATE_LIMITED）：
   *   `429: {"message":"You've reached your weekly usage limit for your plan. Your limit resets
   *    at <ISO 时间>. Please wait for the window to reset or upgrade your plan to continue.",
   *    "type":"rate_limit_error","code":"RATE_LIMITED"}`
   *   ★为什么会漏：pi-ai 的 `classifyPiAiError` 先匹配 `/\b429\b|rate.?limit/` ⇒ 归一化 code =
   *   `RATE_LIMIT`，`type` 落到 upstreamCode = `RATE_LIMIT_ERROR`，**恰好命中下面那条
   *   「明确结构化速率限制」短路**，真正的额度证据（weekly usage limit / resets at）被吃掉。
   *   ⇒ 本条必须排在 `RATE_LIMIT` 分流**之前**（与上面 AccountQuota 同一条铁律）。
   *   ★但**不能无条件压过明确的限流种类码**（既有契约：`rate_limit_exceeded` / `slow_down`
   *   这类「具体是哪种限流」的码优先于散文措辞）——`rate_limit_error` / `RATE_LIMITED` 只是
   *   OpenAI 的**泛化 type**、不含具体的限流种类语义，才允许被额度措辞改判。
   */
  const SPECIFIC_RATE_CODES = ['RATE_LIMIT_EXCEEDED', 'SLOW_DOWN', 'TOO_MANY_REQUESTS', 'RATE_LIMIT_ERRORS']
  if (!has(...SPECIFIC_RATE_CODES)
    && /usage limit|reach(?:ed)?\s+.{0,20}(?:limit|quota)|(?:five|5)[ -]?hour.{0,20}(?:limit|quota)|weekly.{0,24}(?:limit|quota)|daily.{0,24}(?:limit|quota)|monthly.{0,24}(?:limit|quota)|(?:quota|limit|window).{0,30}(?:resets?|reset)\s+(?:at|in|on)\b|window to reset|upgrade your plan/i.test(message)) return result('usage-window','订阅使用窗口受限；不能据此认定总额度耗尽（窗口/重置时间未必可知）',true)
  if (has('RATE_LIMIT','RATE_LIMIT_EXCEEDED','RATE_LIMIT_ERROR','SLOW_DOWN','TOO_MANY_REQUESTS')) return result('transient','明确结构化速率限制')
  if (has('SERVER_IS_OVERLOADED','SERVICE_UNAVAILABLE_ERROR') || (e.status !== undefined && e.status >= 500)) return result('transient','服务端瞬时错误，保留原模型')
  if (has('USAGE_LIMIT_REACHED')) return result('usage-window','订阅使用窗口受限；不能据此认定总额度耗尽（窗口/重置时间未必可知）',true)
  if (has('RATE_LIMIT','RATE_LIMIT_EXCEEDED') || /rate.?limit|too many requests|(?:tokens?|requests?)\s*(?:per|\/)\s*(?:minute|second|day)|quota.{0,20}per minute/i.test(message)) return result('transient','明确请求速率限制')
  if (e.status === 429 || code === 'HTTP_429') return result('transient','HTTP 429 未提供计费证据，按限流处理')
  if (/websocket|socket.{0,15}(closed|error|reset)|ECONNRESET/i.test(message)) return {...result('transient','WebSocket 瞬时断线，保留原模型'),websocket:true}
  if (['EMPTY_RESPONSE','SERVER','TIMEOUT','TRANSPORT','HTTP_408'].includes(code) || (e.status !== undefined && e.status >= 500) || /^HTTP_5\d\d$/.test(code) || /overloaded|temporarily unavailable/i.test(message)) return result('transient','服务端/传输瞬时错误，保留原模型')
  if (has('QUOTA') || /(?:quota|额度).{0,25}(?:exhaust|exceed|耗尽|不足)|(?:exhaust|exceed).{0,25}quota/i.test(message)) return result('quota','明确额度不可用',true)
  /**
   * ★账号**区域策略**：上游 400 原文可能是
   *   `This Go model requires Global regions. Select Global in your workspace's Privacy settings`。
   *   这是**账号侧要人去控制台改**的事——换模型无效、换同族账号有效（同族其他账号可能正常）。
   *   旧逻辑落到下面的通用 `route` 分支，冷却原因显示成「路由/请求能力不兼容；并非额度耗尽」，
   *   用户看不出该去做什么。归属仍是 account（`scopeOf('route')` 的 ACCOUNT_SCOPED 命中
   *   region/privacy）⇒ 冷却 + 族内换账号。
   */
  if (/requires?.{0,24}regions?|global\s+regions?|privacy\s+settings/i.test(message)) return result('route','账号工作区区域未开通（需在该账号控制台 Privacy 设置选 Global）；非额度问题',true)
  if (chainable.includes(code) || /unsupported.{0,30}(?:reasoning|effort|role)|(?:reasoning|developer role).{0,30}(?:unsupported|not supported)/i.test(message)) return result('route','路由/请求能力不兼容；并非额度耗尽',true)
  /**
   * ★流式响应**中途断流**：
   *   pi-ai 抛出的错误文本就是散文 `Stream error occurred`，**不带 HTTP 状态码**。
   *   宿主的 `classifyPiAiError` 是正则级联，其传输类规则只认 `stream ended (before|without)`、
   *   `network|connection|socket|fetch`、`ECONN*`、`other side closed`、`terminated`、
   *   `premature close` —— **这句一个都不沾**，于是兜底成 `PI_AI_ERROR`；本函数末尾也随之落到 `unknown`。
   *   ★后果：`unknown` ⇒ `failover:false` **且 kind 不是 transient** ⇒ `index.ts`
   *   直接 `terminal()`，**一次重试都没有**，整个回合以 `Stream error occurred` 失败。
   *   ★判据：同一条线路的兄弟报文 `Connection error.` /
   *   `Upstream stream ended before terminal chunk` / `pi-ai stream idle timeout after 300000ms`
   *   **全部**被宿主接住并判成瞬时类（`TRANSPORT` / `TIMEOUT` / `SERVER`，三类都会重试），
   *   只有这句裸散文漏网 —— 同一现象不该有两种处置。
   *   ★处置 = `transient`（**保留原模型**，走既有的有界退避重试），与既有先例
   *   `WebSocket closed 1000` → transient 一致；**刻意不升级成 failover**：
   *   断流是「稍后重试就好」，不是「此路不通」，盲目换模型只会白烧一个备用顺位。
   *   ★位置刻意压在**兜底之前最后一格**：只有原本会判成 `unknown` 的报文才会被改判，
   *   已正确的额度/区域/鉴权/路由判定一律不受影响（零回归面）。
   *   ★两种语序都收（`stream` 在前 / 在后）；`idle|timeout` 也收（断流最常见的表现是流空闲超时）。
   *   ★4xx 闸门：带 4xx 状态码的失败是**确定性**的请求侧错误，重试无意义，
   *   绝不能因为文案里出现了 stream 就改判成瞬时可重试。**无状态码**的裸散文才按断流处理。
   */
  const STREAM_INTERRUPT = /stream[^.]{0,40}(?:error|interrupt|abort|clos|reset|fail|ended|terminat|idle|timeout)|(?:error|fail(?:ed|ure)?|interrupt|abort|terminat)[^.]{0,24}stream/i
  if (STREAM_INTERRUPT.test(message) && !(e.status !== undefined && e.status >= 400 && e.status < 500)) return result('transient','流式响应中途中断（上游未给终态），保留原模型重试')
  /**
   * ★裸传输层「aborted」：
   *   pi-ai 把 Node/undici 的中止散文原样写进 `errorMessage`（值就是 `aborted`，
   *   既无 HTTP 状态码、也无 `stream` 字样），`classifyPiAiError` 无规则命中 ⇒ 兜底
   *   `PI_AI_ERROR`；本函数原本也随之落到 `unknown` ⇒ `index.ts` 的
   *   `if (!classification.failover)` 分支里 `kind !== 'transient'` ⇒ `terminal()`
   *   **一次重试都没有**，整轮直接以 `aborted` 失败。
   *   兄弟报文 `Connection error.` 会被判 transient 重试 —— 同一现象，处置必须一致。
   *   ★判据用**整体匹配**（`^…$`）而不是子串：上游真正想说的错误里不会只有这两个词，
   *   宽松子串会把 `aborted because quota exceeded` 之类改判成瞬时，把真额度证据吃掉。
   *   ★4xx 闸门与 STREAM_INTERRUPT 同口径：带 4xx 状态码的失败是确定性的请求侧错误，
   *   重试无意义，不许因为文案里出现 aborted 就改判。
   *   ★处置 = `transient`（保留原模型，走既有的有界退避重试），刻意不升级成 failover。
   */
  const BARE_ABORT = /^(?:aborted|the operation was aborted|request was aborted|pi-ai stream aborted)\.?$/i
  if (BARE_ABORT.test(message.trim()) && !(e.status !== undefined && e.status >= 400 && e.status < 500)) return result('transient','传输层被动中断（上游/代理断流，报文只有 aborted），保留原模型重试', false, 5000)
  return result('unknown','未知失败，不盲目降级')
}
