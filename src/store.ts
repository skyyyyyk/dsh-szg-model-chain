/**
 * 多模型使用顺序 · 状态落盘与审计（宿主半边）。
 *
 * 数据落 `$DSH_HOME/szg-model-chain/`：
 *   · `chain.json`    —— 配置真值：功能开关 + 有序链（原子写：临时文件 + rename）
 *   · `switches.jsonl`—— 切换审计（append-only，只增不改；>2000 行自动压缩保留最近 500）
 *
 * ★为什么配置不放 profile patch（官方 settings 的 volatile 字段）而自己落盘：
 *   链是**结构化列表**（provider+model 成对），而 settings 服务的 `volatileForm`
 *   投影要求「固定对象路径」——`z.array(z.object({...volatile()}))` 会因为数组元素
 *   处于「被 volatile 圈住」的位置被 `validateVolatileSchema` 直接判非法
 *   （源码 `schemastery/src/index.ts`：`volatile fields require a fixed object path
 *   without an enclosing volatile field`）。把整条链包成**一个** volatile 字段虽然
 *   合法，但官方自动表单会把列表渲染成一坨 JSON 文本框，而链的编辑需要「供应商下拉 +
 *   模型列表」这种活目录能力。因此：**配置落自己的状态文件 + 自建设置页**，
 *   与 szg 侧 `config.yaml` 的 `model_chain` 语义等价，且**改完无需重启**
 *   （每次读取按 mtime 判断是否重载）。
 *
 * ★原子写纪律：先写 `*.tmp` 再 `renameSync` —— rename 在同一卷上是原子的，
 *   读者要么看到旧内容要么看到新内容，绝不会读到写了一半的 JSON
 *   （「半截配置 ⇒ 链变短 ⇒ 静默少切换」是 szg 侧踩过的形态）。
 *
 * ★读取热重载：`chain.json` 的 mtime/size 变了才重读。请求路径上只做一次 statSync，
 *   代价远小于每次 JSON.parse；而「用户改完文件立刻生效」是这条链能不能放心开着的关键。
 *
 * @module dsh-szg-model-chain/store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  MAX_ENTRIES,
  describeChain,
  parseChain,
} from './chain.ts'
import type { ChainEntry, SwitchRecord } from './protocol.ts'
import { clean } from './chain.ts'

/** 落盘的状态形状（只有这里定义的字段会被序列化）。 */
interface ChainStateFile {
  /** 功能开关（与插件 Config.enabled 是两件事：那是「插件是否加载」，这是「功能是否启用」）。 */
  chainEnabled: boolean
  /** 有序链（主模型之后的降级序列）。 */
  entries: ChainEntry[]
  /** 最近保存时间（ISO 8601）。 */
  updatedAt: string
  /** 谁改的：`web`（设置页）/ `tool`（模型工具）。 */
  source: string
}

/** 链状态（内存视图；`entries` 已规范化）。 */
export interface ChainState {
  chainEnabled: boolean
  entries: ChainEntry[]
  updatedAt: string
  source: string
}

/** store 选项。 */
export interface ChainStoreOptions {
  /** 条目上限（配置可收紧，但不会超过 {@link MAX_ENTRIES}）。 */
  maxEntries: number
  /** 审计文件压缩阈值（行数）。 */
  auditCompactAt: number
  /** 压缩后保留的最近条数。 */
  auditKeep: number
}

/** 审计压缩阈值默认值。 */
export const DEFAULT_STORE_OPTIONS: Omit<ChainStoreOptions, 'maxEntries'> = {
  auditCompactAt: 2000,
  auditKeep: 500,
}

/** 出厂默认状态（保守：功能默认关闭，链为空——与 szg 侧一致）。 */
const DEFAULT_STATE: ChainState = {
  chainEnabled: false,
  entries: [],
  updatedAt: '',
  source: '',
}

