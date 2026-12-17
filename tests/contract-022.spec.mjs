/**
 * **0.2.2 模型选择契约**验收：用忠实复刻 `@deepseek-ai/dsh-agent-loop@0.2.2-rc.1`
 * 语义的迷你内核，证明本插件在**新契约**下仍然能在同一个 step 内切换模型。
 *
 * ## 为什么必须单独一份（而不是改 wiring.spec 了事）
 *
 * 0.2.2 把「本步用什么模型」从 `agent/request` 的可变返回值，改成了 `preStep()` 里
 * **捕获一次、整个 step（含全部 retry）复用同一个对象**：
 *
 * ```js
 * // dsh-agent-loop@0.2.2-rc.1 lib/index.js
 * async preStep(target, position) {
 *   const selection = this.model.current();                       // ← 捕获
 *   const decision = await this.dispatch.waterfall('agent/pre-step',
 *     { messages, ...position, signal, modelSelection: selection }, ...);
 *   return { ...decision, assembly, selection, toolSet };         // ← 同一引用
 * }
 * async step(decision) {
 *   while (true) {                                                // ← retry 循环
 *     const { config } = await this.prepareRequest(turn, step, decision.selection, signal);
 *   }
 * }
 * async prepareRequest(turn, step, selection, signal) {
 *   const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }));
 *   const proposed = await this.dispatch.waterfall('agent/request', {...}, () => Promise.resolve(seedConfig));
 *   if (proposed.provider !== selection.provider || proposed.model !== selection.model)
 *     throw new Error('... must keep the provider/model selection ...');   // ← 硬校验
 *   if (proposed.reasoningEffort !== selection.reasoningEffort)
 *     throw new Error('... must keep the reasoning effort ...');
 *   ...
 * }
 * ```
 *
 * 于是「本插件靠 `agent/request` 返回另一个 provider/model」这条路在 0.2.2 上**必然抛错**，
 * 唯一可行的手法是在 `agent/pre-step` 捕获那个对象、在 `agent/request-error` 里**原地改写**它。
 * 本规格就是这条手法的可执行证明：内核替身严格按上面四段语义跑，任何一步对不上就抛错。
 *
 * ## 边界（如实声明）
 *
 * 这是**语义级别**的仿真：真实内核的 `deepFreeze` 只作用于 `structuredClone` 出来的 seedConfig
 * 副本，以及 `request/header` 的折叠；本替身复刻了这两点（seed 是冻结副本、selection 是可变原对象）。
 * 克隆语义若在上游改掉，`precheck` 里那条「冻结则如实失败」的分支才是真实护栏。
 *
 * 跑法：`node tests/with-hooks.mjs tests/contract-022.spec.mjs`
 *
 * @module dsh-szg-model-chain/tests/contract-022.spec
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'

let passed = 0
const failures = []

/**
 * 断言并记账。
 * @param name - 用例名。
 * @param fnOrOk - 断言回调，或直接给布尔结论。
 * @param detail - 布尔形态下的补充说明。
 */
function check(name, fnOrOk, detail = '') {
  if (typeof fnOrOk !== 'function') {
    if (fnOrOk === true) {
      passed += 1
      console.log(`  ✓ ${name}`)
    } else {
      failures.push({ name, error: new Error(detail.length > 0 ? detail : '断言为假') })
      console.log(`  ✗ ${name}${detail.length > 0 ? `\n      ${detail}` : ''}`)
    }
    return
  }
  try {
    fnOrOk()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`  ✗ ${name}\n      ${error.message}`)
  }
}

/**
 * 复刻 cordis 的 waterfall 语义：prepend 排最前 = 最外层；listener 拿到 `next()`。
 */
class MiniDispatch {
  constructor() {
    this.hooks = new Map()
  }

  /** 与 `ctx.on` 同签名。 */
  on(event, handler, options = {}) {
    const list = this.hooks.get(event) ?? []
    if (options.prepend === true) list.unshift(handler)
    else list.push(handler)
    this.hooks.set(event, list)
    return () => {
      const current = this.hooks.get(event) ?? []
      const index = current.indexOf(handler)
      if (index >= 0) current.splice(index, 1)
    }
  }

