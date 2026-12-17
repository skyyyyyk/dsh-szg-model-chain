/**
 * 多账号订阅 · model-chain 侧的「订阅账号池」（P2）。
 *
 * 三个概念，全部落在**文件契约**上（不引跨插件服务依赖）：
 *   · **族**：`$DSH_HOME/szg-accounts/families.json`（由 `@szg/dsh-szg-accounts` 拥有，本插件只读）；
 *   · **冷却**：`$DSH_HOME/szg-model-chain/health.json`（**本插件拥有**，accounts 插件只读展示）；
 *   · **溢出**：链条目里的某条路由若属于某个族，展开时**紧跟其后补上同族其它账号**（同模型、
 *     同思考档位，按 priority 排序，跳过停用与冷却中的账号）。
 *
 * ★为什么把「族引用」做成**自动展开**而不是新语法：这样**现存的链一行都不用改**就获得
 *   「同模型换账号」的能力（例如同族两个账号可以共享同一条链）。
 *
 * ★为什么冷却要落盘：额度窗口是**跨会话**的事实（实测额度窗口会跨会话持续），进程重启、会话切换
 *   都不该忘；同时它是 UI（设置页）展示「这个账号为什么被跳过」的唯一来源。
 *
 * @module dsh-szg-model-chain/subscriptions
 */

import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 一条账号声明（只取展开/回同族需要的字段）。 */
export interface PoolAccount {
  route: string
  credentialRef: string
  role: 'primary' | 'overflow'
  priority: number
  enabled: boolean
  /**
   * 该账号实际覆盖的模型（`set-coverage` 收敛后的子集）。
   *
   * ★缺省 = 未声明 = 按「与模板相同」处理（老数据/单账号族没有这个字段）。
   *   声明了就必须命中，否则「回同族账号」会把请求交给一个不含该模型的低档账号，
   *   白白换来一次 403（tier_request_kind_not_entitled）——那正是收敛
   *   覆盖子集时要避免的事。
   */
  models?: string[]
}

/** 一个订阅族。 */
export interface PoolFamily {
  id: string
  displayName: string
  baseRoute: string
  accounts: PoolAccount[]
}

/** 一条冷却记录。 */
export interface CoolingRecord {
  route: string
  state: 'ok' | 'cooldown'
  /** 冷却解除时间（epoch 毫秒）；null = 没有时限（例如鉴权失败需人工处理）。 */
  until: number | null
  cause: string | null
  reason: string | null
  failures: number
  updatedAt: string
}

/** 展开需要的链条目形状（与 protocol.ts 的 ChainEntry 结构兼容）。 */
export interface ExpandableEntry {
  provider: string
  model: string
  reasoningEffort?: string | null
}

/** 默认冷却时长（毫秒）。 */
export const COOLDOWN_MS = {
  /** 订阅窗口受限：等窗口；解析不到重置时间时给 30 分钟（一次探测也不贵）。 */
  'usage-window': 30 * 60_000,
  /** 账号级拒绝（区域策略/工作区/套餐不含）：30 分钟，足够让人看到告警。 */
  'account-route': 30 * 60_000,
  /** 鉴权失败：不会自愈，冷却 24 小时并提示换 key。 */
  auth: 24 * 60 * 60_000,
} as const

/** 记一个文件的 mtime+size 指纹（热加载判据）。 */
function stampOf(path: string): string {
  try {
    const stat = statSync(path)
    return `${String(stat.mtimeMs)}:${String(stat.size)}`
  } catch {
    return 'missing'
  }
}

/** 从字符串里解析「重置时间」（ISO / 相对分钟）。 */
export function parseResetAt(message: string, now: number): number | null {
  const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/.exec(message)
  if (iso !== null) {
    const parsed = Date.parse(iso[1] ?? '')
    if (Number.isFinite(parsed) && parsed > now) return parsed
  }
  const inMinutes = /(?:reset|resets|重置)[^\d]{0,20}(\d+)\s*(minute|分钟|min)/i.exec(message)
  if (inMinutes !== null) return now + Number(inMinutes[1] ?? '0') * 60_000
  return null
}

/** 订阅账号池：族索引 + 冷却表。 */
export class Subscriptions {
  private readonly familiesPath: string

  private readonly healthPath: string

  private cachedFamilies: Record<string, PoolFamily> | null = null

  private familiesStamp = ''

  private cachedHealth: Record<string, CoolingRecord> | null = null

  private healthStamp = ''

  /**
   * @param dshHome - dsh home。
   */
  constructor(dshHome: string) {
    this.familiesPath = join(dshHome, 'szg-accounts', 'families.json')
    this.healthPath = join(dshHome, 'szg-model-chain', 'health.json')
  }