/**
 * 链配置 + 审计的落盘仓库。
 *
 * 单实例语义：一个插件实例一个 store。所有写操作同步完成（配置只有几 KB，
 * 同步写避免「保存返回了但还没落盘」的中间态），读取带 mtime 热重载。
 */
export class ChainStore {
  /** 数据目录。 */
  readonly dir: string

  private readonly chainFile: string

  private readonly auditFile: string

  private readonly options: ChainStoreOptions

  private state: ChainState

  /** 上次读取时的文件指纹（mtimeMs + size）；变化即重读。 */
  private fingerprint = ''

  /** 状态变更回调（SSE hub 挂它做推送）。 */
  onChange: (() => void) | null = null

  /**
   * @param dshHome - dsh home 绝对路径。
   * @param options - 上限与压缩参数。
   */
  constructor(dshHome: string, options: ChainStoreOptions) {
    this.dir = resolve(dshHome, 'szg-model-chain')
    this.chainFile = join(this.dir, 'chain.json')
    this.auditFile = join(this.dir, 'switches.jsonl')
    this.options = options
    this.state = structuredClone(DEFAULT_STATE)
    // 首次加载失败不能让宿主起不来：读不到就是「默认关闭 + 空链」。
    try {
      this.reload(true)
    } catch {
      this.state = structuredClone(DEFAULT_STATE)
    }
  }

  /**
   * 读配置真值（带 mtime 热重载）。
   * @returns 当前状态（结构化副本，调用方改它不影响 store）。
   */
  current(): ChainState {
    this.reload(false)
    return {
      chainEnabled: this.state.chainEnabled,
      entries: this.state.entries.map((entry) => ({ ...entry })),
      updatedAt: this.state.updatedAt,
      source: this.state.source,
    }
  }

  /**
   * 当前生效的链条目（功能关闭时恒为**空**）。
   *
   * ★这个「关闭即空」收口放在 store 而不是散在调用点：切换逻辑只认「有没有候选」，
   *   把开关判定收敛到一处，就不会出现「某条路径忘了判开关」的漏网。
   * @returns 链条目列表；功能关闭/未配置时为空数组。
   */
  activeEntries(): ChainEntry[] {
    const state = this.current()
    return state.chainEnabled ? state.entries.map((entry) => ({ ...entry })) : []
  }

  /**
   * 保存配置（规范化 + 原子写 + 通知）。
   * @param input - `{ chainEnabled, entries }`；条目可为结构化数组或扁平串（容错）。
   * @param source - 写入来源（`web` / `tool`）。
   * @returns 保存后的状态。
   */
  save(input: { chainEnabled?: unknown; entries?: unknown }, source: string): ChainState {
    const entries = parseChain(input.entries)
      .slice(0, Math.max(1, Math.min(this.options.maxEntries, MAX_ENTRIES)))
    const next: ChainState = {
      chainEnabled: input.chainEnabled === true,
      entries,
      updatedAt: new Date().toISOString(),
      source: clean(source) || 'web',
    }
    this.writeAtomic(this.chainFile, `${JSON.stringify({
      chainEnabled: next.chainEnabled,
      entries: next.entries,
      updatedAt: next.updatedAt,
      source: next.source,
    }, null, 2)}\n`)
    this.state = next
    this.refreshFingerprint()
    this.onChange?.()
    return this.current()
  }