  /**
   * 跑一次 waterfall。
   * @param event - 事件名。
   * @param payload - 负载。
   * @param inner - 最内侧（内核默认行为）。
   * @returns 最外层 listener 的返回值。
   */
  async waterfall(event, payload, inner) {
    const list = [...(this.hooks.get(event) ?? [])]
    const run = async (index) => {
      const handler = list[index]
      if (handler === undefined) return await inner()
      return await handler(payload, () => run(index + 1))
    }
    return await run(0)
  }
}

/** 深冻结（复刻 `@deepseek-ai/dsh-util-values` 的 deepFreeze，用于 seedConfig）。 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

/** 造最小插件上下文。 */
function makeContext(options = {}) {
  const dispatch = new MiniDispatch()
  const tools = []
  const logs = []
  const effects = []
  const missingDeps = []
  const services = new Map(Object.entries(options.services ?? {}))
  const ctx = {
    on: (event, handler, opts) => dispatch.on(event, handler, opts),
    effect: (labelOrFn, maybeFn) => {
      const fn = typeof labelOrFn === 'function' ? labelOrFn : maybeFn
      const label = typeof labelOrFn === 'string' ? labelOrFn : ''
      let dispose = () => {}
      try {
        const returned = typeof fn === 'function' ? fn() : undefined
        if (returned !== undefined) dispose = returned
      } catch (error) {
        logs.push(['effect-throw', error instanceof Error ? error.message : String(error)])
      }
      effects.push({ label, dispose })
      return dispose
    },
    get: (key) => services.get(key),
    inject: (deps, callback) => {
      const missing = deps.filter((name) => !services.has(name))
      if (missing.length === 0) callback(ctx)
      else missingDeps.push(...missing)
      return () => {}
    },
    logger: {
      info: (message) => { logs.push(['info', message]) },
      warn: (message) => { logs.push(['warn', message]) },
      error: (message) => { logs.push(['error', message]) },
    },
    tools: { register: (tool) => { tools.push(tool) } },
  }
  return { ctx, dispatch, tools, logs, effects, missingDeps }
}

/** Agent 替身：session 提供 requestHeader / append / seq。 */
function makeAgent(id, route) {
  const holder = { provider: route.provider, model: route.model }
  const events = []
  const session = {
    id,
    seq: 0,
    events,
    requestHeader: () => ({ config: { provider: holder.provider, model: holder.model } }),
    setRoute: (next) => { holder.provider = next.provider; holder.model = next.model },
    route: () => ({ ...holder }),
    append: (type, data) => {
      const event = { type, seq: session.seq, time: Date.now(), data }
      session.seq += 1
      events.push(event)
      return event
    },
  }
  return { id, session }
}

/** llm 服务替身（复刻 adapter 的 resolveModel 语义：未知路由/模型即抛）。 */
const LLM = {
  listProviders: () => [{ id: 'zhipu', name: '智谱' }, { id: 'ark', name: '方舟' }],
  listModels: async () => [{ id: 'glm-4.7', name: 'glm-4.7' }],
  prepareCall: async ({ provider, model }) => {
    if (provider !== 'zhipu' && provider !== 'ark') throw new Error(`no adapter for "${provider}"`)
    // ★ 故意**不**认 bad-model-xyz：让 catalog.precheck 真的失败，「跳过坏候选」才测得出来
    if (model !== 'glm-4.7' && model !== 'good-bak') throw new Error(`no model "${model}"`)
    return { model: { provider, id: model } }
  },
  /** `catalog.reasoning` 用它；返回的 efforts 决定「能否映射思考档」。 */
  resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } }),
}

