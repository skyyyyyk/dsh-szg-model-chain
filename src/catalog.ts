/**
 * 多模型使用顺序 · 供应商/模型目录与切换预检（宿主半边）。
 *
 * 两件事：
 *  1. **目录**：给设置页提供真实的供应商路由与模型清单（下拉选择，不让用户手打模型名
 *     —— 手打的模型名一旦拼错就是 `UNKNOWN_MODEL`，白烧一次备用顺位）。
 *  2. **预检**：切过去之前先判定「这一条到底能不能发」，把必然失败的候选**提前跳过**，
 *     而不是发出去撞一个 4xx 再往下走。
 *
 * 预检判两条：
 *   · **路由/模型存在**：`ctx.llm.prepareCall({provider, model})` 走 adapter 的
 *     `resolveModel`（pi-ai 的 `modelOf` 会在路由不存在时抛 `NO_ADAPTER`、
 *     模型不在目录时抛 `UNKNOWN_MODEL`）——**不发网络请求**。
 *   · **凭据存在**（best-effort）：从官方 `settings` 服务读出 `llm-pi-ai` 的
 *     `providers.<route>.apiKeyEnv`，再用官方 `credentials` 服务判它是否已配置。
 *     读不到就**跳过这一条判据**（绝不因为「我读不懂配置」而拒绝切换）。
 *
 * ★为什么值得做凭据预检：dsh 的 pi-ai 适配器按 `apiKeyEnv` **每次请求**解析凭据，
 *   缺凭据的操作失败码是 `MISSING_CREDENTIAL`（属「此路不通」）。若不预检，
 *   一条没配 Key 的链路条目会白烧一个顺位、并在通知里留下一条「切换了但立刻失败」的
 *   噪音记录——szg 侧对同一问题的处置是「宁可不切，也不拿当前供应商的 Key 打别家端点」。
 *
 * @module dsh-szg-model-chain/catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ChainEntry } from './protocol.ts'
import { clean, routeLabel } from './chain.ts'

/** `llm` 服务的最小形状（结构型约束，避免跨包类型依赖漂移）。 */
interface LlmLike {
  listProviders(): { id: string; name: string }[]
  listModels(provider: string): Promise<{ id: string; name: string }[]>
  resolveModelInfo?(provider: string, model: string, signal?: AbortSignal): Promise<{ reasoning?: { efforts: readonly { id: string; name?: string; description?: string }[]; defaultEffort?: string } }>
  prepareCall(config: { provider: string; model: string }): Promise<unknown>
}

/** `settings` 服务的最小形状（只用到只读投影）。 */
interface SettingsLike {
  describe(options?: { redactSecrets?: boolean }): {
    ns: string
    value: unknown
  }[]
}

/** `credentials` 服务的最小形状（只用到引用解析与描述）。 */
interface CredentialsLike {
  resolve(ref: string): Promise<{ value: string; source: string } | undefined>
  describe(ref: string): Promise<{ configured: boolean; writable: boolean }>
}

/** 预检结论。 */
export interface PrecheckResult {
  /** true = 可以切（或无法判定但按乐观放行）。 */
  ok: boolean
  /** 不可切的原因（人类可读，进日志与审计）。 */
  reason: string
  /** 是否使用了「凭据」这一条判据（诊断用：读不到配置时为 false）。 */
  credentialsChecked: boolean
}

/** 收窄成普通对象。 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {}
}

/** 错误 → 可读文本（绝不抛）。 */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.length > 0 ? error.message : error.name
  return String(error)
}

/**
 * 目录 + 预检。
 *
 * 无状态（除了一处凭据映射缓存），可被路由与切换逻辑共用。
 */
export class ModelCatalog {
  private readonly ctx: Context

  /** `provider → apiKeyEnv` 映射缓存（来自 settings 投影；mtime/修订变化时失效）。 */
  private refCache: { key: string; map: Map<string, string> } | null = null

  /**
   * @param ctx - 插件上下文（用其 `llm` / `settings` / `credentials` 服务）。
   */
  constructor(ctx: Context) {
    this.ctx = ctx
  }

