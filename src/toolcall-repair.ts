/**
 * 工具调用索引修复：上游把并行 tool-call 塞进同一个 `index` 时，按 `id` 重新编号。
 *
 * ## 背景（实测同型报文）
 *
 * 报文长这样：
 *
 *   Tool call "read_image": Unexpected non-whitespace character after JSON at position 100
 *   (line 1 column 101)
 *
 *   Received arguments:
 *   {"file_path": "...\s01_a.png"}{"file_path": "...\s02_a.png"}
 *
 * 不是模型把 JSON 写坏了，也不是额度/账号问题。实测证据（同一把 key、同一条请求，连续 5 次）：
 *
 *   distinct_index=[0]    ← 两个 tool_calls 都带 index=0，22 个 chunk
 *   distinct_index=[0,1]  ← 正常本该是两条
 *
 * 网关下发的第一个块给出 `id=call_xx name=read_a`，随后的参数增量块**只带 index、不带 id**，
 * 第二个调用再来时 `id=call_yy` 但 **index 仍然是 0**。宿主侧的累加器只按 `index` 归档
 * （`ensureToolCallBlock` 先查 index，命中就不再新建块），于是 read_b 的参数字节被追加到
 * read_a 的同一个块后面 —— 一个块里躺着两个完整 JSON 对象，`JSON.parse` 必然报
 * "Unexpected non-whitespace character after JSON"。
 *
 * 触发概率实测约 1/4，且 `parallel_tool_calls: false` **压不住**（网关不遵守该字段）。
 * 宿主在运行中的 `app.asar` 里且文件被占用，不能就地打补丁；所以在插件层做。
 *
 * ## 修法
 *
 * 在 `globalThis.fetch` 外面包一层：只要响应是 SSE（`text/event-stream`），就把每个
 * `data: {...}` 里 `choices[].delta.tool_calls[].index` **按 id 重新编号**，再交回宿主。
 * 规则：
 *
 *   · 带 `id` 的块 = 一个新调用开始 ⇒ 从 id→新索引表里取，取不到就分配下一个序号；
 *   · 不带 `id` 的块 = 参数增量 ⇒ 沿用「该 incoming index 最近一次归属的新索引」；
 *   · 参数原文一个字节都不动。
 *
 * ## 为什么这样是安全的
 *
 * 正常流（每条 tool_call 各有自己的 index、每个 id 只出现一次）经过重编号后
 * 顺序仍然是 0,1,2…，与原始完全一致；只有「同 index 出现第二个 id」这种畸形流才会被拆开。
 * 不解析 JSON 的行（心跳、`[DONE]`、纯文本增量）原样透传，连 `JSON.parse` 都不调。
 *
 * @module dsh-szg-model-chain/toolcall-repair
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 一次流内的重编号状态（每个响应独立一份，不能跨请求共享）。 */
export interface ReindexState {
  /** 下一个可用索引。 */
  next: number
  /** 调用 id → 新索引。 */
  idToIndex: Map<string, number>
  /** 上游原始 index → 当前归属的新索引。 */
  incomingToIndex: Map<number, number>
  /** 实际改写过的 tool_calls 条数（用于日志与自检）。 */
  repaired: number
  /** 见过的畸形流次数（同一 incoming index 上出现第二个不同 id）。 */
  collisions: number
}

export function newReindexState(): ReindexState {
  return { next: 0, idToIndex: new Map(), incomingToIndex: new Map(), repaired: 0, collisions: 0 }
}

interface RawToolCall {
  index?: number
  id?: string
  [key: string]: unknown
}

/**
 * 就地把一条 delta.tool_calls 的索引改成稳定唯一值。
 *
 * @param calls - 上游下发的 `delta.tool_calls`（会被原地改写）。
 * @param state - 本流的重编号状态。
 */
export function reindexToolCalls(calls: RawToolCall[], state: ReindexState): void {
  for (const call of calls) {
    const id = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined
    const incoming = typeof call.index === 'number' ? call.index : 0
    let assigned: number | undefined
    if (id !== undefined) {
      assigned = state.idToIndex.get(id)
      if (assigned === undefined) {
        // 同一个 incoming index 上换了个新 id ⇒ 上游把并行调用合到一个槽位了。
        if (state.incomingToIndex.has(incoming)) state.collisions += 1
        assigned = state.next
        state.next += 1
        state.idToIndex.set(id, assigned)
        state.incomingToIndex.set(incoming, assigned)
      }
    } else {
      assigned = state.incomingToIndex.get(incoming)
    }
    if (assigned === undefined) {
      // 没见过 id 的裸增量（少数网关直接从头开始只给 index）：保持原样。
      continue
    }
    if (call.index !== assigned) {
      call.index = assigned
      state.repaired += 1
    }
  }
}

/**
 * 改写一行 SSE 文本（不含行尾换行符）。
 *
 * @param line - 一行原始 SSE。
 * @param state - 本流状态。
 * @returns 改写后的行；不需要改写时原样返回同一个字符串。
 */