/**
 * **0.2.2 迷你内核**：严格按 `dsh-agent-loop@0.2.2-rc.1` 的四段语义驱动插件。
 *
 * 每一步都对应官方源码的一处硬行为，任何一处对不上测试就会红：
 *   ① `preStep` 捕获 selection（每次新对象）；
 *   ② `agent/pre-step` 拿到该对象的引用；
 *   ③ `prepareRequest` 用 `{...controls, ...selection}` 的**深冻结克隆**作 seed；
 *   ④ `agent/request` 的返回值若与 selection 不一致 → 抛硬校验错（`must keep ...`）；
 *   ⑤ 请求成功 → `request/header` 落盘，下一次 `model.current()` 据此回落到新路由；
 *   ⑥ `request-error` 返回 `{kind:'retry'}` → 循环重跑 ③④（**同一 selection**）。
 */
class Kernel022 {
  /**
   * @param dispatch - 迷你 dispatch。
   * @param agent - Agent 替身。
   */
  constructor(dispatch, agent) {
    this.dispatch = dispatch
    this.agent = agent
    /** 本 step 捕获的 selection（含全部 retry 共享的同一对象）。 */
    this.selection = undefined
    /** 本 step 的 decision（pre-step 的返回值）。 */
    this.decision = undefined
    /** 兼容旧规格的别名：让测试能读到「本步实际发出的配置」。 */
    this.requests = []
  }

  /**
   * 复刻 `AgentModel.current()`：pending（model/selection）> lastUsed（request/header）> options。
   *
   * 本替身把 pending 落在 `agent.session._pendingSelection`、lastUsed 落在 `setRoute` 的 holder，
   * 每次调用返回**新对象**——这正是「原地改写有效」的前提（若返回共享单例，改写会污染全局）。
   * @returns 新的 selection 对象。
   */
  modelCurrent() {
    const route = this.agent.session.route()
    const pending = this.agent.session._pendingSelection
    const base = pending ?? route
    return {
      provider: base.provider,
      model: base.model,
      ...base.reasoningEffort === undefined ? {} : { reasoningEffort: base.reasoningEffort },
    }
  }

  /**
   * 复刻 `preStep()`：捕获 selection → 跑 `agent/pre-step` waterfall → 保存 decision。
   * @param turn - 回合号。
   * @param step - 步号。
   * @param options - `messages`（默认空）、`signal`。
   * @returns pre-step 的 decision（带 selection）。
   */
  async preStep(turn, step, options = {}) {
    const messages = options.messages ?? []
    const signal = options.signal
    const selection = this.modelCurrent()
    this.selection = selection
    const decision = await this.dispatch.waterfall('agent/pre-step', {
      agent: this.agent,
      messages,
      turn,
      step,
      signal,
      modelSelection: selection,
    }, async () => ({ kind: 'enter', messages }))
    this.decision = { ...decision, selection, turn, step }
    return this.decision
  }