  /** 族表（按文件指纹热加载；缺失/损坏都退化为空）。 */
  families(): Record<string, PoolFamily> {
    const stamp = stampOf(this.familiesPath)
    if (this.cachedFamilies !== null && stamp === this.familiesStamp) return this.cachedFamilies
    const out: Record<string, PoolFamily> = {}
    try {
      if (existsSync(this.familiesPath)) {
        const parsed = JSON.parse(readFileSync(this.familiesPath, 'utf8')) as { families?: Record<string, unknown> }
        for (const [id, raw] of Object.entries(parsed.families ?? {})) {
          if (typeof raw !== 'object' || raw === null) continue
          const record = raw as Record<string, unknown>
          const accounts: PoolAccount[] = []
          for (const item of Array.isArray(record['accounts']) ? record['accounts'] : []) {
            if (typeof item !== 'object' || item === null) continue
            const row = item as Record<string, unknown>
            const route = typeof row['route'] === 'string' ? row['route'] : ''
            if (route.length === 0) continue
            const declaredModels = Array.isArray(row['models'])
              ? row['models'].filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map(id => id.trim())
              : undefined
            accounts.push({
              route,
              credentialRef: typeof row['credentialRef'] === 'string' ? row['credentialRef'] : '',
              role: row['role'] === 'overflow' ? 'overflow' : 'primary',
              priority: typeof row['priority'] === 'number' && Number.isFinite(row['priority']) ? row['priority'] : 0,
              enabled: row['enabled'] !== false,
              // ★空数组按「未声明」处理：历史数据/手写配置里 `models: []` 更可能是
              //   「没写」而不是「一个都不覆盖」，不能在读侧把一份能用账号判成不可用。
              ...declaredModels === undefined || declaredModels.length === 0 ? {} : { models: declaredModels },
            })
          }
          if (accounts.length === 0) continue
          out[id] = {
            id,
            displayName: typeof record['displayName'] === 'string' ? record['displayName'] : id,
            baseRoute: typeof record['baseRoute'] === 'string' ? record['baseRoute'] : id,
            accounts,
          }
        }
      }
    } catch {
      // 损坏 = 没有族（退回单路由行为，绝不因为配置文件坏了而让链失效）
    }
    this.cachedFamilies = out
    this.familiesStamp = stamp
    return out
  }

  /** 冷却表（按文件指纹热加载）。 */
  health(): Record<string, CoolingRecord> {
    const stamp = stampOf(this.healthPath)
    if (this.cachedHealth !== null && stamp === this.healthStamp) return this.cachedHealth
    const out: Record<string, CoolingRecord> = {}
    try {
      if (existsSync(this.healthPath)) {
        const parsed = JSON.parse(readFileSync(this.healthPath, 'utf8')) as { routes?: Record<string, unknown> }
        for (const [route, raw] of Object.entries(parsed.routes ?? {})) {
          if (typeof raw !== 'object' || raw === null) continue
          const row = raw as Record<string, unknown>
          out[route] = {
            route,
            state: row['state'] === 'cooldown' ? 'cooldown' : 'ok',
            until: typeof row['until'] === 'number' && Number.isFinite(row['until']) ? row['until'] : null,
            cause: typeof row['cause'] === 'string' ? row['cause'] : null,
            reason: typeof row['reason'] === 'string' ? row['reason'] : null,
            failures: typeof row['failures'] === 'number' && Number.isFinite(row['failures']) ? row['failures'] : 0,
            updatedAt: typeof row['updatedAt'] === 'string' ? row['updatedAt'] : new Date(0).toISOString(),
          }
        }
      }
    } catch {
      // 同上：损坏按「全部健康」处理
    }
    this.cachedHealth = out
    this.healthStamp = stamp
    return out
  }

  /** 该路由现在是否处于冷却（到期即视为解除，但记录保留到下次写入）。 */
  cooling(route: string, now = Date.now()): CoolingRecord | null {
    const record = this.health()[route]
    if (record === undefined || record.state !== 'cooldown') return null
    if (record.until !== null && record.until <= now) return null
    return record
  }

  /** 找到路由所属的族。 */
  familyOf(route: string): PoolFamily | null {
    for (const family of Object.values(this.families())) {
      if (family.accounts.some(account => account.route === route)) return family
    }
    return null
  }

  /**
   * 该账号是否覆盖某个模型。
   *
   * 未声明 `models` = 与模板等价（历史数据），视为覆盖全部；声明了则必须精确命中。
   * @param account - 账号声明。
   * @param model - 模型 id（空串 = 不按模型过滤）。
   * @returns 是否可用。
   */
  private covers(account: PoolAccount, model: string): boolean {
    const wanted = model.trim()
    if (wanted.length === 0) return true
    if (account.models === undefined) return true
    return account.models.includes(wanted)
  }

