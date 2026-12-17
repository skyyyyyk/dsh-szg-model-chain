/**
 * 多模型使用顺序 · 会话降级态运行时（宿主半边，纯内存）。
 *
 * 一回合的生命周期（与 szg `tiered_brain.py::_run_inner_reset_chain` 同语义）：
 *
 * ```
 * turn 起点（pre-step, step===1）
 *   ├─ 清空本回合「已尝试」集合
 *   └─ 清除降级态 ⇒ 回到主模型（额度恢复即自然回归）
 *        ↓
 *   每个 step 的每次 attempt：
 *   ① agent/request        → 处于降级态则把路由换成链上那一条
 *   ② 请求失败（error/aborted finish）
 *   ③ agent/request-error  → 「此路不通」且链上有候选 ⇒ 置降级态 + 返回 retry
 *        ↓
 *   本轮继续执行（同一份持久历史，不重新装配、不丢进度）
 * ```
 *
 * ★为什么每轮起点要「先回主模型」：切换是运行时事实、绝不回写配置。若不恢复，
 *   主模型额度恢复后系统会一直用备用模型（用户设的主模型形同失效）。
 *   正解＝每轮起点先回主模型：可用则自然用它；仍不可用则本轮再次切换
 *   （不可重试类错误上游秒级返回，成本仅一次调用）。—— szg 侧实证结论，照搬。
 *
 * ★状态按**会话**隔离（不是全局）：一个会话降级到备用模型，不该影响另一个会话。
 *
 * @module dsh-szg-model-chain/runtime
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { clean } from './chain.ts'
import type { ChainEntry } from './protocol.ts'

export interface PendingSwitch { entry: ChainEntry; ordinal: number; code: string; from: string; message: string; classification: string; reason: string; turn?: number; step?: number; seq: number; reasoningNote?: string; evidence?: { code: string; upstreamCode?: string; status?: number; retryAfterMs?: number } }

/** 空集合单例（未尝试过的会话共享它，避免每次读都分配）。 */
const EMPTY_TRIED: ReadonlySet<string> = new Set<string>()

/** 单个会话的降级态。 */
interface SessionRuntime {
  /** 已成功切换到的**顺位**（0 = 仍在主模型；n = 链上第 n 条，1 起）。 */
  activeIdx: number
  /** 当前生效的链条目（activeIdx === 0 时为空）。 */
  activeEntry: ChainEntry | null
  /** 本回合已尝试过的候选键（`provider\u0000model`）——防「同一死路反复撞」。 */
  tried: Set<string>
  /** 最近一次触发切换的失败码（诊断）。 */
  lastCode: string
  /** 最近一次切换时间（epoch 毫秒）。 */
  switchedAt: number
  /**
   * 本会话**降级前**的起始路由（主模型）。
   *
   * ★为什么必须记住它：dsh 的请求头是 durable 的，一旦我把请求换成备用模型并成功落盘，
   * 下一轮内核手里的路由仍是备用模型。要「回主模型」就需要一个权威的「回去是回到哪」——
   * 那就是这里记的起始路由。它在用户手动换模型时被清掉（交出控制权）。
   */
  origin: ChainEntry | null
  reasoningNote?: string
  originalConfig?: Record<string, unknown>
  pending?: PendingSwitch
  request?: { config: Record<string, unknown>; turn?: number; step?: number; seq: number }
}

/** 供数据面展示的会话快照（与 `protocol.SessionChainState` 同形）。 */
export interface SessionRuntimeSnapshot {
  pendingEntry?: ChainEntry | null
  pendingIdx?: number
  origin?: ChainEntry | null
  reasoningNote?: string
  sessionId: string
  activeIdx: number
  activeEntry: ChainEntry | null
  tried: number
  lastCode: string
  switchedAt: number
}

/**
 * 全部会话的降级态仓库。
 *
 * pending / confirmed / tried 为进程内态；仅原始调用配置持久化到独立恢复文件。
 * 内核请求头本身是 durable 备用路由，重启不能靠清空内存来恢复主模型。
 * 恢复文件不修改用户模型选择或备用链配置；手动模型选择会删除对应恢复记录。
 */
export class ChainRuntime {
  private readonly sessions = new Map<string, SessionRuntime>()

