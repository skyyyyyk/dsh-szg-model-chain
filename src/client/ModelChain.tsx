/**
 * 多模型使用顺序 · 设置页（浏览器半边）。
 *
 * 迁移自 szg `gui/static/settings.js` 的「多模型使用顺序」编辑器（开关 + 有序链 +
 * 供应商下拉 + 模型清单），并做两处 dsh 侧的改造：
 *  - **模型清单来自真实目录**（`llm.listModels`），不再是手打输入框 —— 手打模型名一旦
 *    拼错就是 `UNKNOWN_MODEL`，白烧一个备用顺位；
 *  - **运行态可视化**：显示哪些会话正跑在备用模型上 + 最近切换记录（szg 侧状态栏的
 *    那条「多模型使用顺序功能已开启 · 当前使用模型为顺位 N」迁到这里）。
 *    切换是插件自动做的，用户看不到就等于「系统偷偷降级了」。
 *
 * ★hooks 绑定约定：`inject` 工厂返回的 `hooks: { chainState }` 由渲染器绑成
 *   `useChainState(selector)` 直接进 props（`<Key>State` → `use<Key>State`），
 *   与 token-report 的 `hooks: { reportState } → useReportState` 同一约定。
 *
 * @module dsh-szg-model-chain/client
 */

import type { HostObservable, InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// 类型副作用：拉入 settings.section 的 SlotMap 合并（该槽由 ui-settings 声明）。
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { useEffect, useRef, useState } from 'react'
import type { ChainEntry } from '../protocol.ts'
import type { ChainLinkState } from './link.ts'
import './chain.css'

/** 设置页注入给组件的业务面（`apply` 的 inject 工厂产出）。 */
export interface ModelChainInjected {
  /** 链路状态（裸 observable → 渲染器绑成 `useChainState`）。 */
  hooks: { chainState: HostObservable<ChainLinkState> }
  /** 保存开关 + 链（整链替换）。 */
  chainSave: (enabled: boolean, entries: ChainEntry[]) => Promise<boolean>
  chainLoadCapabilities: (provider: string, model: string, force?: boolean) => Promise<void>
  /** 运行态归位。 */
  chainReset: (sessionId?: string) => void
  /** 拉某供应商的模型清单。 */
  chainLoadModels: (provider: string, force?: boolean) => void
}

/** 编辑器里的一行（uid 用于 React key：链里允许出现重复候选，用索引做 key 会在删除时错位）。 */
interface Row {
  uid: string
  provider: string
  model: string
  reasoningEffort?: string | null
}

/** 自增 uid（模块级：只在浏览器会话内用于 React key）。 */
let uidSeq = 0

/** 造一行。 */
function makeRow(provider = '', model = ''): Row {
  uidSeq += 1
  return { uid: `r${String(uidSeq)}`, provider, model }
}

/** 快照里的链 → 编辑行。 */
function rowsOf(entries: readonly ChainEntry[]): Row[] {
  return entries.map((entry) => ({ ...makeRow(entry.provider, entry.model), reasoningEffort: entry.reasoningEffort }))
}

/** 编辑行 → 链条目（丢掉空行，避免把半成品写进去）。 */
function entriesOf(rows: readonly Row[]): ChainEntry[] {
  return rows
    .map((row) => ({ provider: row.provider.trim(), model: row.model.trim(), ...(row.reasoningEffort !== undefined ? { reasoningEffort: row.reasoningEffort } : {}) }))
    .filter((entry) => entry.provider.length > 0 && entry.model.length > 0)
}

/** ISO 时间戳 → 本地可读（「今天 12:34」）。 */
function formatTime(iso: string): string {
  if (iso.length === 0) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return sameDay ? `今天 ${time}` : `${String(date.getMonth() + 1)}-${String(date.getDate())} ${time}`
}

/** 一行链条目编辑控件。 */
function ChainRow({
  row, index, total, providers, models, loading, capability, onRetryCapability, onChange, onRemove, onMove, onLoad,
}: {
  row: Row
  index: number
  total: number
  providers: readonly string[]
  models: readonly { id: string; name: string }[]
  loading: boolean
  capability?: ChainLinkState['capabilities'][string]
  onRetryCapability: () => void
  onChange: (patch: Partial<Row>) => void
  onRemove: () => void
  onMove: (delta: number) => void
  onLoad: () => void
}): React.ReactElement {
  return (
    <div className="szgmc-row">
      <span className="szgmc-ordinal">{index + 1}</span>
      <select
        className="szgmc-select"
        aria-label={`第 ${index + 1} 条供应商`}
        value={row.provider}
        onChange={(event) => {
          // 换供应商 ⇒ 原模型大概率不在新目录里（会变 UNKNOWN_MODEL）：
          // 直接清空并立刻拉新目录，避免用户带着一个坏模型名去保存。
          onChange({ provider: event.target.value, model: '', reasoningEffort: undefined })
        }}
      >
        <option value="">选择供应商…</option>
        {providers.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
      </select>
      <select
        className="szgmc-select szgmc-select-model"
        aria-label={`第 ${index + 1} 条模型`}
        value={row.model}
        disabled={row.provider.length === 0}
        onChange={(event) => { onChange({ model: event.target.value, reasoningEffort: undefined }) }}
      >
        {/* 占位文案三态：未选供应商 / 拉取中 / 可选项就绪。
            拉取失败时不会停在「正在拉取…」——链接层会把失败写成页面顶部那条
            `notice`（「拉取 X 模型清单失败：…」），且每个 fetch 都带 15s 超时，
            所以「永久转圈」这条路径已被超时 + 可见错误双重堵住。 */}
        <option value="">{row.provider.length === 0 ? '请先选供应商' : (loading ? '正在拉取…' : '选择模型…')}</option>
        {models.map((model) => (
          <option key={model.id} value={model.id}>{model.name === model.id ? model.id : `${model.name}（${model.id}）`}</option>
        ))}
      </select>
      <div className="szgmc-effort">
        <label htmlFor={`szgmc-effort-${row.uid}`}>思考强度</label>
        <select id={`szgmc-effort-${row.uid}`} className="szgmc-select" aria-label={`第 ${index + 1} 条思考强度`}
          disabled={!row.model}
          value={row.reasoningEffort === undefined ? 'inherit' : row.reasoningEffort === null ? 'default' : `effort:${row.reasoningEffort}`}
          onChange={event => onChange({ reasoningEffort: event.target.value === 'inherit' ? undefined : event.target.value === 'default' ? null : event.target.value.slice(7) })}>
          <option value="inherit">继承主模型（兼容映射）</option>
          <option value="default">目标模型默认{capability?.defaultEffort ? `（${capability.defaultEffort}）` : ''}</option>
          {typeof row.reasoningEffort === 'string' && !capability?.efforts.some(e => e.id === row.reasoningEffort) ? <option value={`effort:${row.reasoningEffort}`}>{row.reasoningEffort}（未验证/不支持）</option> : null}
          {capability?.efforts.map(e => <option key={e.id} value={`effort:${e.id}`}>{e.name || e.id}</option>)}
        </select>
        {capability?.loading ? <span role="status">思考能力加载中…</span> : null}
        {capability?.error ? <span role="alert">{capability.error}</span> : null}
        {row.model ? <button type="button" className="szgmc-btn" disabled={capability?.loading} onClick={onRetryCapability}>重试/刷新思考能力</button> : null}
      </div>
      <button type="button" className="szgmc-btn" disabled={!row.provider || loading} onClick={onLoad} aria-label={`第 ${index + 1} 条刷新模型`}>刷新模型</button>
      <button type="button" className="szgmc-icon-btn" title="上移" disabled={index === 0} onClick={() => { onMove(-1) }}>↑</button>
      <button type="button" className="szgmc-icon-btn" title="下移" disabled={index === total - 1} onClick={() => { onMove(1) }}>↓</button>
      <button type="button" className="szgmc-icon-btn szgmc-icon-danger" title="删除这一条" onClick={onRemove}>✕</button>
    </div>
  )
}

/**
 * 设置页组件。
 * @param props - 设置页标准 props（owner 只给 `close`）+ 本插件注入的数据面。
 * @returns 页面元素。
 */
export function ModelChain({
  useChainState, chainSave, chainReset, chainLoadModels, chainLoadCapabilities,
}: PropsRuntime<'settings.section'> & InjectFace<ModelChainInjected>): React.ReactElement {
  const state = useChainState((value) => value)
  const snapshot = state.data

  const [rows, setRows] = useState<Row[]>(() => rowsOf(snapshot?.entries ?? []))
  const [dirty, setDirty] = useState(false)
  const revision = useRef(0)
  const markDirty = (): void => { revision.current++; setDirty(true) }
  const [localEnabled, setLocalEnabled] = useState<boolean | null>(snapshot?.enabled ?? null)
  // 首次拿到快照时回填编辑区（只做一次；之后服务端推送不覆盖用户正在编辑的内容）。
  const [hydrated, setHydrated] = useState(false)

  if (!hydrated && snapshot !== null && snapshot !== undefined) {
    setHydrated(true)
    setRows(rowsOf(snapshot.entries))
    setLocalEnabled(snapshot.enabled)
  }

  // 已选供应商的行确保目录已加载（否则模型下拉只有「选择模型…」）。
  //
  // ★必须放 `useEffect` 而不是渲染函数体：**渲染期不得有副作用**。
  //   实测踩过——写在函数体里时，React 在「快照还没到 / 组件刚挂载」等路径下
  //   不会可靠地执行到它，症状是模型下拉**永久停在「正在拉取…」**，
  //   而接口本身完全正常（后端查 deepseek-official 有 2 个模型）。
  //   deps 用三个**字符串指纹**（而不是 state 对象本身，它每次都是新引用）：
  //   只有「行里的供应商集合 / 加载中集合 / 已加载集合」真的变了才重跑。
  const providerKey = rows.map((row) => row.provider).filter((value) => value.length > 0).join(',')
  const loadingKey = Object.entries(state.modelsLoading).filter(([, value]) => value === true).map(([key]) => key).join(',')
  const loadedKey = Object.keys(state.models).sort().join(',')
  useEffect(() => {
    for (const row of rows) {
      if (row.provider.length > 0 && state.models[row.provider] === undefined && !state.modelsErrors?.[row.provider] && state.modelsLoading[row.provider] !== true) {
        chainLoadModels(row.provider)
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 三个指纹已覆盖全部触发条件
  }, [providerKey, loadingKey, loadedKey])

  const modelKey = JSON.stringify(rows.map(row => [row.provider, row.model]))
  useEffect(() => {
    for (const row of rows) if (row.provider && row.model) void chainLoadCapabilities(row.provider, row.model)
  }, [modelKey, chainLoadCapabilities])

  const enabled = localEnabled ?? snapshot?.enabled ?? false
  const providers = snapshot?.providers ?? []
  const sessions = snapshot?.sessions ?? []
  const recent = snapshot?.recentSwitches ?? []

  const mutate = (uid: string, patch: Partial<Row>): void => {
    setRows((current) => current.map((row) => (row.uid === uid ? { ...row, ...patch } : row)))
    markDirty()
  }
  const remove = (uid: string): void => {
    setRows((current) => current.filter((row) => row.uid !== uid))
    markDirty()
  }
  const move = (uid: string, delta: number): void => {
    setRows((current) => {
      const index = current.findIndex((row) => row.uid === uid)
      const target = index + delta
      if (index < 0 || target < 0 || target >= current.length) return current
      const next = [...current]
      const [item] = next.splice(index, 1)
      next.splice(target, 0, item)
      return next
    })
    markDirty()
  }

  return (
    <div className="szgmc-root">
      <div className="szgmc-head">
        <div className="szgmc-head-title">
          <h2>多模型使用顺序</h2>
          <p>
            主模型「额度不足 / 鉴权失效 / 被上游拒绝」时，按下面顺序自动切到下一个备用模型、本轮继续执行；
            限流与超时这类临时故障仍由系统自己重试，不会因此降级到备用模型。
          </p>
        </div>
        <span
          className={`szgmc-badge${state.streaming ? ' szgmc-badge-live' : ''}`}
          title={state.streaming ? '实时推送已连接' : '推送断线，正在轮询兜底'}
        >
          {state.streaming ? '● 实时' : '○ 轮询'}
        </span>
      </div>

      {state.notice !== null && state.notice.length > 0 ? <div className="szgmc-notice">{state.notice}</div> : null}
      {state.error !== null && state.error.length > 0 ? <div className="szgmc-error">读取失败：{state.error}</div> : null}

      <div className="szgmc-card">
        <label className="szgmc-switch">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => { setLocalEnabled(event.target.checked); markDirty() }}
          />
          <span>开启「额度不足时自动切换模型」</span>
        </label>
        <div className="szgmc-hint">
          {enabled
            ? '已开启：主模型「此路不通」时按下面顺序切换。切换只影响运行中的会话、不修改你的模型配置；每轮开始都会先回到主模型（额度恢复即自然回归）。'
            : '已关闭：主模型不可用时如实报错，不会切换。'}
        </div>
      </div>

      <div className="szgmc-card">
        <div className="szgmc-card-head">
          <span className="szgmc-card-title">备用链（按顺序使用）</span>
          <div className="szgmc-card-actions">
            <button type="button" className="szgmc-btn" onClick={() => { setRows((current) => [...current, makeRow()]); markDirty() }}>
              + 添加一条
            </button>
            <button
              type="button"
              className="szgmc-btn szgmc-btn-primary"
              disabled={state.saving || !dirty}
              onClick={async () => { const savedRevision = revision.current; try { if (await chainSave(enabled, entriesOf(rows)) && revision.current === savedRevision) setDirty(false) } catch { /* link displays errors; retain edits for retry */ } }}
            >
              {state.saving ? '保存中…' : '保存'}
            </button>
            {dirty
              ? (
                <button
                  type="button"
                  className="szgmc-btn"
                  onClick={() => {
                    setRows(rowsOf(snapshot?.entries ?? []))
                    setLocalEnabled(snapshot?.enabled ?? false)
                    setDirty(false)
                  }}
                >
                  撤销改动
                </button>
              )
              : null}
          </div>
        </div>
        {rows.length === 0
          ? <div className="szgmc-empty">链为空。没有备用模型时，即使开启也不会切换。点「添加一条」开始配置。</div>
          : (
            <div className="szgmc-rows">
              {rows.map((row, index) => (
                <ChainRow
                  key={row.uid}
                  row={row}
                  index={index}
                  total={rows.length}
                  providers={providers}
                  models={state.models[row.provider] ?? []}
                  loading={state.modelsLoading[row.provider] === true}
                  capability={state.capabilities[JSON.stringify([row.provider, row.model])]}
                  onRetryCapability={() => { void chainLoadCapabilities(row.provider, row.model, true) }}
                  onChange={(patch) => { mutate(row.uid, patch) }}
                  onRemove={() => { remove(row.uid) }}
                  onMove={(delta) => { move(row.uid, delta) }}
                  onLoad={() => { chainLoadModels(row.provider, true) }}
                />
              ))}
            </div>
          )}
        <div className="szgmc-hint">
          当前生效：{(snapshot?.description ?? '').length > 0 ? snapshot?.description : '（空链）'}
          {(snapshot?.updatedAt ?? '').length > 0 ? `　·　最近保存：${formatTime(snapshot?.updatedAt ?? '')}` : ''}
        </div>
      </div>

      <div className="szgmc-card">
        <div className="szgmc-card-head">
          <span className="szgmc-card-title">运行态</span>
          {sessions.length > 0
            ? <button type="button" className="szgmc-btn" onClick={() => { chainReset() }}>全部归位到主模型</button>
            : null}
        </div>
        <div className="szgmc-hint">累计切换 {snapshot?.switchCount ?? 0} 次。</div>
        {sessions.length === 0
          ? <div className="szgmc-empty">当前没有会话跑在备用模型上。</div>
          : (
            <table className="szgmc-table">
              <thead>
                <tr><th>会话</th><th>顺位</th><th>当前模型</th><th>原因</th><th>切换时间</th><th /></tr>
              </thead>
              <tbody>
                {sessions.map((row) => (
                  <tr key={row.sessionId}>
                    <td className="szgmc-mono">{row.sessionId.slice(0, 12)}</td>
                    <td>{row.pendingIdx ? `正在尝试第 ${row.pendingIdx} 条` : `已确认第 ${row.activeIdx} 条`}</td>
                    <td className="szgmc-mono" title={row.reasoningNote}>{row.pendingEntry
                      ? `${row.pendingEntry.provider} / ${row.pendingEntry.model}（待确认）`
                      : row.activeEntry === null ? '—' : `${row.activeEntry.provider} / ${row.activeEntry.model}`}</td>
                    <td>{row.lastCode.length > 0 ? row.lastCode : '—'}</td>
                    <td>{row.switchedAt > 0 ? formatTime(new Date(row.switchedAt).toISOString()) : '待请求成功'}</td>
                    <td>
                      <button type="button" className="szgmc-btn" onClick={() => { chainReset(row.sessionId) }}>归位</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        {recent.length > 0
          ? (
            <details className="szgmc-details">
              <summary>最近切换记录（{recent.length}）</summary>
              <table className="szgmc-table">
                <thead><tr><th>时间</th><th>原模型</th><th>切换为</th><th>顺位</th><th>原因</th></tr></thead>
                <tbody>
                  {recent.map((row, index) => (
                    <tr key={`${row.time}-${String(index)}`}>
                      <td>{formatTime(row.time)}</td>
                      <td className="szgmc-mono">{row.from}</td>
                      <td className="szgmc-mono">{row.to}</td>
                      <td>第 {row.ordinal} 条</td>
                      <td title={[row.reason, row.message, row.reasoningNote].filter(Boolean).join('\n')}>{row.classification ?? row.code}{row.reason ? ` · ${row.reason}` : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )
          : null}
      </div>
    </div>
  )
}