export function reindexSseLine(line: string, state: ReindexState): string {
  const at = line.indexOf('data:')
  if (at < 0) return line
  const head = line.slice(0, at + 5)
  const payload = line.slice(at + 5).trim()
  // 快路径：绝大多数行（文本增量、心跳、[DONE]）连解析都不需要。
  if (payload.length === 0 || payload[0] !== '{' || !payload.includes('"tool_calls"')) return line
  let obj: unknown
  try {
    obj = JSON.parse(payload)
  } catch {
    return line
  }
  const choices = (obj as { choices?: unknown }).choices
  if (!Array.isArray(choices)) return line
  let touched = false
  for (const choice of choices) {
    const delta = (choice as { delta?: unknown }).delta
    if (typeof delta !== 'object' || delta === null) continue
    const calls = (delta as { tool_calls?: unknown }).tool_calls
    if (!Array.isArray(calls) || calls.length === 0) continue
    const before = state.repaired
    reindexToolCalls(calls as RawToolCall[], state)
    if (state.repaired !== before) touched = true
  }
  if (!touched) return line
  return head + ' ' + JSON.stringify(obj)
}

/** 把整段 SSE 文本过一遍（只用于测试与离线回放；线上走流式转换器）。 */
export function reindexSseText(text: string): { text: string; repaired: number; collisions: number } {
  const state = newReindexState()
  const out = text.split('\n').map((line) => reindexSseLine(line, state)).join('\n')
  return { text: out, repaired: state.repaired, collisions: state.collisions }
}

/**
 * 流式改写器：按行重编号，其余字节原样透传。
 *
 * 不做整段缓冲（会破坏首字延迟），只在行边界上切；半个行留到下一块。
 */
export class SseReindexer {
  state = newReindexState()
  buffer = ''
  private readonly onRepair: ((state: ReindexState) => void) | undefined

  constructor(onRepair?: (state: ReindexState) => void) {
    this.onRepair = onRepair
  }

  /** 喂一块解码后的文本，返回可以立刻下发的文本。 */
  push(text: string): string {
    this.buffer += text
    const cut = this.buffer.lastIndexOf('\n')
    if (cut < 0) return ''
    const complete = this.buffer.slice(0, cut + 1)
    this.buffer = this.buffer.slice(cut + 1)
    const lines = complete.split('\n')
    for (let i = 0; i < lines.length; i += 1) lines[i] = reindexSseLine(lines[i]!, this.state)
    if (this.state.collisions > 0) this.onRepair?.(this.state)
    return lines.join('\n')
  }

  /** 流结束时把残留的半个行吐出来。 */
  flush(): string {
    if (this.buffer.length === 0) return ''
    const rest = reindexSseLine(this.buffer, this.state)
    this.buffer = ''
    return rest
  }
}

export interface ToolCallRepairContext {
  effect: (fn: () => () => void, label?: string) => void
}

export interface ToolCallRepairOptions {
  enabled?: boolean
  log?: (level: 'info' | 'warn', message: string) => void
  /** 仅测试注入。 */
  fetchImpl?: typeof fetch
}

/**
 * 安装工具调用索引修复（幂等：重复调用由上一实例的 `ctx.effect` 还原）。
 *
 * @param ctx - 插件上下文，只用 `effect` 做自动拆卸。
 * @param options - 配置与测试注入。
 * @returns 是否真的装上了。
 */
export function installToolCallIndexRepair(
  ctx: ToolCallRepairContext,
  options: ToolCallRepairOptions = {},
): { installed: boolean } {
  if (options.enabled === false) return { installed: false }
  const target = options.fetchImpl ?? globalThis.fetch
  if (typeof target !== 'function') return { installed: false }
  const log = options.log ?? ((): void => {})
  /** 告警节流：同一分钟内只写一条，避免每次并行调用都刷屏。 */
  let warnedAt = 0

  const guard = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await target(input, init)
    const type = response.headers.get('content-type') ?? ''
    if (!/text\/event-stream/i.test(type) || response.body === null) return response
    const reindexer = new SseReindexer((state) => {
      if (Date.now() - warnedAt <= 60_000) return
      warnedAt = Date.now()
      log('warn', `上游把 ${String(state.collisions)} 个并行 tool-call 塞进同一个 index，已按 id 重编号修复（参数原文未改）`)
    })
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const out = reindexer.push(decoder.decode(chunk, { stream: true }))
        if (out.length > 0) controller.enqueue(encoder.encode(out))
      },
      flush(controller) {
        const rest = reindexer.flush()
        if (rest.length > 0) controller.enqueue(encoder.encode(rest))
      },
    }))
    // ★必须剥掉 content-encoding / content-length：fetch 交回来的 body 已经是解压后的
    //   明文，原样带上 `content-encoding: gzip` 会让下游再解压一次（直接炸），
    //   content-length 也对不上改写后的字节数。
    const headers = new Headers(response.headers)
    headers.delete('content-encoding')
    headers.delete('content-length')
    return new Response(body, { status: response.status, statusText: response.statusText, headers })
  }

  globalThis.fetch = guard as typeof globalThis.fetch
  ctx.effect(() => () => {
    // 只还原本实例装上去的那一层：被别的包装层覆盖时保持现状，不误删。
    if (globalThis.fetch === (guard as typeof globalThis.fetch)) globalThis.fetch = target
  }, 'szg-model-chain:toolcall-index-repair')
  // 装好即落一行「安装凭据」：热重载后据此确认新代码真的跑起来了（不是靠日志猜测）。
  try {
    const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
    const file = join(home, 'szg-model-chain', 'toolcall-repair.log')
    mkdirSync(join(file, '..'), { recursive: true })
    appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event: 'installed' }) + '\n', 'utf8')
  } catch {
    // 凭据写不进不影响修复本身。
  }
  return { installed: true }
}
