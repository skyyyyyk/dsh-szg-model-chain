/**
 * 多模型使用顺序 · 宿主链路（浏览器半边）。
 *
 * 一条链路把配置与运行态送进 React（组件只负责渲染）：
 *  - 打开设置页时拉一次 `/szg-model-chain/state`；
 *  - 之后靠 SSE（`/events`）接推送 —— 切换是**插件自动做的**，不会有人点按钮，
 *    所以「状态一变就推」在这里不是可选项：没有推送，用户看不到「刚才切模型了」；
 *  - SSE 断线时退回轮询（10s），并在重连成功后立刻补拉一次全量（不漏掉断线期间的变化）。
 *
 * 与 token-report 链路的差别：报表是「你看一眼」的被动数据，60s 轮询足够；
 * 这条链有**主动事件**（模型切换/自动降级），必须走推送才能实时。
 *
 * @module dsh-szg-model-chain/client/link
 */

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
} from '../protocol.ts'

/** 链路状态（React 读取的不可变值：只有引用变化才算变化）。 */
export interface ChainLinkState {
  /** 生命周期阶段。 */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** 最近一次成功的快照。 */
  data: ChainSnapshot | null
  /** 失败原因（人类可读）。 */
  error: string | null
  /** 正在保存。 */
  saving: boolean
  /** 最近一条轻提示（保存成功 / 切换发生 / 已归位）。 */
  notice: string | null
  /** 推送通道是否在线（离线时界面可提示「正在轮询」）。 */
  streaming: boolean
  /** 某供应商的模型下拉数据（按 provider 缓存）。 */
  models: Record<string, { id: string; name: string }[]>
  /** 正在拉取的供应商集合。 */
  modelsLoading: Record<string, boolean>
  modelsErrors: Record<string, string | undefined>
  capabilities: Record<string, { loading: boolean; efforts: { id: string; name: string }[]; defaultEffort?: string; error?: string }>
}

/** 链路的对外能力面（由 `apply` 交给组件）。 */
export interface ChainLink {
  readonly state: {
    getSnapshot(): ChainLinkState
    subscribe(listener: () => void): () => void
  }
  /** 保存开关 + 链（整链替换）。 */
  save(enabled: boolean, entries: ChainEntry[]): Promise<boolean>
  loadCapabilities(provider: string, model: string, force?: boolean): Promise<void>
  /** 运行态归位（清降级态，让会话回主模型）。 */
  reset(sessionId?: string): void
  /** 拉某供应商的模型清单（有缓存则直接用）。 */
  loadModels(provider: string, force?: boolean): void
  /** 释放计时器与连接。 */
  dispose(): void
}

/** SSE 断线后的轮询兜底间隔（毫秒）。 */
const POLL_MS = 10_000

/**
 * 单次 HTTP 请求的超时（毫秒）。
 *
 * ★每个 fetch 都必须带它：浏览器的 HTTP/1.1 每源连接数有限（通常 6），而本插件自己
 *   就持有一条 SSE 长连接；用户多开几个标签页、或宿主侧某个处理器卡住时，请求会被
 *   **排队而不发出**——没有超时的表现就是界面永久停在「正在拉取…」，
 *   用户既看不到内容也看不到错误（实测踩过一次，根因是连接配额被占满）。
 *   宁可 15 秒后如实报错，也不能无限转圈（原则：长时间无响应绝对避免）。
 */
const REQUEST_TIMEOUT_MS = 15_000

/**
 * 组合「外部取消」与「超时」两个信号。
 *
 * 用 `AbortSignal.any`（而不是自己起一个计时器 + 手动 abort）：任何一路触发都中止，
 * 且不会在正常完成后留下悬挂的计时器。老浏览器没有该 API 时退回外部信号
 * （宁可少一层超时，也不能因为缺 API 就完全不发请求）。
 * @param external - 外部取消信号（可为 undefined）。
 * @returns 组合信号。
 */
function withTimeout(external: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  if (external === undefined) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([external, timeout])
  return external
}

/** 收窄成普通对象。 */
function asRows(value: unknown): { id: string; name: string }[] {
  if (!Array.isArray(value)) return []
  const out = []
  for (const row of value) {
    const record = asRecord(row)
    const id = stringOf(record['id'])
    if (id.length === 0) continue
    out.push({ id, name: stringOf(record['name']) || id })
  }
  return out
}

