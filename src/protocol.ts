/**
 * 多模型使用顺序 · 跨半边协议（宿主 ↔ 浏览器）。
 *
 * 只放**常量与纯数据形状**：浏览器半边的 bundle 会内联本文件，因此这里不许出现
 * `node:*` 导入、不许出现宿主侧类型（否则 esbuild 会把它们拖进客户端图）。
 *
 * @module dsh-szg-model-chain/protocol
 */

/** 数据面前缀（宿主注册路由、浏览器拼 URL 共用同一常量）。 */
export const ROUTE_PREFIX = '/szg-model-chain'
/** 快照（GET，轮询兜底）。 */
export const STATE_PATH = '/szg-model-chain/state'
/** 事件通道（SSE 主通道）。 */
export const EVENTS_PATH = '/szg-model-chain/events'

/**
 * 链条目。
 *
 * ★与 szg 侧 `core/model_chain.py` 的格式契约逐字对齐：扁平字符串
 * `provider|model,provider|model`，条目分隔 `,`、供应商↔模型分隔 `|`。
 * 差异只有一条：**dsh 侧 provider 必填**——dsh 的路由标识是 `provider` + `model`
 * 两个字段（`GenerateOptions.provider` 不可省略），没有 szg 那种「按模型名反查供应商」
 * 的兜底（那是 szg 自研 LLM 客户端的私有逻辑，dsh 内核不提供）。
 */
export interface ChainEntry {
  /** 供应商路由（如 `ark` / `zhipu` / `deepseek-official`）。 */
  provider: string
  /** 模型 id（该供应商目录内的精确名字）。 */
  model: string
  /** undefined: inherit main; null: target default; string: exact supported id (including off). */
  reasoningEffort?: string | null
}

/** 运行时状态：某会话当前是否已降级、降到了第几顺位。 */
export interface SessionChainState {
  /** 会话 id（快照里带上，便于前端显示「哪个会话在用备用模型」）。 */
  sessionId: string
  /** 已成功切换到的**顺位**：0 = 仍在主模型；n = 链上第 n 条（1 起）。 */
  activeIdx: number
  /** 当前生效的链条目（activeIdx === 0 时为 null）。 */
  activeEntry: ChainEntry | null
  /** 本回合已尝试过的条目数（含失败尝试；诊断用，与顺位严格区分）。 */
  tried: number
  /** 最近一次触发切换的失败码（诊断用）。 */
  lastCode: string
  /** 最近一次切换时间（epoch 毫秒；0 = 从未切换）。 */
  pendingEntry?: ChainEntry | null
  pendingIdx?: number
  origin?: ChainEntry | null
  reasoningNote?: string
  switchedAt: number
}

/** 一条切换审计记录（落 `switches.jsonl`，只增不改）。 */
export interface SwitchRecord {
  /** ISO 8601。 */
  time: string
  sessionId: string
  /** 切换前路由（`provider/model`）。 */
  from: string
  /** 切换后路由。 */
  to: string
  /** 成功切到的顺位（1 起）。 */
  ordinal: number
  /** 触发的失败码。 */
  code: string
  /** 失败摘要：仅 error envelope 的 message，脱敏后截断，不保存请求/context。 */
  origin?: string
  classification?: string
  reason?: string
  failure?: { code: string; upstreamCode?: string; status?: number; retryAfterMs?: number }
  turn?: number
  step?: number
  /** Exclusive session log offset captured after the failed attempt; not an event seq. */
  failureLogOffset?: number
  originalCode?: string
  reasoningNote?: string
  message: string
}

/** 数据面快照（GET /state 与 SSE `state` 帧同形）。 */
export interface ChainSnapshot {
  /** 插件版本（来自包 `package.json`；用于判断运行中的实例是不是新代码）。 */
  version: string
  /** 总开关。 */
  enabled: boolean
  /** 链条目数。 */
  count: number
  /** 链条目（顺序即使用顺序）。 */
  entries: ChainEntry[]
  /** 人类可读整链（`1.ark / xxx → 2.zhipu / yyy`）。 */
  description: string
  /** 最近一次保存时间（ISO 8601）。 */
  updatedAt: string
  /** 当前处于降级态的会话（activeIdx >= 1 才列出——只在**真的切过**时才展示）。 */
  sessions: SessionChainState[]
  /** 本进程累计成功切换次数。 */
  switchCount: number
  /** 最近若干条切换审计（新→旧）。 */
  recentSwitches: SwitchRecord[]
  /** 可选的供应商路由（前端编辑器的下拉选项；可能为空数组）。 */
  providers: string[]
}

/** 数据面统一响应壳。 */
export type ChainResponse<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string }

/** SSE 动作帧（前端据此弹轻提示）。 */
export interface ChainEventFrame {
  /** `saved` = 配置已保存；`switched` = 发生了模型切换；`reset` = 已手动归位。 */
  kind: 'saved' | 'switched' | 'reset'
  /** 人类可读一句话。 */
  text: string
  /** 涉及会话（可选）。 */
  sessionId?: string
}

/** 收窄成普通对象。 */
export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/** 收窄成字符串（非字符串 → 空串）。 */
export function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 错误 → 可读文本（绝不抛）。 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name
  return String(error)
}