  /** 本进程累计成功切换次数（数据面展示用）。 */
  private switches = 0
  private readonly durablePath?: string
  constructor(durablePath?: string) {
    this.durablePath = durablePath
    if (durablePath) try {
      const rows = JSON.parse(readFileSync(durablePath, 'utf8'))
      for (const [id, value] of Object.entries(rows)) {
        const row = value as { origin?: ChainEntry; config?: Record<string, unknown> }
        if (row.origin?.provider && row.origin.model) { this.rememberOrigin(id, row.origin.provider, row.origin.model); this.of(id).originalConfig = row.config }
      }
    } catch { /* missing or invalid recovery file: no guessed origin */ }
  }
  private persist(): void {
    if (!this.durablePath) return
    const rows: Record<string, unknown> = {}
    for (const [id, row] of this.sessions) if (row.origin) rows[id] = { origin: row.origin, config: row.originalConfig }
    try { mkdirSync(dirname(this.durablePath), { recursive: true }); writeFileSync(this.durablePath + '.tmp', JSON.stringify(rows)); renameSync(this.durablePath + '.tmp', this.durablePath) } catch { /* request must not depend on auxiliary persistence */ }
  }
  captureRequest(id: string, config: Record<string, unknown>, turn?: number, step?: number, seq = 0): void {
    this.of(id).request = { config: structuredClone(config), turn, step, seq }
  }
  requestOf(id: string) { return this.sessions.get(id)?.request }
  rememberConfig(id: string, config: Record<string, unknown>): void {
    this.rememberOrigin(id, String(config.provider ?? ''), String(config.model ?? ''))
    const row = this.of(id); row.originalConfig ??= structuredClone(config); this.persist()
  }
  configOf(id: string): Record<string, unknown> | undefined { const value = this.sessions.get(id)?.originalConfig; return value ? structuredClone(value) : undefined }
  setPending(id: string, pending: PendingSwitch): void { this.of(id).pending = pending }
  pendingOf(id: string): PendingSwitch | undefined { return this.sessions.get(id)?.pending }
  confirm(id: string): PendingSwitch | undefined { const p = this.pendingOf(id); if (!p) return; delete this.of(id).pending; this.of(id).reasoningNote = p.reasoningNote; this.markSwitched(id, p.entry, p.ordinal, p.code); return p }
  resetAll(): void { for (const id of this.sessions.keys()) this.resetForNewTurn(id) }
  clearPending(id: string): void { delete this.of(id).pending }


  /**
   * 取（或建）一个会话的运行时。
   * @param sessionId - 会话 id。
   * @returns 该会话的运行时（内部对象，调用方不得持有跨 await）。
   */
  private of(sessionId: string): SessionRuntime {
    let runtime = this.sessions.get(sessionId)
    if (runtime === undefined) {
      runtime = { activeIdx: 0, activeEntry: null, tried: new Set(), lastCode: '', switchedAt: 0, origin: null }
      this.sessions.set(sessionId, runtime)
    }
    return runtime
  }

  /**
   * 记住本会话降级前的起始路由（只记第一次；已有则不覆盖）。
   *
   * ★「只记第一次」是关键：一次降级链可能切换多次（A → B → C），起始路由始终是那个
   *   最初的主模型。若允许覆盖，第二次切换会把「B」记成起始路由，回合起点就回不到 A。
   * @param sessionId - 会话 id。
   * @param provider - 起始供应商路由。
   * @param model - 起始模型 id。
   */
  rememberOrigin(sessionId: string, provider: string, model: string): void {
    const runtime = this.of(sessionId)
    if (runtime.origin !== null) return
    const p = clean(provider)
    const m = clean(model)
    if (p.length === 0 || m.length === 0) return
    runtime.origin = { provider: p, model: m }
  }

  /**
   * 读本会话降级前的起始路由。
   * @param sessionId - 会话 id。
   * @returns 起始路由副本；从未降级过返回 null。
   */
  originOf(sessionId: string): ChainEntry | null {
    const runtime = this.sessions.get(sessionId)
    if (runtime === undefined || runtime.origin === null) return null
    return { ...runtime.origin }
  }

  /**
   * 所有**记有起始路由**的会话 id（含当前未处于降级态的会话）。
   *
   * 用途：手动归位 / 功能被关闭或改动时，把这些会话的「会话模型选择」也写回 origin——
   * 不只是清内存降级态。派生的会话副本，调用方可以安全遍历。
   * @returns 会话 id 列表。
   */
  originSessions(): string[] {
    const out: string[] = []
    for (const [sessionId, runtime] of this.sessions) if (runtime.origin !== null) out.push(sessionId)
    return out
  }

  /**
   * 本回合「已尝试」集合（只读视图；切换逻辑用它跳过死路）。
   * @param sessionId - 会话 id。
   * @returns 已尝试键集合（内部集合，调用方只读）。
   */
  triedSet(sessionId: string): ReadonlySet<string> {
    return this.sessions.get(sessionId)?.tried ?? EMPTY_TRIED
  }