  /** `llm` 服务（缺席返回 undefined）。 */
  private llm(): LlmLike | undefined {
    return this.ctx.get('llm') as unknown as LlmLike | undefined
  }

  /**
   * 当前已注册的供应商路由（设置页下拉选项）。
   * @returns `[{id, name}]`；服务缺席或调用失败时为空数组。
   */
  providers(): { id: string; name: string }[] {
    const llm = this.llm()
    if (llm === undefined) return []
    try {
      return llm.listProviders().map((row) => ({ id: clean(row.id), name: clean(row.name) || clean(row.id) }))
        .filter((row) => row.id.length > 0)
        .sort((left, right) => left.id.localeCompare(right.id))
    } catch {
      return []
    }
  }

  /**
   * 某供应商可选的模型清单（设置页下拉选项）。
   * @param provider - 供应商路由。
   * @returns `[{id, name}]`；未知路由/服务缺席时为空数组。
   */
  async models(provider: string): Promise<{ id: string; name: string }[]> {
    const llm = this.llm()
    const route = clean(provider)
    if (llm === undefined || route.length === 0) return []
    try {
      const rows = await llm.listModels(route)
      return rows
        .map((row) => ({ id: clean(row.id), name: clean(row.name) || clean(row.id) }))
        .filter((row) => row.id.length > 0)
        .sort((left, right) => left.id.localeCompare(right.id))
    } catch {
      return []
    }
  }

  /**
   * 切换预检：这条链能不能真的发出去。
   *
   * 判定顺序 = 先判「路由/模型存在」（确定性强、零网络），再判「凭据已配置」
   * （best-effort，读不到就放行）。任一判据判定不可用即返回 `ok: false`。
   * @param entry - 待切换的链条目。
   * @returns 预检结论（`reason` 可直接进日志）。
   */
  async precheck(entry: ChainEntry): Promise<PrecheckResult> {
    const provider = clean(entry.provider)
    const model = clean(entry.model)
    if (provider.length === 0 || model.length === 0) {
      return { ok: false, reason: '条目缺 provider 或 model', credentialsChecked: false }
    }
    const llm = this.llm()
    if (llm === undefined) {
      // 判不了就不拦：切换本身仍会执行，失败由链的下一顺位兜住。
      return { ok: true, reason: 'llm 服务缺席，跳过路由预检', credentialsChecked: false }
    }
    try {
      await llm.prepareCall({ provider, model })
    } catch (error) {
      return { ok: false, reason: `路由预检失败：${errorText(error)}`, credentialsChecked: false }
    }
    if (typeof entry.reasoningEffort === 'string') {
      try {
        const capability = await this.capabilities(entry)
        if (!capability.efforts.some(row => row.id === entry.reasoningEffort)) throw new Error('不支持显式思考档位：' + entry.reasoningEffort)
      } catch (error) { return { ok: false, reason: errorText(error), credentialsChecked: false } }
    }
    const credential = await this.credentialOf(provider)
    if (credential === null) {
      // 读不到 llm-pi-ai 的 provider 配置（例如路由不是 pi-ai 声明的、或 settings 缺席）：
      // 不做凭据判据 → 放行（宁可试一次，也不因读不懂配置而拒绝一条可能完全可用的链路）。
      return { ok: true, reason: '', credentialsChecked: false }
    }
    const credentials = this.ctx.get('credentials') as unknown as CredentialsLike | undefined
    if (credentials === undefined) {
      return { ok: true, reason: '', credentialsChecked: false }
    }
    try {
      const resolved = await credentials.resolve(credential)
      if (resolved === undefined) {
        return {
          ok: false,
          reason: `供应商 ${provider} 未配置凭据（${credential}）`,
          credentialsChecked: true,
        }
      }
      return { ok: true, reason: '', credentialsChecked: true }
    } catch (error) {
      // 凭据服务异常按「判不了」处理（不拦）。
      return { ok: true, reason: `凭据预检异常（跳过）：${errorText(error)}`, credentialsChecked: false }
    }
  }