  /**
   * 找**同族的另一个可用账号**（起始账号在冷却时替代它用的那条路由）。
   *
   * 判据：同族、启用、自己不在冷却、且覆盖 origin 使用的模型；按 priority 从高到低取第一个。
   * ★这个方法的存在是「回主模型」契约的一部分：主账号冷却时**不能**把会话留在无关的
   *   备用模型上（实测踩过的真实缺陷），而要回同一模型的另一份账号。
   * @param route - 起始路由（origin）。
   * @param model - 起始模型（留空 = 不按模型过滤）。
   * @param now - 当前时间（测试可注入）。
   * @returns 可用兄弟账号；没有返回 null。
   */
  siblingOf(route: string, model = '', now = Date.now()): PoolAccount | null {
    const family = this.familyOf(route)
    if (family === null) return null
    const candidates = family.accounts
      .filter(account => account.route !== route
        && account.enabled
        && this.cooling(account.route, now) === null
        && this.covers(account, model))
      .sort((left, right) => right.priority - left.priority)
    return candidates[0] ?? null
  }

  /**
   * 展开链条目：每条路由后面补上「同族其它账号」（同模型同档位，按 priority 从高到低，
   * 跳过停用与冷却中的账号；当前路由自己仍由原条目承担）。
   *
   * @param entries - 原始链条目。
   * @param now - 当前时间（测试可注入）。
   * @returns 展开后的候选序列（无族时逐字返回原序列）。
   */
  expand(entries: readonly ExpandableEntry[], now = Date.now()): ExpandableEntry[] {
    const families = this.families()
    if (Object.keys(families).length === 0) return [...entries]
    const out: ExpandableEntry[] = []
    for (const entry of entries) {
      out.push(entry)
      const family = this.familyOf(entry.provider)
      if (family === null) continue
      const siblings = family.accounts
        .filter(account => account.route !== entry.provider
          && account.enabled
          && this.cooling(account.route, now) === null
          && this.covers(account, entry.model))
        .sort((left, right) => right.priority - left.priority)
      for (const sibling of siblings) {
        out.push({
          provider: sibling.route,
          model: entry.model,
          ...entry.reasoningEffort === undefined ? {} : { reasoningEffort: entry.reasoningEffort },
        })
      }
    }
    return out
  }

  /**
   * 记一条冷却（并落盘）。
   * @param route - 路由。
   * @param cause - 分类原因（usage-window / account-route / auth）。
   * @param reason - 人类可读原因（已脱敏）。
   * @param message - 上游原文（用于解析重置时间）。
   * @param now - 当前时间。
   * @param retryAfterMs - 上游给出的重试间隔（优先于默认值）。
   * @returns 写入的记录。
   */
  record(route: string, cause: string, reason: string, message: string, now = Date.now(), retryAfterMs?: number): CoolingRecord {
    const table = this.health()
    const previous = table[route]
    const count = (previous?.failures ?? 0) + 1
    const duration = cause === 'auth'
      ? COOLDOWN_MS.auth
      : retryAfterMs !== undefined && retryAfterMs > 0
        ? retryAfterMs
        : cause === 'usage-window'
          ? (parseResetAt(message, now) ?? now + COOLDOWN_MS['usage-window']) - now
          : COOLDOWN_MS['account-route']
    const record: CoolingRecord = {
      route,
      state: 'cooldown',
      until: cause === 'auth' ? now + duration : now + Math.max(30_000, duration),
      cause,
      reason,
      failures: count,
      updatedAt: new Date(now).toISOString(),
    }
    const next = { ...table, [route]: record }
    this.writeHealth(next)
    return record
  }

  /** 手动清除一个路由的冷却（"归位"用）。 */
  clear(route: string): void {
    const table = this.health()
    const previous = table[route]
    if (previous === undefined) return
    const next = { ...table, [route]: { ...previous, state: 'ok' as const, until: null } }
    this.writeHealth(next)
  }

  /** 原子写 health.json（临时文件 + 改名）。 */
  private writeHealth(routes: Record<string, CoolingRecord>): void {
    const payload = { version: 1, routes, updatedAt: new Date().toISOString() }
    const text = `${JSON.stringify(payload, null, 2)}\n`
    const temp = `${this.healthPath}.tmp-${String(process.pid)}`
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, this.healthPath)
    this.cachedHealth = routes
    this.healthStamp = stampOf(this.healthPath)
  }
}

/** 由 dsh home 造一个账号池（宿主里 home 从 profileContext 反推，见 index.ts）。 */
export function createSubscriptions(dshHome: string): Subscriptions {
  return new Subscriptions(dshHome)
}
