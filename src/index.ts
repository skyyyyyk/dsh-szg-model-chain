/**
 * 时之光多模型使用顺序 · 宿主半边（`dsh-szg-model-chain`，结构化失败证据与限流保真）。
 *
 * 设计目标：在设置里加一个多模型使用顺序配置——可以开启/关闭，可以设置多个供应商的
 * 模型（有序列表）；当主模型额度不足（无法继续）时，若开启，则按顺序切换，
 * 1 用完了用 2，依次类推。
 *
 * ## dsh 侧为什么能做得比 szg 更干净
 *
 * szg 是自研 agent 循环，切换要**自己改内存配置 + 重建 LLM 实例 + 手动续接取消信号**
 * （`tiered_brain.py::_switch_to_chain_entry` 那一大段）。dsh 有官方扩展点，切换变成
 * 「在 waterfall 上返回另一个配置」：
 *
 * | 关注点 | szg 侧做法 | dsh 侧落点 |
 * |---|---|---|
 * | 触发时机 | 在 `_think_with_retry` 的异常分支里判 `retryable=False` | `agent/request-error` waterfall（内核在终止失败分片后派发） |
 * | 换模型 | 改 `cfg` + 重建 LLM 实例 | `agent/request` waterfall 返回替换后的 `LlmCallConfig` |
 * | 「本轮继续」 | 自己 `continue` 外层循环 | 从 `agent/request-error` 返回 `{ kind: 'retry' }`（内核在同一打开的轮次内重跑该步） |
 * | 失败分类 | `core/llm.py::classify_llm_error` | 内核已给出 `LlmFailure.code`（各 adapter 的 `classify*Error`） |
 * | 持久化 | 只改内存、绝不回写 config.yaml | 只改内存 + 不动任何配置（同口径） |
 *
 * ## 三条保真纪律（每条都有实证理由）
 *
 * ① **瞬时错误绝不切换**：限流 / 5xx / 超时 / 传输抖动 / 空响应由官方
 *    `@deepseek-ai/dsh-llm-retry` 自己退避重试（那份 `retryableCodes` 就是内核默认值）。
 *    用户要的是「额度不足时切换」，不是「一切错误都降级」。
 * ② **专属恢复码主动让位**：`CONTEXT_WINDOW_EXCEEDED` 交给官方 compaction 压缩、
 *    `IMAGE_OFFLOAD_REQUIRED` 交给官方 image-offload——它们的恢复动作比「换模型」更正确。
 * ③ **切换是运行时事实，绝不写配置**；且**每轮起点回主模型**（额度恢复即自然回归），
 *    否则主模型恢复后系统会一直用备用模型，用户设的主模型形同失效。
 *
 * ## 与官方「会话模型选择」的关系（★这一条不搞清楚就会出错）
 *
 * 官方 `@deepseek-ai/dsh-agent` 的 `installModelSelection` 会在 `agent/request` 上
 * 按**会话模型选择**覆写 provider/model；而那个「选择」在用户没手动换模型时会**回落到
 * 已落盘的请求头**（`selectionFor` 的 `current` getter：`loggedHeader.config`）。
 * 于是一旦我切过一次并成功落盘请求头，**官方选择器会自己把备用模型当成「当前模型」**——
 * 下一轮不会回到主模型。所以本插件的 `agent/request` 监听器**必须 prepend 到最外层**
 * （包在官方选择器之外），才能做到：
 *   · 降级态 → 覆盖成链上目标；
 *   · 已复位但请求头仍停在备用模型 → 覆盖回**本会话的起始路由**（origin）。
 * 用户一旦手动换模型（durable `model/selection` 事件），本插件立即**完全交出控制权**
 * （清掉该会话的运行时与 origin），绝不与用户的选择抢方向盘。
 *
 * @module dsh-szg-model-chain
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { ModelCatalog } from './catalog.ts'
import { parseChain, oneEntry, clean, describeChain, describeEntry, nextCandidate, routeLabel, classifyFailure, failureEvidence, redactFailureText, INSTANT_CODES } from './chain.ts'
import {
  EVENTS_PATH,
  ROUTE_PREFIX,
  STATE_PATH,
  asRecord,
  errorText,
  stringOf,
  type ChainEntry,
  type ChainEventFrame,
  type ChainSnapshot,
} from './protocol.ts'
import { ChainRuntime } from './runtime.ts'
import { ChainStore, DEFAULT_STORE_OPTIONS } from './store.ts'
import { createSubscriptions } from './subscriptions.ts'
import { installEgressGuard } from './egress.ts'
import { installToolCallIndexRepair } from './toolcall-repair.ts'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'szg-model-chain'

/**
 * 硬依赖只保留**核心能力**真正需要的两个：`tools`（注册工具）与 `llm`（读供应商/
 * 模型目录、做切换预检）。
 *
 * ★`webServer` 与 `connection` **刻意不放进硬依赖**：它们是「设置页数据面」的依赖，
 *   而核心能力（额度不足时按序切换模型）跟界面毫无关系。实测教训——headless /
 *   其它无 Web 服务的宿主里根本不存在这两个服务，声明成硬依赖会让整个插件
 *   **加载不起来**（连降级都做不了），为了一个界面把核心功能一起拖死是错的架构。
 *   它们改成按需软获取（见 `apply`）：有就挂数据面，没有就静默降级成「只有核心能力」。
 */
export const inject = ['tools', 'llm']

/** 插件配置。 */
export interface Config {
  /** 关掉即不注册任何监听器、路由与工具。 */
  enabled: boolean
  /** dsh home；留空取 `DSH_HOME`，再退回 `~/.dsh`。 */
  dshHome: string
  /** 链条目上限（不会超过内置硬上限 12）。 */
  maxEntries: number
  /** SSE 注释心跳间隔（毫秒）。 */
  heartbeatMs: number
  /** 状态快照里保留的最近切换记录条数。 */
  recentSwitches: number
  /** 审计文件超过多少行时压缩。 */
  auditCompactAt: number
  /** 压缩后保留的最近审计条数。 */
  auditKeep: number
  wsMaxRetries?: number
  wsInitialDelayMs?: number
  capabilityTimeoutMs?: number
  /**
   * 出站代理守卫：代理配置存在但端点无监听时，把「本应走代理」的请求快速失败，
   * 并给出可归因文案（默认开启）。直连供应商的路径零改动。
   */
  egressGuard: boolean
  /** 代理端点 TCP 探针超时（毫秒）。 */
  egressProbeTimeoutMs: number
  /** 「代理不可达」结果缓存时长（毫秒）；可达结果固定缓存 30s。 */
  egressProbeCacheMs: number
  /** 代理不可达时的处置：`direct`（默认，全部改直连）/ `error`（返回 424 可归因错误）。 */
  egressOnProxyDown: string
  /**
   * 工具调用索引修复：上游把并行 tool-call 塞进同一个 `index` 时，按 `id` 重编号。
   *
   * 不开这个开关的真实后果（实测同型报文）：一个块里躺着两个 JSON，
   * 宿主 `JSON.parse` 报 `Unexpected non-whitespace character after JSON`，
   * 整次工具调用作废、白烧一发请求。默认开启。
   */
  toolCallIndexRepair: boolean
}

/** 插件配置 schema（schemastery，loader 会补默认值）。 */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  dshHome: z.string().default(''),
  maxEntries: z.number().default(12),
  heartbeatMs: z.number().default(25000),
  recentSwitches: z.number().default(20),
  auditCompactAt: z.number().default(DEFAULT_STORE_OPTIONS.auditCompactAt),
  auditKeep: z.number().default(DEFAULT_STORE_OPTIONS.auditKeep),
  wsMaxRetries: z.number().default(2),
  wsInitialDelayMs: z.number().default(250),
  capabilityTimeoutMs: z.number().default(8000),
  egressGuard: z.boolean().default(true),
  egressProbeTimeoutMs: z.number().default(250),
  egressProbeCacheMs: z.number().default(2000),
  egressOnProxyDown: z.string().default('direct'),
  toolCallIndexRepair: z.boolean().default(true),
})

/** 数据面写入体上限（链接口只有几 KB；防超大请求）。 */
const MAX_BODY_BYTES = 64 * 1024
/**
 * 插件版本（读包 `package.json`）。
 *
 * ★为什么放进状态快照：源码是 TS 直接加载的，改完不重启时旧模块仍可能被缓存。
 *   没有版本号时，「修复到底有没有生效」只能靠猜；有一个可读版本号，`/state` 与
 *   `model_chain_status` 一眼就能对齐「磁盘上的代码」和「运行中的实例」。
 *   读取失败不抛错（只影响展示，绝不影响核心能力）。
 */
const PLUGIN_VERSION: string = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
})()
/** 模型目录查询的超时（毫秒）：`llm.listModels` 是 Remote 方法，代理异常时必须兜住。 */
const MODELS_TIMEOUT_MS = 8000
/** 模型目录结果缓存时长（毫秒）：目录变化很慢，避免每次开页面都打一次宿主服务。 */
const MODELS_CACHE_MS = 60_000
/** 断线后浏览器半边的重连建议（毫秒）。 */
const SSE_RETRY_MS = 3000
/** 注入正文里单条通知的展示上限。 */
const RENDER_MAX = 600