/**
 * 创建一条链路。生命周期归调用方（客户端插件的 `apply`）。
 * @returns 链路能力面。
 */
export function createChainLink(): ChainLink {
  const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined'
  const listeners = new Set<() => void>()
  let state: ChainLinkState = {
    status: 'idle',
    data: null,
    error: null,
    saving: false,
    notice: null,
    streaming: false,
    models: {},
    modelsLoading: {},
    modelsErrors: {},
    capabilities: {},
  }
  let disposed = false
  let source: EventSource | null = null
  let pollTimer: number | null = null
  let inflight: AbortController | null = null
  let reconnectTimer: number | null = null

  // A late HTTP snapshot must not overwrite a newer pushed state.
  let stateRevision = 0
  const publish = (patch: Partial<ChainLinkState>): void => {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  /** 拉一次全量快照。 */
  const load = async (): Promise<void> => {
    if (disposed) return
    inflight?.abort()
    const controller = new AbortController()
    inflight = controller
    const revision = stateRevision
    publish({ status: state.data === null ? 'loading' : state.status, error: null })
    try {
      const response = await fetch(STATE_PATH, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: withTimeout(controller.signal),
      })
      const body: unknown = await response.json()
      const record = asRecord(body)
      if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
      if (disposed || controller.signal.aborted || revision !== stateRevision) return
      const { ok: _ok, ...snapshot } = record
      stateRevision += 1
      publish({ status: 'ready', data: snapshot as unknown as ChainSnapshot, error: null })
    } catch (error) {
      if (disposed || controller.signal.aborted || revision !== stateRevision) return
      publish({ status: state.data === null ? 'error' : 'ready', error: errorText(error) })
    } finally {
      if (inflight === controller) inflight = null
    }
  }

  /** 应用一帧服务端推送（与轮询同形，只有一条应用路径）。 */
  const applyFrame = (payload: unknown): void => {
    const record = asRecord(payload)
    if (record['ok'] !== true) return
    const { ok: _ok, ...snapshot } = record
    stateRevision += 1
    publish({ status: 'ready', data: snapshot as unknown as ChainSnapshot, error: null })
  }

  /** 停轮询。 */
  const stopPolling = (): void => {
    if (pollTimer !== null) window.clearInterval(pollTimer)
    pollTimer = null
  }

  /** 起轮询（SSE 不在线时的兜底）。 */
  const startPolling = (): void => {
    if (!hasWindow || pollTimer !== null) return
    pollTimer = window.setInterval(() => { if (!disposed && !document.hidden) void load() }, POLL_MS)
  }

  /** 建 SSE 连接。 */
  const connect = (): void => {
    if (!hasWindow || disposed || typeof EventSource === 'undefined') {
      startPolling()
      return
    }
    try {
      source = new EventSource(EVENTS_PATH)
    } catch (error) {
      publish({ streaming: false, error: errorText(error) })
      startPolling()
      return
    }
    source.addEventListener('open', () => {
      // 重连成功：立刻补拉一次，避免漏掉断线期间发生的切换。
      publish({ streaming: true })
      stopPolling()
      void load()
    })
    source.addEventListener('state', (event) => {
      try {
        applyFrame(JSON.parse((event as MessageEvent).data))
      } catch {
        // 单帧坏了不影响后续帧。
      }
    })
    source.addEventListener('chain', (event) => {
      try {
        const frame = JSON.parse((event as MessageEvent).data) as ChainEventFrame
        if (frame !== null && typeof frame === 'object' && typeof frame.text === 'string') {
          publish({ notice: frame.text })
        }
      } catch {
        // 动作帧坏了不影响状态面。
      }
    })
    source.addEventListener('error', () => {
      // EventSource 自带重连；这里只把「不在线」如实反映出来并起轮询兜底。
      publish({ streaming: false })
      startPolling()
    })
  }

  /** 页面可见性变化：回到前台立刻补一次（看不到的那段时间可能发生过切换）。 */
  const visibility = (): void => {
    if (!hasWindow || disposed) return
    if (!document.hidden) void load()
  }
  if (hasWindow) document.addEventListener('visibilitychange', visibility)

  /** 统一的写请求。 */
  const write = async (body: Record<string, unknown>, pendingNotice: string): Promise<boolean> => {
    if (disposed || state.saving) return false
    const revision = stateRevision
    publish({ saving: true, notice: null })
    try {
      const response = await fetch(ROUTE_PREFIX, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: withTimeout(undefined),
      })
      const payload: unknown = await response.json()
      const record = asRecord(payload)
      if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
      const { ok: _ok, ...snapshot } = record
      if (revision === stateRevision) {
        stateRevision += 1
        publish({ status: 'ready', data: snapshot as unknown as ChainSnapshot, saving: false, notice: pendingNotice })
      } else {
        publish({ saving: false, notice: pendingNotice })
        void load()
      }
      return !disposed
    } catch (error) {
      publish({ saving: false, notice: `操作失败：${errorText(error)}` })
      return false
    }
  }

  connect()
  scheduleInitial()

  /** 首次拉取（订阅者出现前也把数据备好，避免第一帧空白）。 */
  function scheduleInitial(): void {
    if (!hasWindow) return
    void load()
  }

  return {
    state: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        if (state.status === 'idle') void load()
        return () => { listeners.delete(listener) }
      },
    },
    loadCapabilities: async (provider, model, force = false) => {
      const key = JSON.stringify([provider, model])
      if (disposed || !provider || !model || state.capabilities[key]?.loading || (!force && state.capabilities[key])) return
      const update = (value: ChainLinkState['capabilities'][string]) => publish({ capabilities: { ...state.capabilities, [key]: value } })
      update({ loading: true, efforts: [] })
      try {
        const response = await fetch(`${ROUTE_PREFIX}/capabilities?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`, { cache: 'no-store', signal: withTimeout(undefined) })
        const body = asRecord(await response.json())
        if (body.ok !== true) throw new Error(stringOf(body.error) || `HTTP ${response.status}`)
        update({ loading: false, efforts: asRows(body.efforts), ...(typeof body.defaultEffort === 'string' ? { defaultEffort: body.defaultEffort } : {}) })
      } catch (error) { update({ loading: false, efforts: [], error: errorText(error) }) }
    },
    save: (enabled: boolean, entries: ChainEntry[]): Promise<boolean> => {
      return write(
        { action: 'save', chainEnabled: enabled, entries },
        enabled ? `已保存：功能开启，备用链 ${String(entries.length)} 条` : '已保存：功能关闭',
      )
    },
    reset: (sessionId?: string): void => {
      void write(
        sessionId === undefined ? { action: 'reset' } : { action: 'reset', sessionId },
        sessionId === undefined ? '已归位全部会话' : `已归位会话 ${sessionId}`,
      )
    },
    loadModels: (provider: string, force = false): void => {
      if (disposed || provider.length === 0 || state.modelsLoading[provider]) return
      if (!force && (state.models[provider] !== undefined || state.modelsErrors[provider])) return
      publish({ modelsLoading: { ...state.modelsLoading, [provider]: true }, modelsErrors: { ...state.modelsErrors, [provider]: undefined } })
      void (async () => {
        try {
          const response = await fetch(`${ROUTE_PREFIX}/models?provider=${encodeURIComponent(provider)}`, {
            headers: { accept: 'application/json' },
            cache: 'no-store',
            signal: withTimeout(undefined),
          })
          const payload: unknown = await response.json()
          const record = asRecord(payload)
          if (record['ok'] !== true) throw new Error(stringOf(record['error']) || `HTTP ${response.status}`)
          publish({
            models: { ...state.models, [provider]: asRows(record['models']) },
            modelsLoading: { ...state.modelsLoading, [provider]: false },
          })
        } catch (error) {
          publish({
            modelsErrors: { ...state.modelsErrors, [provider]: errorText(error) },
            modelsLoading: { ...state.modelsLoading, [provider]: false },
            notice: `拉取 ${provider} 模型清单失败：${errorText(error)}`,
          })
        }
      })()
    },
    dispose: (): void => {
      disposed = true
      inflight?.abort()
      if (source !== null) {
        try {
          source.close()
        } catch {
          // 已经关掉了。
        }
        source = null
      }
      stopPolling()
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
      reconnectTimer = null
      if (hasWindow) document.removeEventListener('visibilitychange', visibility)
      listeners.clear()
    },
  }
}