  /**
   * 本回合已尝试的候选数（诊断用，与「顺位」严格区分——顺位只在**成功**时增长）。
   * @param sessionId - 会话 id。
   * @returns 已尝试条数。
   */
  triedCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.tried.size ?? 0
  }

  /**
   * 回合边界复位：清空尝试记录，并结束本回合的降级态（回到主模型）。
   *
   * ★「结束降级态」有两个时机会调用它：
   *   ① 新回合起点（`agent/pre-step` 的 step===1 / 回合号变化）——保证下一请求回主模型；
   *   ② **回合结束**（durable `turn/end` 事件）——降级只在本回合有效，回合一结束就收掉，
   *      否则状态栏/徽标会在两个回合之间继续宣称「当前使用备用模型」，而且一旦内核
   *      没有按预期发 `pre-step(step===1)`，还会真的把备用路由带进下一回合。
   * @param sessionId - 会话 id。
   * @returns true = 本次确实清掉了降级态或待确认候选（调用方据此刷新状态推送/记日志）。
   */
  resetForNewTurn(sessionId: string): boolean {
    const runtime = this.of(sessionId)
    const wasDegraded = runtime.activeIdx !== 0 || runtime.activeEntry !== null || runtime.pending !== undefined
    runtime.tried.clear()
    runtime.lastCode = ''
    delete runtime.reasoningNote
    delete runtime.pending
    delete runtime.request
    runtime.activeIdx = 0
    runtime.activeEntry = null
    runtime.switchedAt = 0
    return wasDegraded
  }

  /**
   * 当前应生效的链条目（降级态下非空）。
   * @param sessionId - 会话 id。
   * @returns 链条目副本；未降级返回 null。
   */
  activeEntry(sessionId: string): ChainEntry | null {
    const runtime = this.sessions.get(sessionId)
    if (runtime?.pending) return { ...runtime.pending.entry }
    if (runtime === undefined || runtime.activeEntry === null) return null
    return { ...runtime.activeEntry }
  }

  /**
   * 是否已尝试过某候选。
   * @param sessionId - 会话 id。
   * @param entry - 候选条目。
   * @returns 是否已尝试（含失败尝试）。
   */
  hasTried(sessionId: string, entry: ChainEntry): boolean {
    const runtime = this.sessions.get(sessionId)
    if (runtime === undefined) return false
    return runtime.tried.has(`${entry.provider}\u0000${entry.model}`)
  }

  /**
   * 登记一次尝试（无论后续成功与否）。
   * @param sessionId - 会话 id。
   * @param entry - 候选条目。
   */
  markTried(sessionId: string, entry: ChainEntry): void {
    this.of(sessionId).tried.add(`${entry.provider}\u0000${entry.model}`)
  }

  /**
   * 登记一次**成功**切换：置降级态 + 顺位 + 时间戳。
   * @param sessionId - 会话 id。
   * @param entry - 切到的条目（已确认可用）。
   * @param ordinal - 顺位（链上下标 + 1）。
   * @param code - 触发切换的失败码。
   */
  markSwitched(sessionId: string, entry: ChainEntry, ordinal: number, code: string): void {
    const runtime = this.of(sessionId)
    runtime.activeIdx = ordinal
    runtime.activeEntry = { ...entry }
    runtime.lastCode = code
    runtime.switchedAt = Date.now()
    this.switches += 1
  }

  /**
   * 清除降级态（用户手动换了模型 / 手动归位 / 链被改）。
   * @param sessionId - 会话 id；留空 = 清除全部会话。
   */
  clear(sessionId?: string): void {
    if (sessionId === undefined) {
      this.sessions.clear()
      this.persist()
      return
    }
    this.sessions.delete(sessionId)
    this.persist()
  }

  /** 本进程累计成功切换次数。 */
  get switchCount(): number {
    return this.switches
  }

  /**
   * 只列出**真正处于降级态**的会话（`activeIdx >= 1`）。
   *
   * ★为什么不列全部会话：前端只在「已真实切换」时才展示（设计约束：
   *   把「尝试过」误报成「多模型顺序已生效」是错的）。没切过的会话列出来就是噪音。
   * @returns 降级态会话快照（按切换时间新→旧）。
   */
  degradedSessions(): SessionRuntimeSnapshot[] {
    const out: SessionRuntimeSnapshot[] = []
    for (const [sessionId, runtime] of this.sessions) {
      if ((runtime.activeIdx < 1 || runtime.activeEntry === null) && !runtime.pending) continue
      out.push({
        sessionId,
        activeIdx: runtime.activeIdx,
        activeEntry: runtime.activeEntry ? { ...runtime.activeEntry } : null,
        pendingEntry: runtime.pending?.entry ?? null,
        pendingIdx: runtime.pending?.ordinal ?? 0,
        origin: runtime.origin,
        reasoningNote: runtime.pending?.reasoningNote ?? runtime.reasoningNote,
        tried: runtime.tried.size,
        lastCode: runtime.lastCode,
        switchedAt: runtime.switchedAt,
      })
    }
    return out.sort((left, right) => right.switchedAt - left.switchedAt)
  }

  /** 排查用：某会话的完整运行时快照（含未降级会话）。 */
  snapshotOf(sessionId: string): SessionRuntimeSnapshot {
    const runtime = this.sessions.get(sessionId)
    if (runtime === undefined) {
      return { sessionId, activeIdx: 0, activeEntry: null, tried: 0, lastCode: '', switchedAt: 0 }
    }
    return {
      sessionId,
      activeIdx: runtime.activeIdx,
      activeEntry: runtime.activeEntry === null ? null : { ...runtime.activeEntry },
      tried: runtime.tried.size,
      lastCode: runtime.lastCode,
      switchedAt: runtime.switchedAt,
    }
  }
}