/**
 * 给一个 Promise 加超时（超时抛错，绝不无限等）。
 *
 * ★为什么必须有：`llm.listModels` 是宿主的 `@Remote` 方法，经 `ctx.get('llm')`
 *   拿到的代理在某些路径下会把调用当跨进程 RPC 发出去而**永不结算**（实测：
 *   浏览器侧表现为模型下拉永久停在「正在拉取…」，后端日志无任何错误）。
 *   设计原则是「运行长时间无响应绝对避免」——所以这里宁可在 8 秒后如实报超时。
 * @param promise - 待完成的 Promise。
 * @param ms - 超时毫秒。
 * @param message - 超时错误文本。
 * @returns 原 Promise 的结果。
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(message)) }, ms)
    timer.unref?.()
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return }
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** 路由注册所需的最小 webServer 形状（结构型约束，避免跨包类型依赖）。 */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/**
 * 连接信任围栏的最小形状（`connection` 服务的 `requestRejection`）。
 * ★0.3.0 起 `connection` 不再暴露 requestRejection（改由 webServer 对命名路由统一鉴权：
 *   默认 auth='required'）；旧版仍有此方法。做成可选，只在存在时调用。
 */
interface ConnectionLike {
  requestRejection?(request: { readonly headers: IncomingMessage['headers'] }): 401 | 403 | undefined
}

/** `agent/request` 事件负载的最小形状。 */
interface RequestPayload {
  agent?: unknown
  turn?: number
  step?: number
  signal?: AbortSignal
}

/** `LlmCallConfig` 的最小形状（只用到我读写的字段）。 */
interface CallConfigLike {
  provider: string
  model: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
  stop?: string[]
  [key: string]: unknown
}

/**
 * 0.2.2 契约下的「本步模型选择」最小形状。
 *
 * ★为什么需要它：0.2.2 的 `agentLoop.preStep` 在装配前用 `agent.model.current()` 捕获本步
 *   selection，按**引用**同时传给 `agent/pre-step` 的 payload 与随后的 `prepareRequest`（retry 复用同一对象）。
 *   `agent/request` 从此不允许改 provider/model/effort（会抛硬校验错并终结本轮），唯一能影响
 *   「本步重试用什么路由」的办法就是**原地改写这个对象**。
 *
 *   它不是冻结的：`AgentModel.current()` 返回新对象（`{...recorded}` / `toSelection(...)`），
 *   `prepareRequest` 只 deepFreeze 自己 structuredClone 出来的 seedConfig 副本。
 *   若上游将来冻结该对象，本手法会自动退化为「如实失败」而不是崩溃（见 request-error 分支）。
 */
interface SelectionLike {
  provider: string
  model: string
  reasoningEffort?: string
}

/** `agent/request-error` 事件负载的最小形状。 */
interface RequestErrorPayload {
  agent?: unknown
  turn?: number
  step?: number
  provider?: string
  failure?: { code?: string; message?: string; status?: number; providerRetryAfterMs?: number }
  signal?: AbortSignal
}

/** `agent/pre-step` 事件负载的最小形状。 */
interface PreStepPayload {
  agent?: unknown
  messages?: readonly unknown[]
  turn?: number
  step?: number
  signal?: AbortSignal
  /** 0.2.2 起：本步在上方 waterfall 之前捕获的模型选择（与 retry 复用的是同一对象）。 */
  modelSelection?: SelectionLike
}

/** `PreStepDecision` 的最小形状。 */
interface PreStepDecisionLike {
  kind?: string
  messages?: readonly unknown[]
  [key: string]: unknown
}

/** 解析 dsh home（与其它 szg 插件同一套口径：显式 > 环境变量 > ~/.dsh）。 */
function resolveDshHome(configured: string): string {
  const explicit = configured.trim()
  if (explicit.length > 0) return resolve(explicit.replace(/^~(?=$|[\\/])/, homedir()))
  const env = process.env['DSH_HOME']?.trim()
  if (env !== undefined && env.length > 0) return resolve(env.replace(/^~(?=$|[\\/])/, homedir()))
  return resolve(homedir(), '.dsh')
}

/** 读数并夹取（非有限数取兜底）。 */
function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(num)))
}

/**
 * 从 Agent 对象取会话 id。
 *
 * 依次尝试 `id` / `session.id` / `sessionId`：宿主 Agent 的公开契约是
 * `{ id: SessionId }`，但工具 `exec.agent` 与事件 `payload.agent` 的具体形状
 * 由不同插件装配，这里做防御式取值（与 hint 插件同一手法，最多几次属性读）。
 * @param agent - Agent 实例或等价结构。
 * @returns 会话标识；取不到返回空串。
 */
function sessionIdOf(agent: unknown): string {
  const record = asRecord(agent)
  for (const key of ['id', 'sessionId']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  const session = asRecord(record['session'])
  for (const key of ['id', 'sessionId', 'name']) {
    const value = session[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return ''
}

/**
 * 从 Agent 对象取 Session（用于读已落盘的请求头）。
 * @param agent - Agent 实例或等价结构。
 * @returns Session 视图；取不到返回 undefined。
 */
function sessionOf(agent: unknown): { requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined } | undefined {
  const session = asRecord(agent)['session']
  return typeof session === 'object' && session !== null ? session as never : undefined
}

/**
 * 读某个 Agent 当前**已落盘**的请求路由。
 *
 * 这是判断「我该不该复位回 origin」的唯一权威依据：请求头是 durable 事实，
 * 而不是我自己的内存推测。
 * @param agent - Agent 实例。
 * @returns `{provider, model}`；读不到返回 null。
 */
function loggedRoute(agent: unknown): { provider: string; model: string } | null {
  try {
    const header = sessionOf(agent)?.requestHeader?.()
    const config = header?.config
    if (config === undefined) return null
    const provider = clean(config.provider)
    const model = clean(config.model)
    if (provider.length === 0 && model.length === 0) return null
    return { provider, model }
  } catch {
    return null
  }
}

/**
 * 读某个 **Session 对象**当前已落盘的请求路由（`loggedRoute` 的 Session 直读版）。
 *
 * `session/event` 观察者直接拿到的是 Session（不是 Agent），回合结束时要判断
 * 「durable 请求头是不是还停在备用模型」，用这个方法读。
 * @param session - Session 对象或等价结构。
 * @returns `{provider, model}`；读不到返回 null。
 */
function sessionRoute(session: unknown): { provider: string; model: string } | null {
  try {
    const requestHeader = asRecord(session)['requestHeader']
    if (typeof requestHeader !== 'function') return null
    const header = (requestHeader as () => { config?: { provider?: string; model?: string } } | undefined).call(session)
    const config = header?.config
    if (config === undefined) return null
    const provider = clean(config.provider)
    const model = clean(config.model)
    if (provider.length === 0 && model.length === 0) return null
    return { provider, model }
  } catch {
    return null
  }
}

/** 一帧 SSE。 */
function sseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** 写 JSON 响应。 */
function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** 读请求体并解析 JSON（超限/坏 JSON 一律 null）。 */
function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        resolveBody(null)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolveBody(null)
      }
    })
    req.on('error', () => resolveBody(null))
  })
}

/** 同源校验（浏览器跨站脚本/表单 POST 会带外站 Origin，直接拒）。 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  const host = req.headers.host
  if (typeof host !== 'string' || host.length === 0) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

/**
 * 事件通道：持有 SSE 订阅者。
 *
 * 状态变更合并成一帧 `state`（microtask 级合并，避免「一次保存 + 一次切换」推两帧全量），
 * 动作事件（保存 / 切换 / 复位）另推一帧 `chain` 供前端弹轻提示。
 */
class ChainHub {
  private readonly clients = new Set<ServerResponse>()

  private readonly beatTimer: NodeJS.Timeout

  private scheduled = false

  private disposed = false

  /**
   * ★`snapshot` 是**显式字段**而不是 `constructor(private readonly snapshot: …)`：
   *   TS 的「参数属性」不是可擦除语法，Node 24 的 strip-only 模式加载会直接抛
   *   `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`（可用 strip-only 加载验证）。
   */
  private readonly snapshot: () => ChainSnapshot

  /**
   * @param snapshot - 取当前全量快照的回调。
   * @param heartbeatMs - 注释心跳间隔。
   */
  constructor(
    snapshot: () => ChainSnapshot,
    heartbeatMs: number,
  ) {
    this.snapshot = snapshot
    this.beatTimer = setInterval(() => { this.beat() }, heartbeatMs)
    this.beatTimer.unref()
  }

  /** 处理 `/events`：握手、投首帧、登记订阅。 */
  open(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      writeJson(res, 405, { ok: false, error: '只支持 GET' })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`: 时之光多模型使用顺序 · 事件通道\n\nretry: ${SSE_RETRY_MS}\n\n`)
    res.write(sseFrame('state', { ok: true, ...this.snapshot() }))
    // 断链时 Node 会在响应对象上抛错，没人接就是进程级异常：这里既记账也兜住。
    res.on('error', () => { this.clients.delete(res) })
    res.on('close', () => { this.clients.delete(res) })
    this.clients.add(res)
  }

  /** 删订阅、停心跳（插件卸载 / 宿主退出）。 */
  dispose(): void {
    this.disposed = true
    clearInterval(this.beatTimer)
    for (const res of this.clients) {
      try {
        res.end()
      } catch {
        // 连接已断：end() 的失败即「已经关掉了」。
      }
    }
    this.clients.clear()
  }

  /** 状态变更：合并到同一拍只推一帧。 */
  invalidate(): void {
    if (this.scheduled || this.disposed) return
    this.scheduled = true
    // setImmediate 而不是 queueMicrotask：微任务会在同一次同步写（保存）内就 flush，
    // 而订阅者这时可能还在写响应，合并的意义就没了；下一拍推更稳。
    setImmediate(() => {
      this.scheduled = false
      if (this.disposed || this.clients.size === 0) return
      this.broadcast(sseFrame('state', { ok: true, ...this.snapshot() }))
    })
  }

  /** 推一帧动作事件（立即，不合并：三次动作就是三次轻提示）。 */
  announce(frame: ChainEventFrame): void {
    if (this.disposed || this.clients.size === 0) return
    this.broadcast(sseFrame('chain', frame))
  }

  private broadcast(text: string): void {
    for (const res of this.clients) {
      try {
        res.write(text)
      } catch {
        this.clients.delete(res)
      }
    }
  }

  /** 心跳：注释行不触发客户端事件，只探活。 */
  private beat(): void {
    this.broadcast(': ping\n\n')
  }
}