  /**
   * 查某路由声明的凭据引用名（`apiKeyEnv`）。
   *
   * 实现 = 扫官方 `settings.describe()` 的只读投影，找 `providers[provider].apiKeyEnv`
   * 是字符串的那一条（llm-pi-ai 的配置形状）。缓存按投影里出现的 `ns:value` 指纹失效。
   * @param provider - 供应商路由。
   * @returns 凭据引用名；查不到返回 null。
   */
  private async credentialOf(provider: string): Promise<string | null> {
    const settings = this.ctx.get('settings') as unknown as SettingsLike | undefined
    if (settings === undefined) return null
    let descriptors: SettingsLike['describe'] extends (...args: never[]) => infer R ? R : never
    try {
      descriptors = settings.describe()
    } catch {
      return null
    }
    const fingerprint = JSON.stringify(descriptors.map((row) => [row.ns, row.value]))
    if (this.refCache === null || this.refCache.key !== fingerprint) {
      const map = new Map<string, string>()
      for (const row of descriptors) {
        const providers = asRecord(asRecord(row.value)['providers'])
        for (const [route, profile] of Object.entries(providers)) {
          const ref = asRecord(profile)['apiKeyEnv']
          if (typeof ref === 'string' && ref.length > 0 && !map.has(route)) map.set(route, ref)
        }
      }
      this.refCache = { key: fingerprint, map }
    }
    return this.refCache.map.get(provider) ?? null
  }

  /**
   * 供日志/审计使用：条目的可读路由。
   * @param entry - 链条目。
   * @returns `provider/model`。
   */
  async capabilities(entry: ChainEntry, signal?: AbortSignal): Promise<{ efforts: { id: string; name?: string; description?: string }[]; defaultEffort?: string }> {
    const llm = this.llm()
    if (!llm?.resolveModelInfo) throw new Error('目标思考能力不可读取，请重试')
    const info = await llm.resolveModelInfo(entry.provider, entry.model, signal)
    return {
      efforts: (info.reasoning?.efforts ?? []).map(row => ({ ...row })),
      ...(info.reasoning?.defaultEffort !== undefined ? { defaultEffort: info.reasoning.defaultEffort } : {}),
    }
  }

  async reasoning(entry: ChainEntry, effort: string | undefined, signal?: AbortSignal): Promise<{ effort?: string; note: string }> {
    if (entry.reasoningEffort === null) return { note: '使用目标默认思考档位' }
    if (typeof entry.reasoningEffort === 'string') {
      const { efforts } = await this.capabilities(entry, signal)
      if (!efforts.some(row => row.id === entry.reasoningEffort)) throw new Error('不支持显式思考档位：' + entry.reasoningEffort)
      return { effort: entry.reasoningEffort, note: '显式思考档位：' + entry.reasoningEffort }
    }
    if (!effort) return { note: '' }
    const llm = this.llm()
    if (!llm?.resolveModelInfo) return { note: '目标推理能力未知，使用目标默认档（未猜测）' }
    const info = await llm.resolveModelInfo(entry.provider, entry.model, signal)
    const ids = info.reasoning?.efforts.map(row => row.id) ?? []
    if (ids.includes(effort)) return { effort, note: '推理档位保持：' + effort }
    const ranks = ['off','minimal','low','medium','high','xhigh','max']
    const rank = ranks.indexOf(effort)
    const known = ids.filter(id => ranks.includes(id))
    if (rank >= 0 && known.length) {
      known.sort((a,b) => Math.abs(ranks.indexOf(a)-rank)-Math.abs(ranks.indexOf(b)-rank) || ranks.indexOf(b)-ranks.indexOf(a))
      return { effort: known[0], note: '推理档位映射：' + effort + ' → ' + known[0] }
    }
    return { note: '目标不支持推理档 ' + effort + '，使用目标默认档（不猜自定义档）' }
  }
  label(entry: ChainEntry): string {
    return routeLabel(entry.provider, entry.model)
  }
}