  /**
   * 复刻一次「准备请求 + 发请求」：seed 来自本步 selection，硬校验照官方抄。
   *
   * @param options - `controls`（请求头继承的控件，如 temperature/maxTokens）、`signal`。
   * @returns 实际发出的配置。
   * @throws 当 `agent/request` 改了 provider/model/effort（与官方同文同构的错误）。
   */
  async requestOnce(options = {}) {
    if (this.decision === undefined || this.selection === undefined) {
      throw new Error('内核替身：requestOnce 之前必须先 preStep（0.2.2 的 selection 只在 preStep 捕获）')
    }
    const selection = this.selection
    const controls = options.controls ?? {}
    // 官方：deepFreeze(structuredClone({ ...requestProposal(header), ...selection }))
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
    const proposed = await this.dispatch.waterfall('agent/request', {
      agent: this.agent,
      turn: this.decision.turn,
      step: this.decision.step,
      signal: options.signal,
    }, async () => seedConfig)
    // 官方硬校验（lib/index.js:1000-1001），一模一样的两条
    if (proposed.provider !== selection.provider || proposed.model !== selection.model) {
      throw new Error(`agent "${this.agent.id}": agent/request proposed "${proposed.provider}/${proposed.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposed.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.agent.id}": agent/request proposed reasoning effort "${proposed.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    // 请求成功 → request/header 落盘（供下一次 model.current() 回落）
    this.agent.session.setRoute({ provider: proposed.provider, model: proposed.model })
    this.requests.push(proposed)
    return proposed
  }

  /**
   * 复刻 `step()` 的 retry 循环：一直重跑到成功、或 request-error 不再返回 retry。
   *
   * @param options - `controls`、`signal`、`failures`（依次注入的失败；用完后即视为成功）。
   * @returns `{ ok, config?, error?, attempts }`。
   */
  async runStep(options = {}) {
    const failures = [...(options.failures ?? [])]
    const attempts = []
    let guard = 0
    while (true) {
      guard += 1
      if (guard > 12) throw new Error('内核替身：retry 循环超过 12 次（疑似无限重试）')
      // ③④ 发请求
      try {
        const config = await this.requestOnce(options)
        const failure = failures.shift()
        if (failure === undefined) return { ok: true, config, attempts }
        attempts.push({ failure, config })
        // ⑥ request-error
        const action = await this.dispatch.waterfall('agent/request-error', {
          agent: this.agent,
          turn: this.decision.turn,
          step: this.decision.step,
          provider: config.provider,
          failure,
          retryPolicy: undefined,
          signal: options.signal,
        }, async () => undefined)
        if (action?.kind !== 'retry') return { ok: false, error: failure, attempts }
        continue
      } catch (error) {
        return { ok: false, error, attempts, contractError: error }
      }
    }
  }
}

/** 建好插件实例（真实 apply + 临时数据目录）。 */
function bootstrap(config = {}, services = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'szg-mc-c022-'))
  const { ctx, dispatch, tools, logs, effects, missingDeps } = makeContext({
    services: {
      llm: LLM,
      credentials: { resolve: async () => ({ value: 'k', source: 'test' }), describe: async () => ({ configured: true, writable: true }) },
      settings: { describe: () => [] },
      ...services,
    },
  })
  apply(ctx, {
    enabled: true,
    dshHome: dir,
    maxEntries: 12,
    heartbeatMs: 25000,
    recentSwitches: 20,
    auditCompactAt: 2000,
    auditKeep: 500,
    ...config,
  })
  return { dir, dispatch, tools, logs, effects, missingDeps }
}

console.log('0.2.2 模型选择契约（忠实复刻 agent-loop@0.2.2 语义）')

// ── ① 契约基线：`agent/request` 不得再改路由（证明旧实现会抛错、新实现不再监听）──
{
  const b = bootstrap()
  const agent = makeAgent('contract-base', { provider: 'zhipu', model: 'glm-4.7' })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const config = await kernel.requestOnce()
  check('agent/request 不改路由时，本步正常发请求', config.provider === 'zhipu' && config.model === 'glm-4.7', JSON.stringify(config))
  check('★ 本插件不再注册 agent/request 监听器（0.2.2 允许改路由的路已封死）',
    (b.dispatch.hooks.get('agent/request') ?? []).length === 0,
    `count=${String((b.dispatch.hooks.get('agent/request') ?? []).length)}`)
  check('保留了 agent/pre-step 与 agent/request-error 两个监听器',
    (b.dispatch.hooks.get('agent/pre-step') ?? []).length === 1
    && (b.dispatch.hooks.get('agent/request-error') ?? []).length === 1)
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ② 对照组：若 `agent/request` 真的改了路由，内核必须抛错（证明替身有判别力）──
{
  const b = bootstrap()
  const agent = makeAgent('contract-guard', { provider: 'zhipu', model: 'glm-4.7' })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  // 人为插一个「旧式」监听器：这就是 0.2.1 时代本插件的做法
  b.dispatch.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    return { ...resolved, provider: 'ark', model: 'good-bak' }
  })
  const result = await kernel.runStep()
  check('★★ 旧式「在 agent/request 改路由」在新契约下必须被内核拒绝（判别力证明）',
    result.ok === false && /must keep|after step preparation fixed/.test(String(result.contractError?.message)),
    `${String(result.contractError?.message).slice(0, 150)}`)
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ③ 核心闭环：主模型 AUTH ⇒ 同 step 内切到备用 ⇒ 成功 ──
{
  const b = bootstrap()
  const agent = makeAgent('core-loop', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const result = await kernel.runStep({
    failures: [{ code: 'AUTH', message: 'invalid api key' }],
  })
  check('★★ AUTH 后在**同一个 step 内**切到备用模型并成功（不抛硬校验错）',
    result.ok === true && result.config?.provider === 'zhipu' && result.config?.model === 'good-bak',
    JSON.stringify({ ok: result.ok, config: result.config, err: result.contractError?.message }))
  check('★★ 切换发生在同一 step（两次请求 step 相同）',
    result.attempts.length === 1 && kernel.decision.step === 1,
    JSON.stringify({ attempts: result.attempts.length }))
  // request/header 已落盘为备用路由：下一 step 的 selection 自动继承
  check('成功请求后 durable 请求头更新为备用路由', agent.session.route().provider === 'zhipu' && agent.session.route().model === 'good-bak',
    JSON.stringify(agent.session.route()))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ④ 多级降级：备用也失败 ⇒ 继续切下一条 ──
{
  const b = bootstrap()
  const agent = makeAgent('multi-hop', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['ark|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const result = await kernel.runStep({
    failures: [
      { code: 'AUTH', message: 'invalid api key' },      // 主模型 → 切 ark/good-bak
      { code: 'QUOTA', message: 'quota exhausted' },      // 备用也失败 → 链上没别的了
    ],
  })
  check('链上只有一条备用时，第二次失败如实失败（不空烧）',
    result.ok === false && result.attempts.length === 2,
    JSON.stringify({ ok: result.ok, attempts: result.attempts.length }))
  check('第二次失败时实际发出的仍是备用路由（切过去了）',
    result.attempts[1]?.config?.model === 'good-bak', JSON.stringify(result.attempts[1]?.config))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑤ 回合起点回主模型：上一轮降级成功后，下一轮 pre-step 必须把 selection 改回 origin ──
{
  const b = bootstrap()
  const agent = makeAgent('turn-restore', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const first = await kernel.runStep({ failures: [{ code: 'AUTH', message: 'x' }] })
  check('第一轮降级成功', first.ok === true && first.config?.model === 'good-bak', JSON.stringify(first.config))
  // durable 请求头已在备用路由；下一轮 preStep 的 model.current() 会回落到 good-bak
  check('（前提）下一轮 model.current() 会回落到备用路由', kernel.modelCurrent().model === 'good-bak', JSON.stringify(kernel.modelCurrent()))
  const decision = await kernel.preStep(2, 1)
  check('★★ 下一轮 pre-step 把本步 selection 改回起始路由',
    kernel.selection.provider === 'zhipu' && kernel.selection.model === 'glm-4.7',
    JSON.stringify({ selection: kernel.selection, decisionSelection: decision.selection }))
  const next = await kernel.requestOnce()
  check('★★ 下一轮请求真的回到主模型（额度恢复即自然回归）',
    next.provider === 'zhipu' && next.model === 'glm-4.7', JSON.stringify(next))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑥ 思考档位：跨供应商时映射，映射不到就删（不得把主模型档位泄漏给备用）──
{
  const b = bootstrap()
  const agent = makeAgent('effort-map', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['ark|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  // 模拟用户选了 effort=high：让 model.current() 带上它
  agent.session._pendingSelection = { provider: 'zhipu', model: 'glm-4.7', reasoningEffort: 'high' }
  await kernel.preStep(1, 1)
  check('（前提）本步 selection 带 reasoningEffort=high', kernel.selection.reasoningEffort === 'high', JSON.stringify(kernel.selection))
  const result = await kernel.runStep({ failures: [{ code: 'QUOTA', message: 'quota exhausted' }] })
  check('切换后不抛「effort 不一致」硬校验，且真的切到了备用',
    result.ok === true && result.config?.model === 'good-bak',
    JSON.stringify({ ok: result.ok, config: result.config, err: result.contractError?.message?.slice(0, 140) }))
  check('思考档位没有被硬编码成主模型的值（要么映射成合法档、要么被删）',
    result.config?.reasoningEffort === undefined || ['low', 'high', 'max'].includes(String(result.config.reasoningEffort)),
    JSON.stringify({ effort: result.config?.reasoningEffort }))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑦ 冻结保护：selection 被冻结时必须如实失败，绝不抛错打断回合 ──
{
  const b = bootstrap()
  const agent = makeAgent('frozen-guard', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  // 人为让 preStep 收到冻结的 selection（模拟上游将来把它 deepFreeze）
  const frozen = Object.freeze({ provider: 'zhipu', model: 'glm-4.7' })
  kernel.selection = frozen
  kernel.decision = { kind: 'enter', messages: [], turn: 1, step: 1, selection: frozen }
  const result = await kernel.runStep({ failures: [{ code: 'AUTH', message: 'x' }] })
  // 冻结 ⇒ 插件不 retry ⇒ 如实失败（不会走到「改了 selection 却与 seed 不一致」的硬校验）
  check('★★ selection 不可写时如实失败（不硬凑、不抛内核错）',
    result.ok === false && result.contractError === undefined,
    JSON.stringify({ ok: result.ok, err: result.contractError?.message }))
  check('★ 该分支有明确 error 日志（可归因，不静默）',
    b.logs.some(([level, message]) => level === 'error' && String(message).includes('无法改写本步模型选择')),
    JSON.stringify(b.logs.filter(([level]) => level === 'error')))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑧ 瞬时错误不切换（保留原有保真纪律）──
{
  const b = bootstrap()
  const agent = makeAgent('transient', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const result = await kernel.runStep({ failures: [{ code: 'RATE_LIMIT', message: 'slow down' }] })
  check('RATE_LIMIT 交给官方 llm-retry（本插件不接管、不切换）',
    result.ok === false && result.attempts.length === 1,
    JSON.stringify({ ok: result.ok, attempts: result.attempts.length }))
  check('未切换 ⇒ 请求仍停在主模型', agent.session.route().model === 'glm-4.7', JSON.stringify(agent.session.route()))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑨ 预检淘汰坏候选：链上第一条不可用 ⇒ 直接切第二条 ──
{
  const b = bootstrap()
  const agent = makeAgent('precheck-skip', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|bad-model-xyz', 'zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const result = await kernel.runStep({ failures: [{ code: 'QUOTA', message: 'quota' }] })
  check('坏候选被预检跳过，实际切到第二条',
    result.ok === true && result.config?.model === 'good-bak',
    JSON.stringify({ ok: result.ok, config: result.config, err: result.contractError?.message?.slice(0, 120) }))
  rmSync(b.dir, { recursive: true, force: true })
}

// ── ⑩ 用户手动换模型后交权：不再改 selection ──
{
  const b = bootstrap()
  const agent = makeAgent('handover', { provider: 'zhipu', model: 'glm-4.7' })
  await b.tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const kernel = new Kernel022(b.dispatch, agent)
  await kernel.preStep(1, 1)
  const first = await kernel.runStep({ failures: [{ code: 'AUTH', message: 'x' }] })
  check('（前提）先降级成功', first.ok === true, JSON.stringify(first.config))
  // 用户手动换模型：durable model/selection 事件
  b.dispatch.hooks.get('session/event')[0]({ id: agent.id }, { type: 'model/selection', data: { provider: 'ark', model: 'good-bak' } })
  agent.session._pendingSelection = { provider: 'ark', model: 'good-bak' }
  const decision = await kernel.preStep(2, 1)
  check('★★ 用户手动换模型后，回合起点不再把 selection 改回旧 origin',
    kernel.selection.provider === 'ark' && kernel.selection.model === 'good-bak',
    JSON.stringify({ selection: kernel.selection, decisionSelection: decision.selection }))
  rmSync(b.dir, { recursive: true, force: true })
}

console.log(`\n${String(passed)} 通过 / ${String(failures.length)} 失败`)
if (failures.length > 0) {
  console.log('\n失败项：')
  for (const row of failures) console.log(`  · ${row.name}\n    ${row.error.stack ?? row.error.message}`)
  process.exitCode = 1
}