/**
 * 注册多模型使用顺序的全部宿主能力。
 * @param ctx - 插件上下文（已注入 tools / webServer / connection / llm）。
 * @param config - 插件配置（schemastery 已补默认值）。
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = config as Config
  if (!resolved.enabled) return

  const dshHome = resolveDshHome(resolved.dshHome)
  const store = new ChainStore(dshHome, {
    maxEntries: clamp(resolved.maxEntries, 1, 12, 12),
    auditCompactAt: clamp(resolved.auditCompactAt, 100, 100000, DEFAULT_STORE_OPTIONS.auditCompactAt),
    auditKeep: clamp(resolved.auditKeep, 1, 5000, DEFAULT_STORE_OPTIONS.auditKeep),
  })
  const runtime = new ChainRuntime(resolve(store.dir, 'runtime-origins.json'))
  // 订阅账号池（P2）：族来自 families.json（accounts 插件拥有，本插件只读），
  // 冷却表 health.json 由本插件拥有。族缺失 ⇒ 全部退化为原有的单路由行为。
  const subscriptions = createSubscriptions(dshHome)
  const catalog = new ModelCatalog(ctx)
  const recentSwitches = clamp(resolved.recentSwitches, 0, 200, 20)

  /** 本会话待注入给模型的切换通知（下一次 pre-step 消费）。 */
  const pendingNotices = new Map<string, string>()
  /**
   * 正在由本插件**写回会话模型选择**的会话（合成 `model/selection` 事件期间）。
   *
   * ★这个标记是为了把「我们恢复原模型」和「用户手动换模型」区分开：
   *   两者都是 durable `model/selection`，但后者必须交出控制权（清 origin），
   *   前者必须保留 origin。`session.append` 是同步派发观察者的，所以用 Set 做
   *   同步窗口标记（append 前 add、finally delete），不会跨异步窗口误伤用户选择。
   */
  const restoringSelections = new Set<string>()
  /**
   * 每个会话最后一次见到的回合号。
   *
   * ★用于**回合边界识别**，而不只依赖 `step === 1`：不同内核/不同事件源对首步编号
   *   可能从 0 或 1 起，甚至在同一宿主升级后变化；「回合号变了」是比步号更稳的判据。
   *   两者取并集，任何一种成立都按回合起点处理（多复位一次是无害的幂等操作）。
   */
  const seenTurns = new Map<string, number>()
  let configGeneration = 0
  const sessionGenerations = new Map<string, number>()
  const generationOf = (id: string) => configGeneration + ':' + (sessionGenerations.get(id) ?? 0)
  const bumpSession = (id: string) => sessionGenerations.set(id, (sessionGenerations.get(id) ?? 0) + 1)
  const wsMaxRetries = clamp(resolved.wsMaxRetries, 0, 20, 2)
  const wsInitialDelayMs = clamp(resolved.wsInitialDelayMs, 0, 60000, 250)
  const capabilityTimeoutMs = clamp(resolved.capabilityTimeoutMs, 100, 120000, 8000)

  const snapshot = (): ChainSnapshot => {
    const state = store.current()
    return {
      version: PLUGIN_VERSION,
      enabled: state.chainEnabled,
      count: state.entries.length,
      entries: state.entries,
      description: describeChain(state.entries),
      updatedAt: state.updatedAt,
      sessions: runtime.degradedSessions(),
      switchCount: store.switchCount(),
      recentSwitches: recentSwitches > 0 ? store.recentSwitches(recentSwitches) : [],
      providers: catalog.providers().map((row) => row.id),
    }
  }

  const hub = new ChainHub(snapshot, clamp(resolved.heartbeatMs, 5000, 300000, 25000))

  // ── 运行日志（诊断用；不落对话、不进模型上下文）──
  const log = (level: 'info' | 'warn' | 'error', message: string): void => {
    try {
      ctx.logger[level](`[szg-model-chain] ${message}`)
    } catch {
      // 日志失败绝不能影响请求路径。
    }
  }

  /**
   * 取一个会话的**活 Agent 的 Session**（用于写回模型选择）。
   *
   * `agents` 是软依赖：没有它（或会话已关闭）就返回 undefined，绝不拖累插件加载。
   * @param sessionId - 会话 id。
   * @returns Session 对象；取不到返回 undefined。
   */
  const liveSessionOf = (sessionId: string): unknown => {
    try {
      const agents = ctx.get('agents') as { get?: (id: string) => unknown } | undefined
      const agent = agents?.get?.(sessionId)
      const session = asRecord(agent)['session']
      return typeof session === 'object' && session !== null ? session : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 把一个会话的 durable 模型选择**立刻**写回 origin（同步；用于手动归位/链变更）。
   *
   * 与 `restoreSelectionAfterTurn` 共用同一套纪律：只在活会话上写、只在不一致时写、
   * 写的时候打 `restoringSelections` 标记（观察者不会把它当用户手动换模型）、
   * 绝不调用官方 `selectModel()`（避免改全局默认模型）。
   * @param sessionId - 会话 id。
   * @returns 是否真的写了一条选择事件。
   */
  const restoreSelectionForSession = (sessionId: string): boolean => {
    try {
      const origin = runtime.originOf(sessionId)
      if (origin === null) return false
      const session = liveSessionOf(sessionId)
      if (session === undefined) return false
      const header = sessionRoute(session)
      if (header === null) return false
      if (header.provider === origin.provider && header.model === origin.model) return false
      const originalConfig = runtime.configOf(sessionId)
      const effortValue = originalConfig?.['reasoningEffort']
      const effort = typeof effortValue === 'string' && effortValue.trim().length > 0 ? effortValue : undefined
      const append = asRecord(session)['append']
      if (typeof append !== 'function') return false
      const selection: Record<string, unknown> = { provider: origin.provider, model: origin.model }
      if (effort !== undefined) selection['reasoningEffort'] = effort
      restoringSelections.add(sessionId)
      try {
        ;(append as (type: string, data: unknown) => unknown).call(session, 'model/selection', selection)
      } finally {
        restoringSelections.delete(sessionId)
      }
      log('info', `已写回会话模型选择：${routeLabel(origin.provider, origin.model)}（会话 ${sessionId}）`)
      return true
    } catch (error) {
      log('warn', `写回会话模型选择失败（不影响归位/配置变更）：${errorText(error)}`)
      return false
    }
  }

  let chainFingerprint = JSON.stringify(store.activeEntries())
  const reconcile = (): void => {
    const fingerprint = JSON.stringify(store.activeEntries())
    if (fingerprint !== chainFingerprint) {
      chainFingerprint = fingerprint
      configGeneration++
      // 链被关闭/改动 = 降级依据已消失：把这些会话的**选择**也写回 origin。
      // ★不能在 commit 观察者里同步 append（会撞内核的 append 重入保护），统一走 microtask。
      const restoreIds = runtime.originSessions()
      runtime.resetAll()
      pendingNotices.clear()
      for (const id of restoreIds) queueMicrotask(() => { restoreSelectionForSession(id) })
      hub.invalidate()
    }
  }
  store.onChange = () => { reconcile(); hub.invalidate() }
  ctx.effect(() => () => hub.dispose(), 'szg-model-chain:hub')



  /**
   * 本步模型选择对象（会话 → pre-step 捕获的那个引用）。
   *
   * 只在 0.2.2+ 生效：pre-step 捕获 → request-error 原地改写 → retry 用新路由。
   * 回合结束 / 用户手动换模型 / 会话清理时删除，避免跨回合残留。
   */
  const stepSelections = new Map<string, SelectionLike>()
  const wsRetries = new Map<string, number>()
  /**
   * 「并行 tool-call 被上游合并」在同一 (会话,回合,步,供应商) 上的出现次数。
   *
   * 为什么要单独记：该失败被分类成 `transient`（原路重试），但它的成因是**确定性的**
   * ——上游网关把多个 tool_calls delta 合进了同一个块（参数串是 `…}{…`）。
   * 实测同一 (turn, step) 连撞 3 次，重试预算被烧光。
   * 计数 ≥2 时把处置从「原路重试」升级成「换路由」，避免把重试预算烧在同一条坏路上。
   * 键带 provider，换路后从零开始，新路由不被前一家的历史连坐。
   */
  const mergedArgs = new Map<string, number>()

  /**
   * 丢掉**旧回合**的合并计数（`mergedArgs` 的键是 `会话:回合:步:供应商`）。
   *
   * 不清会无限增长：一条长会话几百个回合、每回合都可能留一条。只按回合前缀淘汰，
   * 当前回合的计数必须保留（同一步的第二次才是升级信号）。
   * @param sessionId - 刚进入新回合的会话。
   * @param turn - 本回合号。
   */
  const pruneMergedArgs = (sessionId: string, turn: number): void => {
    const currentTurn = String(turn)
    for (const key of mergedArgs.keys()) {
      // 键格式固定为 `${sessionId}:${turn}:${step}:${provider}`，按第 2 段判回合。
      const parts = key.split(':')
      if (parts.length < 4) { mergedArgs.delete(key); continue }
      const owner = parts.slice(0, parts.length - 3).join(':')
      if (owner !== sessionId) continue
      if (parts[parts.length - 3] !== currentTurn) mergedArgs.delete(key)
    }
    if (mergedArgs.size > 400) mergedArgs.clear()
  }

  // ── ② agent/request-error：判定「此路不通」→ 切下一条并让本轮重试（prepend）──
  //
  // 为什么 prepend：内侧还有官方 `dsh-llm-retry`（瞬时错误退避）与
  // `dsh-compaction-basic` / `dsh-compaction-image-offload`（上下文/图片恢复）。
  // 我在最外层，才能先按自己的判据决定「我接管 / 我让位」，语义确定、不靠注册顺序碰运气。
  ctx.on('agent/request-error', async (payload: RequestErrorPayload, next: () => Promise<unknown>) => {
    let delegated: Promise<unknown> | undefined
    const downstream = () => delegated ??= next()
    try {
      if (payload.signal?.aborted === true) return await downstream()
      const code = clean(payload.failure?.code)
      const classification = classifyFailure(payload.failure)
      const evidence = failureEvidence(payload.failure)
      const failureId = sessionIdOf(payload.agent)
      // ── 0.2.2 接线补丁：本插件必须自己抓「这次失败请求的配置」 ──
      //
      // 0.2.1 时这份记录写在 `agent/request` 监听器里（那里能拿到内核最终要发的配置）。
      // 0.2.2 必须删掉那条监听器（内核硬校验不许改路由），于是 `runtime.requestOf()` 变成
      // 恒 undefined —— 直接后果是 `session/event` 里「备用模型这一发真的成功了吗」的
      // 成功确认分支永不可达：降级永远不计成功、switches.jsonl 从不落盘、状态徽标
      // 停在 activeIdx=0 却仍列在降级会话里（自相矛盾）。
      //
      // 这里补记：`payload.provider` 是**这次失败请求实际用的**供应商（最权威），
      // 模型只能取 durable 请求头（`agent/request-error` 负载不带 model）。
      // 请求头在 `buildRequest` 里先于 streaming 落盘，因此这里读到的一定是失败那次请求的配置。
      {
        const logged = loggedRoute(payload.agent)
        const provider = clean(payload.provider) || logged?.provider || ''
        const model = logged?.model ?? ''
        if (provider.length > 0 && model.length > 0) {
          const effort = stepSelections.get(failureId)?.reasoningEffort
          const config: Record<string, unknown> = { provider, model, ...(typeof effort === 'string' && effort.length > 0 ? { reasoningEffort: effort } : {}) }
          runtime.captureRequest(failureId, config, payload.turn, payload.step, Number(asRecord(asRecord(payload.agent)['session'])['seq'] ?? 0))
        }
      }
      const observed = runtime.requestOf(failureId)?.config
      store.appendFailure({ time: new Date().toISOString(), sessionId: failureId, turn: payload.turn, step: payload.step, provider: clean(payload.provider), model: observed?.provider === payload.provider ? clean(observed.model) : '', code: evidence.code, upstreamCode: evidence.upstreamCode, status: evidence.status, retryAfterMs: evidence.retryAfterMs, classification: classification.kind, reason: classification.reason, message: redactFailureText(evidence.message) })
      /**
       * ★「合并型坏参数」的复发升级：
       *   上游把并行 tool-call 合并进一个块（参数两个 JSON 对象首尾相接）是**确定性缺陷**，
       *   同一路由重发大概率复现。首次按瞬时错误原路重试（模型这发改成单调用就自愈），
       *   **同一 (会话,回合,步,供应商) 第二次出现即升级成换路由** —— 否则会在同一条坏
       *   路上把 wsMaxRetries 次重试全部烧掉，最后还是失败（实测：同一步连续 3 次）。
       *   键里带 provider：换到别的路由后计数从零开始，新路由不会被前一家的历史连坐。
       */
      const mergedKey = failureId + ':' + payload.turn + ':' + payload.step + ':' + clean(payload.provider)
      const mergedSeen = classification.toolArgs === 'merged' ? (mergedArgs.get(mergedKey) ?? 0) : 0
      if (classification.toolArgs === 'merged') mergedArgs.set(mergedKey, mergedSeen + 1)
      const escalateMerged = classification.toolArgs === 'merged' && mergedSeen >= 1
      if (escalateMerged) {
        log('warn', `同一步第二次出现「并行 tool-call 被合并」（${clean(payload.provider)}）⇒ 判定为确定性缺陷，改换路由而不是继续原路重试`)
      }
      if (!classification.failover && !escalateMerged) {
        const delegated = await downstream()
        const terminal = () => { const id = sessionIdOf(payload.agent); if (id) { runtime.clearPending(id); hub.invalidate() }; return delegated }
        if (asRecord(delegated).kind === 'retry') return delegated
        if (classification.kind !== 'transient' || (!classification.websocket && INSTANT_CODES.has(evidence.code)) || payload.signal?.aborted || (evidence.retryAfterMs ?? 0) > 60000) return terminal()
        const key = sessionIdOf(payload.agent) + ':' + payload.turn + ':' + payload.step + ':' + payload.provider
        const count = wsRetries.get(key) ?? 0
        if (count >= wsMaxRetries) return terminal()
        wsRetries.set(key, count + 1)
        await abortableDelay(Math.max(evidence.retryAfterMs ?? 0, classification.retryDelayMsFloor ?? 0, Math.min(60000, wsInitialDelayMs * 2 ** count)), payload.signal)
        if (payload.signal?.aborted) return delegated
        return { kind: 'retry' }
      }

      const sessionId = sessionIdOf(payload.agent)
      if (sessionId.length === 0) return await downstream()
      reconcile()
      const entries = subscriptions.expand(store.activeEntries())
      if (entries.length === 0) return await downstream()

      const failureGeneration = generationOf(sessionId)
      // ★这一段的 `request` 在 0.2.2 下由上面那段 captureRequest 保证有值（见「0.2.2 接线补丁」）：
      //   它既是失败审计的 model 来源，也是 origin（起始路由）的权威落点。
      const request = runtime.requestOf(sessionId)
      if (request) runtime.rememberConfig(sessionId, request.config)
      else { const header = asRecord(sessionOf(payload.agent)?.requestHeader?.()?.config); if (header.provider && header.model) runtime.rememberConfig(sessionId, header) }
      // 记录 origin（本会话切换前的起始路由）——只记第一次，供回合起点复位用。
      //
      // ★取值的权威性顺序：`payload.provider` 是**这次失败请求实际用的**供应商（最权威），
      //   模型则只能从 durable 请求头里读（`request-error` 负载不带 model）。
      //   ★拿不到 origin 是**必须留痕**的严重情况：没有 origin 就没有「回主模型」的落点，
      //   该会话会被永久留在备用模型上（静默退化）。所以这里明着告警，不装作没事。
      if (runtime.originOf(sessionId) === null) {
        const provider = clean(payload.provider) || (loggedRoute(payload.agent)?.provider ?? '')
        const model = loggedRoute(payload.agent)?.model ?? ''
        if (provider.length > 0 && model.length > 0) {
          runtime.rememberOrigin(sessionId, provider, model)
        } else {
          log('warn', `取不到起始路由（会话 ${sessionId}：provider="${provider}" model="${model}"）`
            + '——本轮仍会切换，但「回合起点回主模型」将失效，请检查会话请求头是否可读')
        }
      }

      // 逐个候选：先跳过已试过/与当前相同（nextCandidate 负责），再做**预检**。
      // 预检把「必然失败」的条目提前剔掉（例如路由不存在、模型不在目录、供应商没配凭据），
      // 免得白烧一个顺位——szg 侧的同款纪律是「拒绝拿当前供应商的 Key 打别家端点」。
      //
      // 循环上界 = 链长 + 1：每轮都 `markTried` 一个条目，候选必然递减，上界只是
      // 「绝不无限循环」的护栏（防御未来改动引入不前进的分支）。
      const currentProvider = clean(payload.provider)
      // ── P2：账号级失败 → 记冷却 ──
      // 归属判定见 failure.ts 的 `scope`：
      //   · account（额度窗口 / 计费额度 / 鉴权 / 区域·工作区策略）→ 给**这条路由**记冷却，
      //     并让展开后的同族账号顶上（entries 已按族展开，且展开时会跳过冷却账号）；
      //   · transient / model → 不记冷却（瞬时错误不该让账号被打入冷宫）。
      if (classification.scope === 'account' && currentProvider.length > 0) {
        const cause = classification.kind === 'usage-window' ? 'usage-window' : classification.kind === 'auth' ? 'auth' : 'account-route'
        try {
          const record = subscriptions.record(currentProvider, cause, classification.reason, evidence.message, Date.now(), evidence.retryAfterMs)
          log('warn', `账号级失败：${currentProvider} 记入冷却至 ${record.until === null ? '（需人工处理）' : new Date(record.until).toISOString()}（${cause}：${classification.reason}）`)
        } catch (error) {
          log('warn', `冷却表写入失败（不影响本次切换）：${errorText(error)}`)
        }
      }
      // 当前模型取 durable 请求头（权威）：request-error 负载只带 provider，不带 model。
      const currentModel = runtime.activeEntry(sessionId)?.model
        ?? loggedRoute(payload.agent)?.model
        ?? ''
      for (let step = 0; step <= entries.length; step += 1) {
        const candidate = nextCandidate(entries, currentProvider, currentModel, runtime.triedSet(sessionId))
        if (candidate === null) break
        runtime.markTried(sessionId, candidate.entry)

        const check = await withTimeout(catalog.precheck(candidate.entry), capabilityTimeoutMs, '候选预检超时')
        if (payload.signal?.aborted || generationOf(sessionId) !== failureGeneration || chainFingerprint !== JSON.stringify(store.activeEntries())) { reconcile(); return await downstream() }
        if (!check.ok) {
          log('warn', `跳过候选 ${describeEntry(candidate.entry)}：${check.reason}`)
          continue
        }

        const ordinal = candidate.index + 1
        const from = routeLabel(currentProvider || clean(request?.config.provider), request?.config.provider === currentProvider ? clean(request.config.model) : currentModel)

        // ── 0.2.2 契约：把目标路由写进「本步 selection」，再让内核 retry ──
        //
        // retry 循环复用 preStep 捕获的同一个 selection 对象作为 prepareRequest 的 seed，
        // 因此这里**原地改写**它，下一次 attempt 就会用上备用路由（否则 agent/request 的
        // 硬校验会抛 "must keep the provider/model selection" 并终结本轮）。
        // 拿不到可写对象（未捕获 / 被冻结）时必须如实失败：绝不能让 retry 白撞一次硬校验。
        const stepSelection = stepSelections.get(sessionId)
        if (stepSelection === undefined || Object.isFrozen(stepSelection)) {
          log('error', `无法改写本步模型选择（会话 ${sessionId}，已捕获=${stepSelection !== undefined}）`
            + '——0.2.2 契约要求模型变更必须在 step 准备前完成，本次不重试、如实失败')
          runtime.clearPending(sessionId)
          hub.invalidate()
          return await downstream()
        }
        stepSelection.provider = candidate.entry.provider
        stepSelection.model = candidate.entry.model
        // 思考档位：能映射就写，映射不到就删（绝不把主模型档位泄漏给备用模型）。
        try {
          const mapping = await withTimeout(catalog.reasoning(candidate.entry, runtime.configOf(sessionId)?.['reasoningEffort'] as string | undefined, payload.signal), capabilityTimeoutMs, '推理能力查询超时')
          if (mapping.effort) stepSelection.reasoningEffort = String(mapping.effort)
          else delete stepSelection.reasoningEffort
        } catch {
          delete stepSelection.reasoningEffort
        }

        runtime.setPending(sessionId, { entry: candidate.entry, ordinal, code, from, message: redactFailureText(evidence.message), evidence: { code: evidence.code, upstreamCode: evidence.upstreamCode, status: evidence.status, retryAfterMs: evidence.retryAfterMs }, classification: classification.kind, reason: classification.reason, turn: payload.turn, step: payload.step, seq: Number(asRecord(asRecord(payload.agent)['session'])['seq'] ?? 0) })
        log('warn', '备用候选待真实成功确认：' + from + ' → ' + describeEntry(candidate.entry))
        return { kind: 'retry' }
      }

      runtime.clearPending(sessionId)
      hub.invalidate()
      log('warn', `「${code}」没有可用备用模型（链 ${entries.length} 条，本回合已试 ${runtime.triedCount(sessionId)}），如实失败`)
      return await downstream()
    } catch (error) {
      // 兜底：我的判定逻辑自己出错时，把恢复权交回内侧（官方重试/压缩），
      // 绝不让一个方法名写错就把整轮请求卡死。
      log('error', `agent/request-error 处理异常（交回下游）：${errorText(error)}`)
      return await downstream()
    }
  }, { prepend: true })

  // ── ③ agent/pre-step：回合起点复位 + 把切换通知说给模型听 ──
  ctx.on('agent/pre-step', async (payload: PreStepPayload, next: () => Promise<PreStepDecisionLike>) => {
    const sessionId = sessionIdOf(payload.agent)
    // 回合起点：清尝试记录 + 清除降级态 ⇒ 下一请求回主模型。
    // 放在 next() 调用**之前**：装配与请求都发生在这之后，早复位才来得及生效。
    //
    // 判据 = `step === 1` **或** 回合号变化。后者是防内核首步编号差异（0/1 起）的兜底；
    // 复位本身幂等，宁可多复位一次，也不接受「某次升级后降级态跨回合泄漏」。
    const turn = typeof payload.turn === 'number' ? payload.turn : undefined
    const turnChanged = turn !== undefined && seenTurns.get(sessionId) !== turn
    if (turnChanged) {
      seenTurns.set(sessionId, turn)
      pruneMergedArgs(sessionId, turn as number)
    }
    const turnStart = payload.step === 1 || payload.step === 0 || turnChanged
    // ── 0.2.2 契约适配：捕获本步 selection 对象（retry 复用同一个引用） ──
    //
    // 0.2.2 的 `preStep` 先用 `agent.model.current()` 捕获 selection，再把它按**引用**塞进
    // 本 waterfall 的 payload，并在 retry 循环里反复用它做 `prepareRequest` 的 seed。于是：
    //   ① `agent/request` 不能再改路由（会抛硬校验错）；
    //   ② 想让「本步重试」换路由，只能原地改写这个对象。
    // 冻结保护：真被冻结就跳过（退化为如实失败，绝不抛错打断回合）。
    const captured = payload.modelSelection
    if (captured !== undefined && !Object.isFrozen(captured)) stepSelections.set(sessionId, captured)
    else if (captured !== undefined) stepSelections.delete(sessionId)

    // 本步请求事实（供 session/event 的成功确认与审计使用）：
    // 0.2.2 下 selection 就是内核本步真正要发的路由，比任何旁路推测都权威。
    if (sessionId.length > 0 && captured !== undefined && !Object.isFrozen(captured)
      && typeof captured.provider === 'string' && typeof captured.model === 'string') {
      runtime.captureRequest(sessionId, { provider: captured.provider, model: captured.model, ...(typeof (captured as SelectionLike).reasoningEffort === 'string' && (captured as SelectionLike).reasoningEffort!.length > 0 ? { reasoningEffort: (captured as SelectionLike).reasoningEffort } : {}) } as Record<string, unknown>, turn, payload.step, Number(asRecord(asRecord(payload.agent)?.['session'])?.['seq'] ?? 0))
    }

    // 回合起点纠偏：上一回合降级成功会把 durable 请求头停在备用路由，`model.current()` 因此
    // 回落到备用模型。这里在装配/请求之前直接改回 origin（含思考档位），让回合第一步就走主模型。
    if (turnStart && sessionId.length > 0 && payload.signal?.aborted !== true) {
      const origin = runtime.originOf(sessionId)
      const sel = stepSelections.get(sessionId)
      if (origin !== null && sel !== undefined && !Object.isFrozen(sel)) {
        // ── 回主模型时「落点」怎么定（★0.2.2 迁移时这段逻辑一度丢失，已补回）──
        //
        // 「回主模型」的语义是回到**触发之前的那个模型**，而不是「留在某家备用模型上」。
        // 若起始账号仍在冷却，正确落点是**同族的另一份可用账号**（同模型、另一条路由）：
        // 既避开已知失败账号、又不把用户丢在无关的备用模型上。
        // 全族都不可用（都冷却/停用/不覆盖该模型）时，仍按契约先回起始路由 ——
        // 上游不可重试类错误秒级返回，本回合再切换一次，成本仅一次调用。
        const cooling = subscriptions.cooling(origin.provider)
        let target: ChainEntry = origin
        let reason = '回合起点回主模型'
        if (cooling !== null) {
          const sibling = subscriptions.siblingOf(origin.provider, origin.model)
          if (sibling !== null) {
            target = { provider: sibling.route, model: origin.model }
            reason = `回合起点回主模型（${origin.provider} 冷却中，同族账号 ${sibling.route} 顶上）`
            log('info', `起始账号 ${origin.provider} 仍在冷却（${cooling.cause ?? '未知'}，至 ${cooling.until === null ? '—' : new Date(cooling.until).toISOString()}），`
              + `回同族账号 ${sibling.route}（同模型 ${origin.model}，会话 ${sessionId}）`)
          } else {
            reason = '回合起点回主模型（起始账号冷却中，同族无可用账号）'
            log('info', `起始账号 ${origin.provider} 仍在冷却且同族无可用账号，仍先回起始路由（会话 ${sessionId}）`)
          }
        }
        if (sel.provider !== target.provider || sel.model !== target.model) {
          sel.provider = target.provider
          sel.model = target.model
          const effortValue = runtime.configOf(sessionId)?.['reasoningEffort']
          if (typeof effortValue === 'string' && effortValue.trim().length > 0) sel.reasoningEffort = effortValue
          else delete sel.reasoningEffort
          log('info', `${reason}：${routeLabel(target.provider, target.model)}（会话 ${sessionId}）`)
        }
      }
    }
    if (turnStart && sessionId.length > 0 && payload.signal?.aborted !== true) {
      bumpSession(sessionId)
      pendingNotices.delete(sessionId)
      for (const key of wsRetries.keys()) if (key.startsWith(sessionId + ':')) wsRetries.delete(key)
      if (runtime.resetForNewTurn(sessionId)) {
        // ★必须推一帧状态：否则前端徽标会在回合间继续显示「当前使用顺位 N」，
        //   用户看到的仍然是「没切回去」（状态推送是徽标唯一的更新来源）。
        hub.invalidate()
        log('info', `回合起点已恢复起始路由（会话 ${sessionId}）——额度恢复即自然回归`)
      }
    }
    const decision = await next()
    try {
      if (sessionId.length === 0 || decision === undefined || decision.kind !== 'enter') return decision
      if (payload.signal?.aborted === true) return decision
      const notice = pendingNotices.get(sessionId)
      if (notice === undefined) return decision
      // Consume only after the logged message has been constructed successfully.
      const text = [
        '📌 多模型使用顺序（系统自动降级，不是用户的新指令）',
        notice.length > RENDER_MAX ? `${notice.slice(0, RENDER_MAX)}…` : notice,
        '请直接继续原来的任务，不要回复这条通知、也不要把它当作新的用户回合。',
      ].join('\n')
      const message = createUserMessage({
        content: [{ type: 'text' as const, text }],
        source: {
          kind: 'plugin:szg-model-chain' as const,
          form: 'snapshot' as const,
          sections: [{ name: '模型降级通知', text }],
        },
      })
      const messages = decision.messages ?? []
      const accepted = { ...decision, messages: [...messages, message] }
      pendingNotices.delete(sessionId)
      return accepted
    } catch (error) {
      // 注入失败 = 模型这一步没看到通知：保留 pending，下一步再试（绝不静默丢弃）。
      log('warn', `切换通知注入失败（保留待下次注入）：${errorText(error)}`)
      return decision
    }
  })

  /**
   * 回合结束：把**会话所选的模型**恢复成降级前的 origin。
   *
   * ★为什么必须在回合结束做，而不是只等下一轮请求：
   *   降级期间备用模型会成功发请求，内核把 `request/header` 落成备用路由；
   *   官方模型选择投影（`modelSelection.lastUsed`）因此把「当前模型」显示成备用模型。
   *   用户手动暂停/回合结束后，他选的原模型不该被这个临时降级永久改掉——否则模型选择器
   *   会一直显示备用模型，直到下一次请求才被插件偷偷改回来（用户视角就是「功能改了我的模型」）。
   *
   * 做法：在回合结束的 microtask 里追加一条 durable `model/selection`（origin）。
   *   · 投影立刻变成「origin（pending）」→ 模型选择器/下一轮都显示原模型；
   *   · 不调用官方 `sessionController.selectModel()`：那条路会顺手把**全局默认模型**
   *     也存成 origin（`agentDefaultModel.saveSelection`），本插件绝不能改用户默认设置；
   *   · 不伪造 `request/header`：那会污染 durable 请求事实；
   *   · 必须 `queueMicrotask` 而不是同步 append：`session/event` 观察者正在 commit 回调里，
   *     同步 append 会撞内核的「append 重入」保护；
   *   · append 前用 `session.seq` 快照做闸门：若此刻已经出现新事件（用户秒发下一条消息、
   *     或新回合已开始），放弃恢复，绝不覆盖更新的用户选择；
   *   · 用 `restoringSelections` 同步窗口标记，让本插件的 `model/selection` 观察者知道
   *     这条事件是我们恢复原模型写的，不是用户手动换模型（后者才需要交出控制权）。
   * @param session - 本回合结束的 Session 对象。
   * @param sessionId - 会话 id。
   */
  const restoreSelectionAfterTurn = (session: unknown, sessionId: string): void => {
    const origin = runtime.originOf(sessionId)
    if (origin === null) return
    const header = sessionRoute(session)
    if (header === null) return
    if (header.provider === origin.provider && header.model === origin.model) return
    // 原调用配置里的思考档位：会话选择要连档位一起还原，否则模型回去了档位却停在备用档。
    const originalConfig = runtime.configOf(sessionId)
    const effortValue = originalConfig?.['reasoningEffort']
    const effort = typeof effortValue === 'string' && effortValue.trim().length > 0 ? effortValue : undefined
    const expected = { provider: origin.provider, model: origin.model }
    const seqAtTurnEnd = Number(asRecord(session)['seq'])
    queueMicrotask(() => {
      try {
        // 异步窗口里重新核对：origin 还在、还是同一个起点路由（用户没在这期间换模型）。
        const latest = runtime.originOf(sessionId)
        if (latest === null || latest.provider !== expected.provider || latest.model !== expected.model) return
        // 有任何新事件（新回合/用户选择/压缩…）就不动：宁可不恢复，也不覆盖更新的状态。
        if (Number.isFinite(seqAtTurnEnd) && Number(asRecord(session)['seq']) !== seqAtTurnEnd) return
        const current = sessionRoute(session)
        if (current !== null && current.provider === expected.provider && current.model === expected.model) return
        const append = asRecord(session)['append']
        if (typeof append !== 'function') return
        const selection: Record<string, unknown> = { provider: expected.provider, model: expected.model }
        if (effort !== undefined) selection['reasoningEffort'] = effort
        restoringSelections.add(sessionId)
        try {
          ;(append as (type: string, data: unknown) => unknown).call(session, 'model/selection', selection)
        } finally {
          restoringSelections.delete(sessionId)
        }
        log('info', `回合结束：已把会话模型选择恢复到 ${routeLabel(expected.provider, expected.model)}（会话 ${sessionId}）`)
      } catch (error) {
        // 恢复失败只影响「选择显示」，绝不能让回合结束流程抛错。
        log('warn', `恢复会话模型选择失败（不影响回合结束）：${errorText(error)}`)
      }
    })
  }

  // ── ④ 用户手动换模型 → 完全交出控制权 ──
  //
  // durable `model/selection` 事件是「用户在会话里选了模型」的权威记录。一旦出现，
  // 说明方向盘回到用户手里：清掉该会话的降级态与 origin，本插件不再覆写路由。
  ctx.on('session/event', ((session: unknown, event: unknown) => {
    try {
      const record = asRecord(event)
      if (record['type'] === 'assistant/message') {
        const sessionId = stringOf(asRecord(session)['id'])
        const pending = runtime.pendingOf(sessionId), request = runtime.requestOf(sessionId)
        const data = asRecord(record.data), source = asRecord(asRecord(data.message).source)
        if (!pending || !request || data.interrupted || data.turn !== request.turn || data.step !== request.step || Number(record.seq) < request.seq || source.provider !== pending.entry.provider || source.model !== pending.entry.model) return
        const stream = Array.isArray(data.stream) ? data.stream : []
        const finish = stream.map(row => asRecord(asRecord(row).chunk)).findLast(chunk => chunk.type === 'finish')
        if (!['stop','tool-calls','max-tokens'].includes(stringOf(asRecord(finish?.reason).kind))) return
        reconcile()
        if (runtime.pendingOf(sessionId) !== pending) return
        runtime.confirm(sessionId)
        const origin = runtime.originOf(sessionId)
        store.appendSwitch({ time: new Date().toISOString(), sessionId, from: pending.from, to: routeLabel(pending.entry.provider,pending.entry.model), ordinal: pending.ordinal, code: pending.code, originalCode: pending.code, message: pending.message, origin: origin ? routeLabel(origin.provider,origin.model) : undefined, classification: pending.classification, reason: pending.reason, reasoningNote: pending.reasoningNote, failure: pending.evidence, turn: pending.turn, step: pending.step, failureLogOffset: pending.seq })
        const text = pending.from + ' 请求失败（' + pending.classification + '：' + pending.reason + '），已按多模型使用顺序切换到第 ' + pending.ordinal + ' 个备用模型：' + describeEntry(pending.entry) + (pending.reasoningNote ? '（' + pending.reasoningNote + '）' : '')
        pendingNotices.set(sessionId,text); hub.announce({ kind: 'switched',text,sessionId }); hub.invalidate()
        return
      }
      if (record['type'] === 'turn/end') {
        const sessionId = stringOf(asRecord(session)['id'])
        if (sessionId.length === 0) return
        // ★降级只在**本回合**有效：回合结束就把降级态/待确认候选收掉。
        //
        // 为什么不能只依赖下一轮 pre-step 的复位：
        //   ① 两个回合之间前端徽标仍在宣称「当前使用顺位 N」，用户看到的就是「没切回去」；
        //   ② 一旦内核某条路径没有发出 `pre-step(step===1)`（中断/续跑/版本差异），
        //      降级态会**跨回合泄漏**，备用模型被一直用下去。
        // 这里提前收口是幂等的：下一轮 pre-step 复位时已无降级态，不会重复动作。
        bumpSession(sessionId)
        pendingNotices.delete(sessionId)
        for (const key of wsRetries.keys()) if (key.startsWith(sessionId + ':')) wsRetries.delete(key)
        if (runtime.resetForNewTurn(sessionId)) {
          hub.invalidate()
          log('info', `回合结束，已结束降级态（会话 ${sessionId}）——下一请求回起始路由`)
        }
        // ★降级不能永久改掉用户选的模型：回合结束（含手动暂停）就把会话选择也还原。
        restoreSelectionAfterTurn(session, sessionId)
        // 回合结束：本步 selection 引用已失效（下一回合会重新捕获），清掉避免悬空引用。
        stepSelections.delete(sessionId)
        return
      }
      if (record['type'] !== 'model/selection') return
      const sessionId = stringOf(asRecord(session)['id'])
      if (sessionId.length === 0) return
      if (restoringSelections.has(sessionId)) {
        // 我们自己写回的「恢复原模型」事件：保留 origin，不算用户手动换模型。
        log('info', `已恢复会话模型选择（会话 ${sessionId}）——保留起始路由，不算手动换模型`)
        return
      }
      bumpSession(sessionId)
      pendingNotices.delete(sessionId)
      if (runtime.activeEntry(sessionId) !== null || runtime.originOf(sessionId) !== null) {
      stepSelections.delete(sessionId)
        runtime.clear(sessionId)
        hub.invalidate()
        log('info', `检测到用户手动选择模型（会话 ${sessionId}）——已交出控制权`)
      }
    } catch {
      // 观察者绝不影响会话主流程。
    }
  }) as unknown as never)

  const validateEfforts = async (raw: unknown): Promise<void> => {
    await withTimeout(Promise.all(parseChain(raw)
      .filter(entry => typeof entry.reasoningEffort === 'string')
      .map(entry => catalog.reasoning(entry, undefined))), capabilityTimeoutMs, '思考能力校验超时，请重试')
  }

  // ── 数据面请求处理（路由在下面经 `ctx.inject` 注册）──
  //
  // ★`trust` 作为**参数**传进来而不是闭包捕获：数据面在「webServer/connection 就绪」
  //   的子上下文里注册（见下），connection 的取值时机与插件 apply 不同步，
  //   闭包捕获到的可能是 undefined（那就是「没校验就放行」的安全缺口）。
  /** 模型目录缓存（`provider → {at, rows}`）：目录变化慢，避免每次开页面都打宿主服务。 */
  const modelsCache = new Map<string, { at: number; rows: { id: string; name: string }[] }>()

  /**
   * 取某供应商的模型目录（带缓存与超时）。
   *
   * 缓存 + 超时这两条一起才有意义：缓存让「打开设置页」几乎零成本，
   * 超时让「宿主服务异常」不会把界面挂成永久加载（用户纪律：长时间无响应绝对避免）。
   * @param provider - 供应商路由。
   * @returns 模型清单（失败时抛错，由调用方转成 HTTP 状态）。
   */
  const modelsOf = async (provider: string): Promise<{ id: string; name: string }[]> => {
    const cached = modelsCache.get(provider)
    if (cached !== undefined && Date.now() - cached.at < MODELS_CACHE_MS) return cached.rows
    const rows = await withTimeout(
      catalog.models(provider),
      MODELS_TIMEOUT_MS,
      `拉取 ${provider} 的模型清单超时（宿主 llm 服务未在 ${String(MODELS_TIMEOUT_MS)}ms 内响应）`,
    )
    modelsCache.set(provider, { at: Date.now(), rows })
    return rows
  }

  /** 数据面请求处理（路径分派）。 */
  const handle = async (deps: { trust: ConnectionLike | undefined }, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 与 hint / ui / panel 同一道闸：`sameOrigin` 只拦「带外站 Origin」的浏览器跨站请求，
    // 对无 Origin 的本机脚本一律放行——不加这道闸，任何本机进程都能改这条链并触发切换。
    if (deps.trust === undefined) {
      writeJson(res, 503, { ok: false, error: '宿主缺少 connection 服务，无法校验请求来源' })
      return
    }
    // ★0.3.0 起 connection 不再有 requestRejection（调用会抛 TypeError，被 webServer 变 400）。
    //   该版本 webServer 对命名路由默认 auth='required'，未认证请求在进 handler 前已被拒；
    //   旧版仍有 requestRejection 时保留为插件自己的第二道闸。
    if (typeof deps.trust.requestRejection === 'function') {
      const rejection = deps.trust.requestRejection(req)
      if (rejection !== undefined) {
        writeJson(res, rejection, {
          ok: false,
          error: rejection === 401
            ? '需要先通过宿主认证：访问 dsh web 打印的带 token 地址，再刷新页面'
            : 'Host 不受信任',
        })
        return
      }
    }
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://localhost')
    } catch {
      writeJson(res, 400, { ok: false, error: '请求路径不合法' })
      return
    }
    const path = url.pathname

    if (path === EVENTS_PATH) {
      hub.open(req, res)
      return
    }
    if (path === STATE_PATH) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { ok: false, error: '只支持 GET' })
        return
      }
      writeJson(res, 200, { ok: true, ...snapshot() })
      return
    }
    // 模型目录：`GET /szg-model-chain/models?provider=xxx`（设置页下拉数据源）。
    //
    // ★这条路径**必须加超时**：`llm.listModels` 在 `@deepseek-ai/dsh-llm` 里是
    //   `@Remote` 方法，而经 `ctx.get('llm')` 拿到的是宿主服务的 Remote 代理——
    //   正常代理会落到同进程实现，但一旦代理把它当跨进程 RPC 发出去（实测：
    //   请求发出后**永不响应**，浏览器侧表现为「正在拉取…」永久卡住），
    //   没有超时就会把前端一起挂死。宁可 3 秒后如实报错，也不能挂住界面
    //   （「长时间无响应绝对避免」是用户定下的最高优先级纪律）。
    if (path === `${ROUTE_PREFIX}/capabilities`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { writeJson(res, 405, { ok: false, error: '只支持 GET' }); return }
      const entry = { provider: clean(url.searchParams.get('provider')), model: clean(url.searchParams.get('model')) }
      if (!entry.provider || !entry.model) { writeJson(res, 400, { ok: false, error: '缺 provider/model 参数' }); return }
      try { writeJson(res, 200, { ok: true, ...await withTimeout(catalog.capabilities(entry), capabilityTimeoutMs, '思考能力查询超时，请重试') }) }
      catch (error) { writeJson(res, 503, { ok: false, error: errorText(error) }) }
      return
    }
    if (path === `${ROUTE_PREFIX}/models`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        writeJson(res, 405, { ok: false, error: '只支持 GET' })
        return
      }
      const provider = clean(url.searchParams.get('provider'))
      if (provider.length === 0) {
        writeJson(res, 400, { ok: false, error: '缺 provider 参数' })
        return
      }
      try {
        const models = await modelsOf(provider)
        writeJson(res, 200, { ok: true, provider, models })
      } catch (error) {
        writeJson(res, 504, { ok: false, error: errorText(error) })
      }
      return
    }
    // 预检诊断：`POST /szg-model-chain/precheck`（只做判定，**不触发任何切换**）。
    // 存在的理由：预检是「切过去之前先确认这条路能发」的关键护栏，而它的判据依赖
    // 真实宿主服务（llm.prepareCall / settings / credentials）——没有这个只读入口，
    // 想验证它就只能真去触发一次降级，代价与噪音都太大。
    if (path === `${ROUTE_PREFIX}/precheck`) {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: '只支持 POST' })
        return
      }
      if (!sameOrigin(req)) {
        writeJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
        return
      }
      // 坏 JSON 明确拒绝：预检本身只读、不造成破坏，但把「解析失败」如实说出来
      // 比让它静默退化成「空条目 ⇒ 预检拒绝」强——后者会让调用方以为是「路由不可用」。
      const parsedBody = await readJsonBody(req, MAX_BODY_BYTES)
      if (parsedBody === null) {
        writeJson(res, 400, { ok: false, reason: '请求体不是合法 JSON', credentialsChecked: false })
        return
      }
      const body = asRecord(parsedBody)
      const entry = oneEntry(body)
      try {
        const result = await catalog.precheck(entry)
        writeJson(res, 200, { ok: result.ok, reason: result.reason, credentialsChecked: result.credentialsChecked })
      } catch (error) {
        writeJson(res, 500, { ok: false, reason: errorText(error), credentialsChecked: false })
      }
      return
    }
    if (path === ROUTE_PREFIX) {
      if (req.method === 'POST' || req.method === 'PUT') {
        if (!sameOrigin(req)) {
          writeJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
          return
        }
        const parsed = await readJsonBody(req, MAX_BODY_BYTES)
        // ★坏 JSON 必须**拒掉**，不能当作 `{}` 往下走：那会被 save 解读成
        //   「chainEnabled = false（缺字段按 false）+ entries 空」，于是一次畸形请求
        //   就**静默清空了用户的链**——「静默失败是最贵的失败」（本机铁律），
        //   而且是破坏性的：用户看不到任何报错，配置却没了。
        if (parsed === null) {
          writeJson(res, 400, { ok: false, error: '请求体不是合法 JSON（或超过大小上限），已拒绝以免误清空配置' })
          return
        }
        const body = asRecord(parsed)
        const action = clean(body['action']) || 'save'
        if (action === 'reset') {
          // 手动归位：清掉降级态（下一回合/下一步即回起始路由），**并把会话选择写回 origin**。
          // 归位是用户手动「暂停/停止使用备用模型」的入口之一，不能只清内存状态。
          const sessionId = clean(body['sessionId'])
          if (sessionId) bumpSession(sessionId); else configGeneration++
          if (sessionId.length > 0) {
            pendingNotices.delete(sessionId)
            runtime.resetForNewTurn(sessionId)
            restoreSelectionForSession(sessionId)
          } else {
            const restoreIds = runtime.originSessions()
            pendingNotices.clear()
            runtime.resetAll()
            for (const id of restoreIds) restoreSelectionForSession(id)
          }
          hub.announce({
            kind: 'reset',
            text: sessionId.length > 0 ? `已归位会话 ${sessionId}` : '已归位全部会话',
            ...(sessionId.length > 0 ? { sessionId } : {}),
          })
          hub.invalidate()
          writeJson(res, 200, { ok: true, ...snapshot() })
          return
        }
        try {
          if (body['chainEnabled'] === true) await validateEfforts(body['entries'])
          const saved = store.save({ chainEnabled: body['chainEnabled'], entries: body['entries'] }, 'web')
          hub.announce({
            kind: 'saved',
            text: saved.chainEnabled
              ? `已保存：功能开启，备用链 ${saved.entries.length} 条`
              : '已保存：功能关闭',
          })
          writeJson(res, 200, { ok: true, ...snapshot() })
        } catch (error) {
          writeJson(res, 500, { ok: false, error: errorText(error) })
        }
        return
      }
      writeJson(res, 405, { ok: false, error: '只支持 POST' })
      return
    }
    writeJson(res, 404, { ok: false, error: 'not-found' })
  }

  // ── 数据面注册（可选能力：服务缺席时不挂，核心降级照常工作）──
  //
  // ★用 `ctx.inject(['webServer','connection'], cb)` 而不是「apply 时 ctx.get 取一次」：
  //   后者在宿主服务**晚于本插件挂载**时会取到 undefined 并**静默跳过**路由注册——
  //   症状正是「页面有设置项、接口全 404」（实测踩过这条）。
  //   而 `inject` 是 cordis 的官方机制：服务就绪才调回调、服务卸载即释放，
  //   且**服务不存在时回调永不执行**——于是 headless（没有 webServer）天然安全，
  //   Web 宿主（服务晚挂）也能补上。一条写法同时解决两件事。
  ctx.inject(['webServer', 'connection'], (child) => {
    const webServer = child.get('webServer') as unknown as WebServerLike | undefined
    const trust = child.get('connection') as unknown as ConnectionLike | undefined
    if (webServer === undefined) {
      process.stderr.write('[szg-model-chain] webServer 服务缺席：不挂设置页数据面（核心降级能力照常工作）\n')
      return
    }
    if (trust === undefined) {
      process.stderr.write('[szg-model-chain] connection 服务缺席，数据面不做来源校验（仅本机场景可接受）\n')
    }
    try {
      child.effect(() => {
        const dispose = webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: (req, res) => handle({ trust }, req, res),
        })
        return () => { dispose() }
      }, 'szg-model-chain:routes')
    } catch (error) {
      process.stderr.write(`[szg-model-chain] 路由注册失败：${errorText(error)}\n`)
    }
  })

  // ── 工具：让模型自己也能看/改这条链 ──
  try {
    ctx.tools.register(defineTool({
      name: 'model_chain_status',
      description: '查看「多模型使用顺序」现状：是否开启、备用链内容与顺序、本机累计切换次数、'
        + '最近切换记录、以及当前哪些会话正跑在备用模型上。用户问「备用模型是怎么排的」'
        + '「刚才是不是切模型了」时用它。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      isConcurrencySafe: () => true,
      execute: () => {
        const state = store.current()
        const lines = [
          state.chainEnabled ? '多模型使用顺序：已开启' : '多模型使用顺序：已关闭（主模型不可用时不会切换）',
          `插件版本：${PLUGIN_VERSION.length > 0 ? PLUGIN_VERSION : '未知'}`,
          `备用链（${String(state.entries.length)} 条，按顺序使用）：${state.entries.length > 0 ? describeChain(state.entries) : '（空）'}`,
          `本机累计成功切换：${String(store.switchCount())} 次`,
        ]
        const degraded = runtime.degradedSessions()
        lines.push(degraded.length === 0
          ? '当前没有会话跑在备用模型上。'
          : `当前跑在备用模型上的会话：${degraded.map((row) => `${row.sessionId}（顺位 ${String(row.activeIdx)}：${describeEntry(row.activeEntry)}）`).join('；')}`)
        const recent = store.recentSwitches(5)
        if (recent.length > 0) {
          lines.push('最近切换：')
          for (const row of recent) lines.push(`  · ${row.time} ${row.from} → ${row.to}（顺位 ${String(row.ordinal)}，${row.classification ?? row.code}${row.reason ? '：' + row.reason : ''}）`)
        }
        return Promise.resolve(lines.join('\n'))
      },
    }))

    ctx.tools.register(defineTool({
      name: 'model_chain_set',
      description: '修改「多模型使用顺序」配置：开启/关闭，以及设置备用模型的有序链（主模型之后的降级顺序）。'
        + 'entries 传字符串数组，每项形如 `provider|model`（如 `zhipu|glm-4.7`）；也可传对象数组 '
        + '`[{provider, model, reasoningEffort?}]`；reasoningEffort省略继承主档位，null使用目标默认，字符串为该模型真实档位（含off/自定义）。整条链是一次性替换语义（不是追加）。用户说「把备用模型设成 …」'
        + '「打开多模型顺序」「关掉自动切换」时用它。',
      parameters: {
        enabled: { type: 'boolean', description: '是否开启「额度不足时自动切换」（留空 = 不改）' },
        entries: {
          type: 'array',
          items: { oneOf: [{ type: 'string' }, { type: 'object', properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true }, reasoningEffort: { oneOf: [{ type: 'string' }, { type: 'null' }] } }, additionalProperties: false }] },
          description: '备用链，按顺序；每项可为旧字符串 provider|model 或 {provider,model,reasoningEffort?}。档位省略=继承，null=目标默认，字符串=精确档位（off不是默认）。空数组清空链；关闭时允许保留暂不可用档位。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      isConcurrencySafe: () => true,
      execute: async (args) => {
        const current = store.current()
        const enabled = typeof args.enabled === 'boolean' ? args.enabled : current.chainEnabled
        const entries = args.entries === undefined ? current.entries : args.entries
        if (enabled) await validateEfforts(entries)
        const saved = store.save({ chainEnabled: enabled, entries }, 'tool')
        hub.announce({
          kind: 'saved',
          text: saved.chainEnabled ? `已更新备用链（${String(saved.entries.length)} 条）` : '已关闭多模型使用顺序',
        })
        return Promise.resolve(saved.chainEnabled
          ? `已更新：功能开启，备用链 ${String(saved.entries.length)} 条 —— ${saved.entries.length > 0 ? describeChain(saved.entries) : '（空，等于不切换）'}`
          : '已更新：功能关闭（主模型不可用时不会切换）。')
      },
    }))

    ctx.tools.register(defineTool({
      name: 'model_chain_reset',
      description: '把「多模型使用顺序」的运行态归位：让指定会话（或全部会话）立刻回到主模型，'
        + '不等下一轮。用户说「切回主模型」「别用备用模型了」时用它。',
      parameters: {
        sessionId: { type: 'string', description: '会话 id；留空 = 全部会话归位' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      isConcurrencySafe: () => true,
      execute: (args) => {
        const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        if (sessionId) bumpSession(sessionId); else configGeneration++
        if (sessionId.length > 0) {
          pendingNotices.delete(sessionId)
          runtime.resetForNewTurn(sessionId)
          restoreSelectionForSession(sessionId)
        } else {
          const restoreIds = runtime.originSessions()
          pendingNotices.clear()
          runtime.resetAll()
          for (const id of restoreIds) restoreSelectionForSession(id)
        }
        hub.announce({ kind: 'reset', text: sessionId.length > 0 ? `已归位会话 ${sessionId}` : '已归位全部会话' })
        return Promise.resolve(sessionId.length > 0
          ? `已归位会话 ${sessionId}：下一请求回到主模型。`
          : '已归位全部会话：下一请求回到主模型。')
      },
    }))
  } catch (error) {
    process.stderr.write(`[szg-model-chain] 工具注册失败：${errorText(error)}\n`)
  }

  // ── ④ 出站代理守卫：代理端点死了要让请求**自动改直连**（见 egress.ts 的事故复盘）──
  // 装在最外层 fetch 上；直连 URL（NO_PROXY / loopback）原样放行，对它们零影响。
  // 代理可达时仍走原链路（AI 专线）；不可达时用内置直连实现绕开代理。
  try {
    const guard = installEgressGuard(ctx, {
      enabled: resolved.egressGuard !== false,
      probeTimeoutMs: clamp(resolved.egressProbeTimeoutMs, 50, 5000, 250),
      probeCacheMs: clamp(resolved.egressProbeCacheMs, 250, 60000, 2000),
      onProxyDown: resolved.egressOnProxyDown === 'error' ? 'error' : 'direct',
      log,
    })
    log(guard.installed
      ? `出站代理守卫已安装（代理端点 ${guard.endpoints.join(' / ')}；不可达时处置=${guard.onProxyDown}；直连 URL 不经过守卫）`
      : guard.proxied
        ? '出站代理守卫未安装（配置已关闭）'
        : '出站代理守卫未安装（当前无 http(s) 代理策略，全部直连）')
  } catch (error) {
    log('warn', `出站代理守卫安装失败（不影响其它能力）：${errorText(error)}`)
  }

  // ── ⑤ 工具调用索引修复：上游把并行 tool-call 塞进同一个 index 时按 id 重编号（见 toolcall-repair.ts）──
  // 这是「Tool call "X": Unexpected non-whitespace character after JSON」的真正成因：
  // 网关的第 N 个调用仍报 index=0，宿主按 index 归档 ⇒ 两个 JSON 对象落进同一个块。
  try {
    const repair = installToolCallIndexRepair(ctx, {
      enabled: resolved.toolCallIndexRepair !== false,
      log,
    })
    log(repair.installed
      ? '工具调用索引修复已安装（同一 index 上的并行 tool-call 会按 id 拆开；参数原文不改）'
      : '工具调用索引修复未安装（配置已关闭）')
  } catch (error) {
    log('warn', `工具调用索引修复安装失败（不影响其它能力）：${errorText(error)}`)
  }

  log('info', `已就绪（${store.current().chainEnabled ? '功能开启' : '功能关闭'}，备用链 ${String(store.current().entries.length)} 条，数据目录 ${store.dir}）`)
}