  /**
   * 追加一条切换审计（只增不改）。
   * @param record - 审计记录。
   */
  /** Bounded, redacted failure decisions include non-switch errors for diagnosis. */
  appendFailure(record: Record<string, unknown>): void {
    const file = this.auditFile.replace(/switches\.jsonl$/, 'failures.jsonl')
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
      if (statSync(file).size > 512 * 1024) {
        const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-500)
        this.writeAtomic(file, lines.join('\n') + '\n')
      }
    } catch { /* auxiliary audit never owns recovery */ }
  }

  appendSwitch(record: SwitchRecord): void {
    try {
      mkdirSync(dirname(this.auditFile), { recursive: true })
      appendFileSync(this.auditFile, `${JSON.stringify(record)}\n`, 'utf8')
      this.compactAuditIfNeeded()
    } catch {
      // 审计是辅助通道：写不进去也绝不能影响「本轮继续执行」这件正事。
    }
  }

  /**
   * 读最近若干条审计（新 → 旧）。
   * @param limit - 条数上限。
   * @returns 审计记录列表。
   */
  recentSwitches(limit: number): SwitchRecord[] {
    const out: SwitchRecord[] = []
    try {
      const text = readFileSync(this.auditFile, 'utf8')
      const lines = text.split('\n')
      for (let index = lines.length - 1; index >= 0 && out.length < limit; index -= 1) {
        const line = lines[index]
        if (line === undefined || line.trim().length === 0) continue
        try {
          const parsed: unknown = JSON.parse(line)
          if (typeof parsed === 'object' && parsed !== null) out.push(parsed as SwitchRecord)
        } catch {
          // 单行坏了跳过，不影响其余行（append-only 文件里一行残片不该让整份审计消失）。
        }
      }
    } catch {
      // 文件不存在 = 从未切换过。
    }
    return out
  }

  /**
   * 累计成功切换次数（审计文件行数；压缩后会回落，作为「累计」近似值）。
   * @returns 行数（读不到返回 0）。
   */
  switchCount(): number {
    try {
      return readFileSync(this.auditFile, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
    } catch {
      return 0
    }
  }

  /** 人类可读整链（面板摘要用）。 */
  describe(): string {
    return describeChain(this.current().entries)
  }

  /**
   * 读文件并（必要时）重载内存状态。
   * @param force - true = 忽略指纹强制重读（构造期用）。
   */
  private reload(force: boolean): void {
    let stamp: string
    try {
      const stat = statSync(this.chainFile)
      stamp = `${String(stat.mtimeMs)}:${String(stat.size)}`
    } catch {
      // 文件不存在：保持默认（关闭 + 空链）。每次调用都会 stat，文件后来被创建即被发现。
      stamp = 'missing'
    }
    if (!force && stamp === this.fingerprint) return
    this.fingerprint = stamp
    if (stamp === 'missing') {
      this.state = structuredClone(DEFAULT_STATE)
      return
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.chainFile, 'utf8'))
      const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {}
      this.state = {
        chainEnabled: record['chainEnabled'] === true,
        entries: parseChain(record['entries']),
        updatedAt: clean(record['updatedAt']),
        source: clean(record['source']),
      }
    } catch {
      // 内容坏了：保持上一次的已知良好状态，不把配置清空（清空 = 静默失去降级能力）。
    }
  }

  /** 重记文件指纹（写完立刻读回，避免下一次 stat 又触发一次全量重读）。 */
  private refreshFingerprint(): void {
    try {
      const stat = statSync(this.chainFile)
      this.fingerprint = `${String(stat.mtimeMs)}:${String(stat.size)}`
    } catch {
      this.fingerprint = 'missing'
    }
  }

  /**
   * 原子写：先写 `*.tmp` 再 rename（同卷 rename 原子，读者看不到半截内容）。
   * @param file - 目标绝对路径。
   * @param text - 完整内容。
   */
  private writeAtomic(file: string, text: string): void {
    mkdirSync(dirname(file), { recursive: true })
    const temp = `${file}.tmp`
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, file)
  }

  /** 审计超过阈值时压缩：保留最近 N 条（原子替换）。 */
  private compactAuditIfNeeded(): void {
    const limit = Math.max(1, this.options.auditCompactAt)
    let lines: string[]
    try {
      lines = readFileSync(this.auditFile, 'utf8').split('\n').filter((line) => line.trim().length > 0)
    } catch {
      return
    }
    if (lines.length <= limit) return
    const keep = lines.slice(Math.max(0, lines.length - Math.max(1, this.options.auditKeep)))
    this.writeAtomic(this.auditFile, keep.length > 0 ? `${keep.join('\n')}\n` : '')
  }
}
