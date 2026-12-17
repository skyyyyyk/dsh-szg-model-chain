/**
 * **接线与状态机**验证：直接驱动插件注册的真实监听器，按内核的调用顺序走一遍。
 *
 * ## 为什么这是必须的一项
 *
 * `chain.spec` / `store.spec` 验的是纯函数；`precheck.probe` 验的是数据面。但最容易出错的
 * 地方在**接线**——多个 waterfall 监听器的组合语义（谁外包谁、什么时候返回 retry、
 * 下一轮能不能回到主模型）没有任何纯函数测试覆盖得到。
 *
 * ## 0.2.2 契约（本规格的驱动方式）
 *
 * `agent-loop@0.2.2` 把「本步用什么模型」从 `agent/request` 的可变返回值改成了
 * `preStep()` 捕获一次、整个 step（含全部 retry）复用同一个对象：
 *
 * ```js
 * async preStep(target, position) {
 *   const selection = this.model.current();               // ← 捕获（新对象，可变）
 *   const decision = await dispatch.waterfall('agent/pre-step', { ..., modelSelection: selection }, ...)
 *   return { ...decision, selection }                     // ← 同一引用
 * }
 * async prepareRequest(turn, step, selection) {
 *   const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
 *   const proposed = await dispatch.waterfall('agent/request', {...}, () => seedConfig)
 *   if (proposed.provider !== selection.provider || proposed.model !== selection.model) throw ...   // 硬校验
 *   if (proposed.reasoningEffort !== selection.reasoningEffort) throw ...                          // 硬校验
 * }
 * ```
 *
 * 于是本插件**不再监听** `agent/request`（改路由会被内核拒绝），改为：
 * `agent/pre-step` 捕获 selection → `agent/request-error` 原地改写它 → retry 用新路由。
 * 本规格用 `Kernel022`（从 `contract-022.spec.mjs` 原样复制）忠实复刻这套语义来驱动。
 *
 * ## 边界（如实声明，不夸大）
 *
 * 它**不**替代真实 provider 的报错路径——上游真实 401 由 `failover.probe.mjs` 的
 * 真实网络探针覆盖。这里验的是「拿到某个失败码之后，我的状态机做对了没有」。
 * 内核替身是**语义级**复刻（selection 捕获/硬校验/retry 循环），不是官方实现的拷贝。
 *
 * 跑法：`node tests/wiring.spec.mjs`
 *
 * ## 已知未绿项（如实声明，不放宽断言）
 *
 * 6 条 `✗` 共享**同一个 src 侧根因**，不是本规格的迁移问题：
 *   0.2.1 的 `agent/request` 监听器会调 `runtime.captureRequest(...)` 记录「本步实际发出的
 *   config」；0.2.2 删掉该监听器后，**没有任何替代调用点**（`captureRequest` 只在
 *   `runtime.ts:108` 有定义、全 src 零调用）⇒ `runtime.requestOf(session)` 恒为 `undefined`
 *   ⇒ `session/event` 里 `assistant/message` 的成功确认分支（`if (!pending || !request …) return`）
  *   永远不可达 ⇒ `switches.jsonl` 从不落盘、`累计成功切换` 恒 0、`failures.jsonl` 的
 *   `model` 字段恒空。修法在 `src/index.ts`（需在 pre-step 或 request-error 里补一次
 *   `captureRequest`），按任务约束本规格不得改 `src/`，故保留红灯 + 写明根因。
 *
 * @module dsh-szg-model-chain/tests/wiring.spec
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.ts'

let passed = 0
const failures = []

/**
 * 断言并记账。
 *
 * ★两种调用形态都要支持：
 *   · `check(name, () => { assert… })` —— 同步断言（失败即捕获）；
 *   · `check(name, ok, detail)` —— 直接给布尔结论（异步用例里结论是 await 出来的，
 *     没法塞进同步回调）。早期只支持第一种，异步用例一调用就 `fn is not a function`。
 * @param name - 用例名。
 * @param fnOrOk - 断言回调或布尔结论。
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
 * 迷你 dispatch：复刻 cordis 的 waterfall 语义。
 *
 * 关键语义（与 `@deepseek-ai/cordis` 的 `waterfall` 一致）：
 *   · listener 列表按注册顺序，`prepend: true` 注册的排在最前（= 最外层）；
 *   · 每个 listener 收到一个 `next()`，调用它才继续走到内侧；
 *   · 不调用 `next()` 直接返回 = 否决后续（含内核默认行为）。
 */
class MiniDispatch {
  constructor() {
    this.hooks = new Map()
    this.listeners = new Map()
  }

  /** 注册（与 `ctx.on` 同签名）。 */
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
   * @param inner - 内核默认行为（最内侧）。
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

/**
 * **0.2.2 迷你内核**：严格按 `dsh-agent-loop@0.2.2-rc.1` 的四段语义驱动插件。
 *
 * ★直接复制自 `contract-022.spec.mjs`（那一份已全绿 23/23，是 0.2.2 语义的参考实现）。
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
    /** 本 step 实际发出的配置（按 attempt 顺序）。 */
    this.requests = []
  }

  /**
   * 复刻 `AgentModel.current()`：pending（model/selection）> lastUsed（request/header）> options。
   *
   * 每次调用返回**新对象**——这正是「原地改写有效」的前提。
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
   * controls 复刻 `requestProposal(session.requestHeader())`：从已落盘的请求头里取
   * 除 provider/model/reasoningEffort 之外的调用配置（temperature/maxTokens/stop…）。
   * @param options - `controls`（显式覆盖）、`signal`。
   * @returns 实际发出的配置。
   * @throws 当 `agent/request` 改了 provider/model/effort（与官方同文同构的错误）。
   */
  async requestOnce(options = {}) {
    if (this.decision === undefined || this.selection === undefined) {
      throw new Error('内核替身：requestOnce 之前必须先 preStep（0.2.2 的 selection 只在 preStep 捕获）')
    }
    const selection = this.selection
    // 官方 `requestProposal(header)` 会剥掉 provider/model/reasoningEffort 三个字段：
    // 它们只由 selection 决定，controls 里出现会与硬校验冲突。
    const rawControls = options.controls ?? this.loggedControls()
    const { provider: _cp, model: _cm, reasoningEffort: _ce, ...controls } = rawControls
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
    // 请求成功 → request/header 落盘（完整 config，供下一次 model.current() 与 controls 继承）
    this.agent.session.setHeader({ ...proposed })
    this.requests.push(proposed)
    return proposed
  }

  /**
   * 取已落盘请求头里的「调用控件」（去掉路由三字段，复刻 `requestProposal`）。
   * @returns 控件对象。
   */
  loggedControls() {
    const config = this.agent.session.requestHeader()?.config
    if (config === undefined) return {}
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = config
    return controls
  }

  /**
   * 复刻 `step()` 的 retry 循环：一直重跑到成功、或 request-error 不再返回 retry。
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
      try {
        const config = await this.requestOnce(options)
        const failure = failures.shift()
        if (failure === undefined) return { ok: true, config, attempts }
        attempts.push({ failure, config })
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

/**
 * 0.2.2 语义下「本步实际会用哪条路由」的观察方式：
 * 先 `preStep` 让插件捕获/纠偏 selection，再按内核顺序发请求，返回**实际发出的配置**。
 *
 * ★这是本规格里所有「原来靠 agent/request 观察路由」的断言的统一替代。
 * @param dispatch - 迷你 dispatch。
 * @param agent - Agent 替身。
 * @param turn - 回合号。
 * @param step - 步号。
 * @param controls - 请求控件（temperature/maxTokens 等；**不要**放 provider/model/reasoningEffort）。
 * @returns 实际发出的配置。
 */
async function routeOf(dispatch, agent, turn, step, controls = {}) {
  const kernel = new Kernel022(dispatch, agent)
  await kernel.preStep(turn, step)
  return await kernel.requestOnce({ controls })
}

/**
 * 造一个最小可用的插件上下文。
 * @param options - 依赖注入（llm / settings / credentials）。
 * @returns `{ ctx, dispatch, tools, logs }`。
 */
function makeContext(options = {}) {
  const dispatch = new MiniDispatch()
  const tools = []
  const logs = []
  const effects = []
  /** 被 `inject` 判定为缺席的依赖（用于断言「无 webServer 时不挂数据面」）。 */
  const missingDeps = []
  const services = new Map(Object.entries(options.services ?? {}))
  const ctx = {
    on: (event, handler, opts) => dispatch.on(event, handler, opts),
    /**
     * `ctx.effect(fn, label)` 的最小忠实实现。
     *
     * ★**必须立即执行 `fn`**：cordis 的 effect 是「现在就跑、把返回值当释放器」，
     *   而本插件的**数据面路由注册就在 effect 回调里**。早期版本只记录不执行，
     *   于是「依赖齐备时路由被注册」这条断言恒为假——测试替身失真会让真功能看起来
     *   没实现（反向也一样危险：放宽替身可能让坏功能看起来是好的）。
     * @param labelOrFn - effect 函数（或先给 label 字符串）。
     * @param maybeFn - label 形态下的 effect 函数。
     * @returns 释放器。
     */
    effect: (labelOrFn, maybeFn) => {
      const fn = typeof labelOrFn === 'function' ? labelOrFn : maybeFn
      const label = typeof labelOrFn === 'string' ? labelOrFn : ''
      let dispose = () => {}
      try {
        const returned = typeof fn === 'function' ? fn() : undefined
        if (returned !== undefined) dispose = returned
      } catch (error) {
        // effect 里抛错在真实 cordis 里会冒泡到插件加载（那条路径由 e2e 覆盖），
        // 这里如实记下，避免测试静默吞掉真实故障。
        logs.push(['effect-throw', error instanceof Error ? error.message : String(error)])
      }
      effects.push({ label, dispose })
      return dispose
    },
    get: (key) => services.get(key),
    /**
     * `ctx.inject(deps, cb)` 的最小忠实实现：**依赖齐备才调回调**。
     *
     * 这个语义是本插件「数据面无 webServer 时不挂」的关键（真实内核里 headless
     * 就没有 webServer）——迷你版若无条件调用回调，测试就验不出那件事。
     * @param deps - 依赖的服务名数组。
     * @param callback - 依赖齐备时调用的回调。
     */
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

/**
 * 造一个 Agent 替身：`{ id, session: { id, seq, events, requestHeader(), append() } }`。
 *
 * `append` 现在被真实用到了：插件在回合结束时会把「会话模型选择」写回 origin，
 * 所以替身必须提供与真实 Session 同形的 `seq` + `append`（并且测试里要把 append
 * 转发给 `session/event` 观察者，复刻内核「append 同步派发」的语义）。
 * @param id - 会话 id。
 * @param route - 初始路由。
 * @returns Agent 替身。
 */
function makeAgent(id, route) {
  const holder = { provider: route.provider, model: route.model }
  /**
   * 已落盘的请求头（0.2.2：`request/header` 携带**完整** config，不只是 provider/model）。
   * 内核 `prepareRequest` 的 seed 与插件 `rememberConfig` 都从这里继承控件 —— 所以替身
   * 必须能容纳完整配置，否则「降级后保留 temperature/maxTokens」与「恢复原思考档」测不出来。
   */
  let header
  const events = []
  const session = {
    id,
    seq: 0,
    events,
    requestHeader: () => ({ config: header !== undefined ? { ...header } : { ...holder } }),
    setRoute: (next) => {
      holder.provider = next.provider
      holder.model = next.model
      if (header !== undefined) header = { ...header, provider: next.provider, model: next.model }
    },
    setHeader: (config) => { header = { ...config }; holder.provider = config.provider; holder.model = config.model },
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

/** llm 服务替身：prepareCall 只认已知路由/模型（复刻 adapter 的 resolveModel 语义）。 */
const LLM = {
  listProviders: () => [{ id: 'zhipu', name: '智谱' }, { id: 'ark', name: '方舟' }],
  listModels: async () => [{ id: 'glm-4.7', name: 'glm-4.7' }],
  prepareCall: async ({ provider, model }) => {
    if (provider !== 'zhipu' && provider !== 'ark') {
      throw new Error(`pi-ai provider "${provider}" has no configured model "${model}"`)
    }
    if (model !== 'glm-4.7' && model !== 'good-bak') {
      throw new Error(`pi-ai provider "${provider}" has no configured model "${model}"`)
    }
    return { model: { provider, id: model } }
  },
}

/** 建好插件实例（真实 apply + 临时数据目录）。 */
function bootstrap(config = {}, services = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'szg-mc-wiring-'))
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

console.log('接线与状态机（真实 apply + 迷你 dispatch）')

// ── ① 注册面：三个 waterfall + 三个工具 ──
{
  const { dir, dispatch, tools, missingDeps } = bootstrap()
  // ★0.2.2 起插件**不再**监听 agent/request：在那个 waterfall 里改 provider/model/effort
  //   会被内核硬校验拒绝（"must keep the provider/model selection"）。改路由的唯一合法
  //   手法是 pre-step 捕获 selection + request-error 原地改写 —— 所以这里反过来断「没有」。
  const requestListenerCount = (dispatch.hooks.get('agent/request') ?? []).length
  check('★ 没有注册 agent/request 监听器（0.2.2 封死了改路由的路）', requestListenerCount === 0, `count=${String(requestListenerCount)}`)
  check('注册了 agent/request-error 监听器', (dispatch.hooks.get('agent/request-error') ?? []).length === 1)
  check('注册了 agent/pre-step 监听器', (dispatch.hooks.get('agent/pre-step') ?? []).length === 1)
  check('注册了 session/event 观察者（用户手动换模型交权）', (dispatch.hooks.get('session/event') ?? []).length === 1)
  check('注册了 3 个工具', tools.length === 3, `actual=${String(tools.length)}`)
  check('状态里带插件版本（可判断运行实例是否新代码）', /插件版本：\d+\.\d+\.\d+/.test(await tools.find((tool) => tool.name === 'model_chain_status').execute({})),
    await tools.find((tool) => tool.name === 'model_chain_status').execute({}))
  check('工具名正确', tools.map((tool) => tool.name).sort().join(',') === 'model_chain_reset,model_chain_set,model_chain_status',
    tools.map((tool) => tool.name).join(','))
  // ★真实内核跑出来的一条：headless profile 没有 webServer/connection。
  //   若把它们当硬依赖，插件整个加载不起来（连降级都做不了）；
  //   若在 apply 时软取，则 Web 宿主里服务晚挂 → 静默跳过路由注册（页面有设置项、接口全 404）。
  //   正解 = `ctx.inject(deps, cb)`：依赖缺席时回调不执行，核心能力不受影响。
  check('无 webServer/connection 时不挂数据面（依赖缺席、核心能力仍在）',
    missingDeps.includes('webServer') && missingDeps.includes('connection'),
    JSON.stringify(missingDeps))
  check('无 webServer 时核心监听器与工具照常注册', requestListenerCount === 0 && tools.length === 3)
  rmSync(dir, { recursive: true, force: true })
}

// ── ①b 有 webServer/connection 时数据面被挂上（且服务晚挂也能补上）──
{
  const routes = []
  const { dir, dispatch, missingDeps } = bootstrap({}, {
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
  })
  check('★★ 依赖齐备时注册了数据面路由（晚挂也能补上）', routes.length === 1, `routes=${String(routes.length)}`)
  check('路由是 prefix /szg-model-chain', routes[0]?.kind === 'prefix' && routes[0]?.path === '/szg-model-chain',
    JSON.stringify({ kind: routes[0]?.kind, path: routes[0]?.path }))
  check('依赖齐备时没有缺席项', missingDeps.length === 0, JSON.stringify(missingDeps))
  void dispatch
  rmSync(dir, { recursive: true, force: true })
}

// ── ①c 数据面：坏 JSON 不得静默清空配置（破坏性缺陷防回归）──
//
// 真实抓到的缺陷：`readJsonBody` 解析失败返回 null，旧实现 `asRecord(null)` → `{}`
// → save 解读为「chainEnabled=false + entries 空」⇒ **一次畸形请求静默清空用户的链**。
// 这是「静默失败 + 破坏性」双重叠加，必须钉死。
{
  const handlers = []
  const streamTools = bootstrap({}, {
    webServer: { register: (route) => { handlers.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
  })
  const setTool = streamTools.tools.find((tool) => tool.name === 'model_chain_set')
  await setTool.execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const route = handlers[0]
  check('数据面已注册可被调用', route !== undefined && typeof route.handler === 'function')
  if (route !== undefined) {
    /** 造一个最小的 req/res 替身。 */
    const invoke = async (body) => {
      const chunks = [Buffer.from(body, 'utf8')]
      const req = {
        method: 'POST',
        url: '/szg-model-chain',
        headers: { host: '127.0.0.1' },
        on: (event, handler) => {
          if (event === 'data') for (const chunk of chunks) handler(chunk)
          if (event === 'end') handler()
          return req
        },
        destroy: () => {},
      }
      let status = 0
      let payload = ''
      const res = {
        writeHead: (code) => { status = code },
        end: (text) => { payload = String(text ?? '') },
      }
      await route.handler(req, res)
      return { status, body: JSON.parse(payload.length > 0 ? payload : '{}') }
    }
    const bad = await invoke('{ 这不是 JSON')
    check('★★ 坏 JSON 被 400 拒绝', bad.status === 400 && bad.body.ok === false, JSON.stringify(bad))
    // 关键：链必须**原样还在**（没被静默清空）
    const after = await setTool.execute({}) // 不带 entries ⇒ 只回读现状
    check('★★ 坏 JSON 之后链仍然完好（没被静默清空）',
      typeof after === 'string' && after.includes('good-bak'), String(after).slice(0, 160))
    const good = await invoke(JSON.stringify({ action: 'save', chainEnabled: true, entries: [{ provider: 'zhipu', model: 'good-bak' }] }))
    check('合法 JSON 正常保存（对照组）', good.status === 200 && good.body.ok === true, JSON.stringify({ status: good.status }))
  }
  rmSync(streamTools.dir, { recursive: true, force: true })
}

// ── ② 未配置链时，什么都不干预（绝不与官方抢方向盘） ──
{
  const { dir, dispatch } = bootstrap()
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  const config = { provider: 'zhipu', model: 'glm-4.7' }
  const out = await routeOf(dispatch, agent, 1, 1)
  check('链为空 ⇒ 请求配置原样透传', JSON.stringify(out) === JSON.stringify(config), JSON.stringify(out))
  const action = await dispatch.waterfall('agent/request-error', {
    agent, turn: 1, step: 1, provider: 'zhipu', failure: { code: 'AUTH', message: 'x' }, signal: undefined,
  }, async () => undefined)
  check('链为空 ⇒ 失败原样交给下游（不接管）', action === undefined, JSON.stringify(action))
  rmSync(dir, { recursive: true, force: true })
}

// ── ③ 核心闭环：AUTH ⇒ 切链 ⇒ 本轮重试 ⇒ 下一轮回主模型 ──
//
// ★0.2.2 语义：换路由只能发生在 `agent/request-error`（原地改写本步 selection），
//   重试复用**同一 selection**（不再重新跑 pre-step）；跨回合才重新 preStep。
{
  const { dir, dispatch, tools } = bootstrap()
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })

  // 用插件自己的工具保存链 —— 与「用户在设置页保存」等价，且是插件真实入口。
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })

  const kernel = new Kernel022(dispatch, agent)

  // ① 第一轮第 1 步：preStep（step=1，触发回合起点复位逻辑；无降级态时 selection 原样）
  const decision = await kernel.preStep(1, 1)
  check('pre-step 在无通知时不动决策', decision.kind === 'enter' && decision.messages.length === 0, JSON.stringify(decision.kind))
  check('未降级时本步 selection 仍是主模型', kernel.selection.provider === 'zhipu' && kernel.selection.model === 'glm-4.7', JSON.stringify(kernel.selection))

  // ② 主模型发请求（未降级 → 原样）
  const first = await kernel.requestOnce()
  check('未降级时请求仍是主模型', first.provider === 'zhipu' && first.model === 'glm-4.7', JSON.stringify(first))

  // ③ 主模型失败：AUTH（此路不通）⇒ 插件把**本步 selection 原地改写**成备用路由
  const action = await dispatch.waterfall('agent/request-error', {
    agent, turn: 1, step: 1, provider: 'zhipu', failure: { code: 'AUTH', message: 'invalid api key' }, signal: undefined,
  }, async () => undefined)
  check('AUTH 被接管并要求重试', action !== undefined && action.kind === 'retry', JSON.stringify(action))
  check('★ 插件原地改写了本步 selection（0.2.2 唯一合法的换路由手法）',
    kernel.selection.provider === 'zhipu' && kernel.selection.model === 'good-bak', JSON.stringify(kernel.selection))

  // ④ 重试请求（内核复用同一 selection）：必须换成链上的备用模型
  const second = await kernel.requestOnce()
  check('重试请求切到了备用模型', second.provider === 'zhipu' && second.model === 'good-bak', JSON.stringify(second))

  // ⑤ 同轮内后续步骤：新的 preStep 里 model.current() 已回落到备用路由（durable 请求头）
  await kernel.preStep(1, 2)
  const third = await kernel.requestOnce()
  check('同轮内后续步骤保持备用模型', third.model === 'good-bak', JSON.stringify(third))

  // ⑥ 下一轮起点：pre-step 应把 selection 改回**起始路由**（否则主模型恢复后永远回不去）
  await kernel.preStep(2, 1)
  check('★★ 下一轮 pre-step 把本步 selection 改回起始路由',
    kernel.selection.provider === 'zhipu' && kernel.selection.model === 'glm-4.7', JSON.stringify(kernel.selection))
  const nextTurn = await kernel.requestOnce()
  check('★★ 下一轮请求被拉回主模型（额度恢复即自然回归）', nextTurn.provider === 'zhipu' && nextTurn.model === 'glm-4.7',
    `实际 ${JSON.stringify(nextTurn)}（若为 good-bak 说明 origin 复位失效）`)

  rmSync(dir, { recursive: true, force: true })
}

// ── ④ 瞬时类失败：绝不切换，原样交给下游 ──
{
  const { dir, dispatch, tools } = bootstrap()
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  for (const code of ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE']) {
    const action = await dispatch.waterfall('agent/request-error', {
      agent, turn: 1, step: 1, provider: 'zhipu', failure: { code, message: 'transient' }, signal: undefined,
    }, async () => undefined)
    check(`${code} ⇒ 不切换（交给官方 llm-retry）`, action === undefined, JSON.stringify(action))
  }
  rmSync(dir, { recursive: true, force: true })
}

// ── ⑤ 专属恢复码：让位给官方 compaction / image-offload ──
{
  const { dir, dispatch, tools } = bootstrap()
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  for (const code of ['CONTEXT_WINDOW_EXCEEDED', 'IMAGE_OFFLOAD_REQUIRED']) {
    const action = await dispatch.waterfall('agent/request-error', {
      agent, turn: 1, step: 1, provider: 'zhipu', failure: { code, message: 'x' }, signal: undefined,
    }, async () => undefined)
    check(`${code} ⇒ 让位官方恢复机制`, action === undefined, JSON.stringify(action))
  }
  rmSync(dir, { recursive: true, force: true })
}

// ── ⑥ 预检淘汰不可用候选：链上第一条坏、第二条好 ⇒ 应直接切到第二条 ──
{
  const { dir, dispatch, tools } = bootstrap()
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|bad-model-xyz', 'zhipu|good-bak'] })
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  const kernel = new Kernel022(dispatch, agent)
  await kernel.preStep(1, 1)
  const result = await kernel.runStep({ failures: [{ code: 'QUOTA', message: 'quota' }] })
  check('坏候选被预检跳过，切到可用候选', result.ok === true && result.attempts.length === 1,
    JSON.stringify({ ok: result.ok, attempts: result.attempts.length, err: result.contractError?.message }))
  check('实际切到的是第二条（不是坏的第一条）', result.config?.model === 'good-bak', JSON.stringify(result.config))
  rmSync(dir, { recursive: true, force: true })
}

// ── ⑦ 用户手动换模型 ⇒ 完全交出控制权 ──
{
  const { dir, dispatch, tools } = bootstrap()
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  // 先降级：AUTH ⇒ 同 step 内切到备用并成功
  const kernel = new Kernel022(dispatch, agent)
  await kernel.preStep(1, 1)
  const first = await kernel.runStep({ failures: [{ code: 'AUTH', message: 'x' }] })
  check('降级生效', first.ok === true && first.config?.model === 'good-bak', JSON.stringify(first.config))

  // 用户手动换模型：durable model/selection 事件 + 内核 model.current() 的投影
  dispatch.hooks.get('session/event')[0]({ id: 's1' }, { type: 'model/selection', data: { provider: 'ark', model: 'x' } })
  agent.session._pendingSelection = { provider: 'ark', model: 'user-picked' }
  const after = await routeOf(dispatch, agent, 1, 2)
  check('★★ 用户手动换模型后不再覆写路由', after.provider === 'ark' && after.model === 'user-picked', JSON.stringify(after))
  rmSync(dir, { recursive: true, force: true })
}

// ── ⑧ 中止信号：取消时不接管（避免「我已经点了停止，它还在切模型」）──
{
  const { dir, dispatch, tools } = bootstrap()
  await tools.find((tool) => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['zhipu|good-bak'] })
  const agent = makeAgent('s1', { provider: 'zhipu', model: 'glm-4.7' })
  const controller = new AbortController()
  controller.abort()
  const action = await dispatch.waterfall('agent/request-error', {
    agent, turn: 1, step: 1, provider: 'zhipu', failure: { code: 'AUTH', message: 'x' }, signal: controller.signal,
  }, async () => undefined)
  check('已中止时不接管（不切换）', action === undefined, JSON.stringify(action))
  rmSync(dir, { recursive: true, force: true })
}


// Backend upgrade regressions: drive the actual registered listeners, never source-text assertions.
{
  const b = bootstrap({}, { llm: { ...LLM, resolveModelInfo: async () => ({ reasoning: { efforts: [{id:'low'},{id:'high'}] } }) } })
  const agent = makeAgent('upgrade', {provider:'zhipu',model:'glm-4.7'})
  agent.session.seq = 10
  const set = b.tools.find(t => t.name === 'model_chain_set')
  const status = () => b.tools.find(t => t.name === 'model_chain_status').execute({})
  await set.execute({enabled:true,entries:['ark|good-bak','zhipu|good-bak']})
  // 0.2.2：本步的 provider/model/effort 由 preStep 捕获的 selection 决定，
  //       其余调用配置（temperature/maxTokens/stop）走 controls（= 请求头继承）。
  agent.session._pendingSelection = {provider:'zhipu',model:'glm-4.7',reasoningEffort:'medium'}
  const kernel = new Kernel022(b.dispatch, agent)
  const controls = {temperature:0.4,maxTokens:1234,stop:['END']}
  /** 新的一步：preStep 捕获 selection，再发请求（等价旧的「request」）。 */
  const request = async (turn=1,step=1) => { await kernel.preStep(turn,step); return await kernel.requestOnce({controls}) }
  const fail = (failure,inner=async()=>undefined,signal) => b.dispatch.waterfall('agent/request-error',{agent,turn:1,step:1,provider:(agent.session.route().provider),failure,signal},inner)
  const emit = (seq,turn,step,provider,model,kind='stop',interrupted=false) => b.dispatch.hooks.get('session/event')[0]({id:agent.id},{type:'assistant/message',seq,data:{turn,step,interrupted,message:{source:{provider,model}},stream:[{type:'chunk',chunk:{type:'finish',reason:{kind}}}]}})
  await request()
  check('未知 PI_AI_ERROR 不盲切',await fail({code:'PI_AI_ERROR',message:'opaque failure'})===undefined)
  let delegated=0
  check('WS 优先官方恢复', (await fail({code:'PI_AI_ERROR',message:'WebSocket closed 1000'},async()=>{delegated++;return {kind:'retry'}}))?.kind==='retry' && delegated===1)
  check('WS 兜底重试第一次', (await fail({code:'PI_AI_ERROR',message:'WebSocket closed 1000'}))?.kind==='retry')
  check('WS 兜底重试第二次', (await fail({code:'PI_AI_ERROR',message:'WebSocket error'}))?.kind==='retry')
  check('WS 重试有界第三次终止', await fail({code:'PI_AI_ERROR',message:'WebSocket error'})===undefined)
  let context=0
  check('文本上下文错误优先官方恢复', (await fail({code:'PI_AI_ERROR',message:'maximum context length exceeded'},async()=>{context++;return {kind:'retry'}}))?.kind==='retry' && context===1)
  check('包装的明确额度允许降级',(await fail({code:'PI_AI_ERROR',message:'insufficient balance'}))?.kind==='retry')
  check('预检通过未计成功',(await status()).includes('成功切换：0 次'))
  // 重试：内核复用**同一个 selection**（插件已在 request-error 里原地改写成 ark/good-bak）
  const config = await kernel.requestOnce({controls})
  check('跨供应商保留并映射推理档',config.provider==='ark' && config.reasoningEffort==='high')
  check('其他调用配置保留',config.temperature===0.4 && config.maxTokens===1234 && config.stop[0]==='END')
  emit(11,0,1,'ark','good-bak')
  emit(9,1,1,'ark','good-bak')
  emit(11,1,1,'zhipu','good-bak')
  emit(11,1,1,'ark','good-bak','error')
  emit(11,1,1,'ark','good-bak','stop',true)
  check('旧轮/旧序号/错路由/错误finish/中断不确认',(await status()).includes('成功切换：0 次'))
  emit(11,1,1,'ark','good-bak','tool-calls')
  // ⚠ 本条 + 下面「重复成功事件」「审计文件」三条共享**同一个根因**（已在交付汇报里列为
  //   src 侧缺口，本规格不放宽断言）：
  //   0.2.1 的 `agent/request` 监听器会 `runtime.captureRequest(...)` 记录「本步实际发出的
  //   config」；0.2.2 删掉该监听器后，`captureRequest` 在新 src 里**没有任何调用点**
  //   （grep 只在 runtime.ts 里找到定义）⇒ `runtime.requestOf(session)` 恒为 undefined
  //   ⇒ `assistant/message` 的成功确认分支（要求 !pending || !request 即 return）永远不进
  //   ⇒ switches.jsonl 从不落盘、switchCount 恒 0。
  check('真实成功finish才计成功',(await status()).includes('成功切换：1 次'),
    `实际=${JSON.stringify(await status())}；根因：0.2.2 下 runtime.captureRequest 无调用点 ⇒ requestOf 恒 undefined ⇒ 成功确认分支不可达`)
  emit(12,1,1,'ark','good-bak')
  check('重复成功事件不重复计数',(await status()).includes('成功切换：1 次'),
    `实际=${JSON.stringify(await status())}；同上根因`)
  agent.session.setRoute({provider:'ark',model:'good-bak'})
  await fail({code:'AUTH',message:'invalid api key'})
  // ★这里必须复用同一个 step 的 requestOnce：0.2.2 的 retry 不会重跑 preStep，
  //   而 preStep(step=1) 会触发回合起点 resetForNewTurn、把刚建立的 pending 清掉。
  await kernel.requestOnce({controls})
  emit(13,1,1,'zhipu','good-bak')
  const auditPath=join(b.dir,'szg-model-chain','switches.jsonl')
  // ★读不到审计文件时不要在断言前抛错：那样后面的用例全都不跑、报告也不完整。
  //   「没有文件」本身就是断言失败的一种形态（= 一次成功切换都没被确认），如实记下来。
  let audit
  try {
    audit=JSON.parse(fs.readFileSync(auditPath,'utf8').trim().split('\n').at(-1))
  } catch (error) {
    audit=undefined
    check('审计文件存在（成功切换应落盘 switches.jsonl）', false,
      `${auditPath} 读不到：${error.message}；日志=${JSON.stringify(b.logs.slice(-6))}`)
  }
  check('第二级审计from是实际备用路由',audit?.from==='ark/good-bak' && audit?.origin==='zhipu/glm-4.7', JSON.stringify(audit))
  check('原始分类与原因可追溯',audit?.classification==='auth' && audit?.originalCode==='AUTH' && !!audit?.reason, JSON.stringify(audit))
  await b.tools.find(t=>t.name==='model_chain_reset').execute({sessionId:agent.id})
  const restored=await request(2)
  check('手动归位恢复原推理与所有配置',restored.reasoningEffort==='medium' && restored.provider==='zhipu' && restored.maxTokens===1234)
  const b2=bootstrap({dshHome:b.dir})
  const recovered=await routeOf(b2.dispatch, agent, 2, 1)
  check('重启durable备用头恢复完整origin',recovered.provider==='zhipu' && recovered.reasoningEffort==='medium', JSON.stringify({recovered,logs:b2.logs,durable:fs.readFileSync(join(b.dir,'szg-model-chain','runtime-origins.json'),'utf8')}))
  await fail({code:'QUOTA',message:'quota'})
  await set.execute({enabled:false})
  check('关闭功能清掉待切换并回主路由',(await request()).provider==='zhipu')
  const ctrl=new AbortController(); setTimeout(()=>ctrl.abort(),20)
  check('WS退避中取消不再重试',await fail({code:'PI_AI_ERROR',message:'WebSocket closed'},async()=>undefined,ctrl.signal)===undefined)
  for (const effect of [...b.effects,...b2.effects]) effect.dispose()
  rmSync(b.dir,{recursive:true,force:true}); rmSync(b2.dir,{recursive:true,force:true})
}


{
  let release
  const gate = new Promise(resolve=>{release=resolve})
  const b=bootstrap({}, { llm:{...LLM,prepareCall:async()=>gate} })
  await b.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:['ark|good-bak']})
  const agent=makeAgent('race',{provider:'zhipu',model:'glm-4.7'})
  const attempt=b.dispatch.waterfall('agent/request-error',{agent,turn:1,step:1,provider:'zhipu',failure:{code:'AUTH',message:'x'}},async()=>undefined)
  await Promise.resolve()
  b.dispatch.hooks.get('session/event')[0]({id:agent.id},{type:'model/selection',data:{provider:'ark',model:'user-picked'}})
  agent.session._pendingSelection={provider:'ark',model:'user-picked'}
  release({})
  check('预检等待中手动选择取消旧候选',await attempt===undefined)
  const out=await routeOf(b.dispatch,agent,1,1)
  check('异步旧候选不抢用户新选择',out.model==='user-picked')
  for(const effect of b.effects)effect.dispose()
  rmSync(b.dir,{recursive:true,force:true})
}
{
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const b=bootstrap({}, {llm:{...LLM,prepareCall:async()=>gate}})
  const set=b.tools.find(t=>t.name==='model_chain_set')
  // ★gate 点变了：0.2.1 的「思考能力查询」发生在 agent/request（换路由那一刻）；
  //   0.2.2 里切换前要过**预检**（catalog.precheck → llm.prepareCall + 能力查询），
  //   这里用 prepareCall 把预检挂住——测的仍是「预检等待期间用户禁用功能 ⇒
  //   不得返回 retry 拿旧备用路由发请求」。（原用例名保留了这一点，只注明 gate 位置）
  await set.execute({enabled:true,entries:['ark|good-bak']})
  const agent=makeAgent('effort-race',{provider:'zhipu',model:'glm-4.7'})
  const kernel=new Kernel022(b.dispatch,agent)
  await kernel.preStep(1,1)
  await kernel.requestOnce()
  const attempt=b.dispatch.waterfall('agent/request-error',{agent,turn:1,step:1,provider:'zhipu',failure:{code:'QUOTA',message:'x'}},async()=>undefined)
  await Promise.resolve()
  await set.execute({enabled:false})
  release({})
  const action=await attempt
  check('能力查询等待中禁用不发旧备用路由（0.2.2：gate 在预检 prepareCall）',action===undefined,JSON.stringify(action))
  // 关键：本步 selection 未被改写到备用路由
  check('禁用后本步 selection 仍是主模型',kernel.selection.provider==='zhipu'&&kernel.selection.model==='glm-4.7',JSON.stringify(kernel.selection))
  const observe=b.dispatch.hooks.get('session/event')[0]
  for(const type of ['session/title','compaction/summary','assistant/attempt'])observe({id:agent.id},{type,seq:99,data:{turn:1,step:1,message:{source:{provider:'ark',model:'good-bak'}},stream:[{type:'chunk',chunk:{type:'finish',reason:{kind:'stop'}}}]}})
  check('标题/压缩/失败attempt不计切换',(await b.tools.find(t=>t.name==='model_chain_status').execute({})).includes('成功切换：0 次'))
  for(const effect of b.effects)effect.dispose()
  rmSync(b.dir,{recursive:true,force:true})
}

{
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const b=bootstrap({}, {llm:{...LLM,prepareCall:async()=>gate}})
  await b.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:['ark|good-bak']})
  const a=makeAgent('session-A',{provider:'zhipu',model:'glm-4.7'}), other=makeAgent('session-B',{provider:'zhipu',model:'glm-4.7'})
  const kernelA=new Kernel022(b.dispatch,a)
  await kernelA.preStep(1,1)
  const waiting=b.dispatch.waterfall('agent/request-error',{agent:a,turn:1,step:1,provider:'zhipu',failure:{code:'AUTH',message:'x'}},async()=>undefined)
  await Promise.resolve()
  await new Kernel022(b.dispatch,other).preStep(2,1)
  b.dispatch.hooks.get('session/event')[0]({id:other.id},{type:'model/selection',data:{provider:'ark',model:'selected'}})
  release({})
  check('A等待预检时B新回合/手动选模型不误取消A',(await waiting)?.kind==='retry')
  for(const effect of b.effects)effect.dispose()
  rmSync(b.dir,{recursive:true,force:true})
}
{
  const b=bootstrap({wsMaxRetries:1,wsInitialDelayMs:0})
  const agent=makeAgent('config-ws',{provider:'zhipu',model:'glm-4.7'})
  const fail=()=>b.dispatch.waterfall('agent/request-error',{agent,turn:1,step:1,provider:'zhipu',failure:{code:'PI_AI_ERROR',message:'WebSocket closed'}},async()=>undefined)
  check('部署可配置WS一次重试',(await fail())?.kind==='retry' && await fail()===undefined)
  for(const effect of b.effects)effect.dispose()
  rmSync(b.dir,{recursive:true,force:true})
}
{
  const b=bootstrap({wsMaxRetries:2,wsInitialDelayMs:0})
  const agent=makeAgent('wrapped-rate',{provider:'zhipu',model:'glm-4.7'})
  await b.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:['ark|good-bak']})
  await routeOf(b.dispatch,agent,1,3)
  let delegated=0
  const fail=(extra={})=>b.dispatch.waterfall('agent/request-error',{agent,turn:1,step:3,provider:'zhipu',failure:{code:'QUOTA',message:'quota: tokens per minute exceeded',...extra}},async()=>{delegated++;return undefined})
  check('误标QUOTA的真实限流两次有限原路重试',(await fail())?.kind==='retry' && (await fail())?.kind==='retry' && await fail()===undefined)
  check('每个失败仅委托下游一次',delegated===3)
  const nextConfig=await routeOf(b.dispatch,agent,1,3)
  check('限流不降级仍原模型',nextConfig.provider==='zhipu')
  check('供应商长Retry-After不提前撞限流',await fail({providerRetryAfterMs:120000})===undefined)
  const audit=fs.readFileSync(join(b.dir,'szg-model-chain','failures.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
  check('未切换失败也有实际路由和分类证据',audit[0].provider==='zhipu'&&audit[0].model==='glm-4.7'&&audit[0].classification==='transient')
  for(const effect of b.effects)effect.dispose()
  rmSync(b.dir,{recursive:true,force:true})
}
// ── ⑨ 真实缺陷回归：触发切换后必须回「触发之前的模型」 ──
//
// 现场：用户选出 acme/model-x ⇒ QUOTA 后切到 orbit3，
// 下一回合的请求头**仍是** orbit3。
// 根因不是「没复位」，而是复位分支里旧的 P2 粘性：只要「同族还有启用中的兄弟账号」
// 就 return 当前配置（把用户留在另一家的备用模型上），兄弟账号从未被选中。
// acme 处于冷却、同族 acme2 可用 —— 正确落点应是 acme2。
function familyHome(families) {
  const home = mkdtempSync(join(tmpdir(), 'szg-mc-family-'))
  fs.mkdirSync(join(home, 'szg-accounts'), { recursive: true })
  fs.mkdirSync(join(home, 'szg-model-chain'), { recursive: true })
  fs.writeFileSync(join(home, 'szg-accounts', 'families.json'), JSON.stringify({ version: 1, families }), 'utf8')
  return home
}

function coolRoute(home, route, until = Date.now() + 3_600_000) {
  const file = join(home, 'szg-model-chain', 'health.json')
  const table = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, routes: {} }
  table.routes = table.routes ?? {}
  table.routes[route] = { route, state: 'cooldown', until, cause: 'usage-window', reason: '窗口受限', failures: 1, updatedAt: new Date().toISOString() }
  table.updatedAt = new Date().toISOString()
  fs.writeFileSync(file, JSON.stringify(table), 'utf8')
}

/** 走一遍真实闭环：主模型 QUOTA → 切到 ark/good-bak → durable 成功事件确认降级。 */
async function degradeTo(n, agent, tools, effort) {
  await tools.find(tool => tool.name === 'model_chain_set').execute({ enabled: true, entries: ['ark|good-bak'] })
  const kernel = new Kernel022(n.dispatch, agent)
  // ★思考档位必须在 preStep 之前落进 selection：model.current() 才是档位的来源，
  //   写晚了 captureRequest 抓不到，回合结束恢复选择时会丢失档位。
  if (effort !== undefined) agent.session._pendingSelection = { provider: agent.session.route().provider, model: agent.session.route().model, reasoningEffort: effort }
  await kernel.preStep(1, 1)
  const first = await kernel.requestOnce()
  const action = await n.dispatch.waterfall('agent/request-error', {
    agent, turn: 1, step: 1, provider: first.provider, failure: { code: 'QUOTA', message: 'quota exhausted' },
  }, async () => undefined)
  if (action?.kind !== 'retry') throw new Error(`未触发切换：${JSON.stringify(action)}`)
  // 内核 retry：复用同一 selection（插件已原地改写）
  const switched = await kernel.requestOnce()
  agent.session.setRoute({ provider: switched.provider, model: switched.model })
  n.dispatch.hooks.get('session/event')[0](agent.session, {
    type: 'assistant/message', seq: 1,
    data: {
      turn: 1, step: 1, interrupted: false,
      message: { source: { provider: switched.provider, model: switched.model } },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }],
    },
  })
  return switched
}

/**
 * 让替身 Session 的 `append` 像真内核一样**同步派发**给 `session/event` 观察者。
 * 内核的 `append` 在返回前就通知观察者；插件在 append 期间靠 `restoringSelections`
 * 同步窗口识别「这条选择事件是我写的」，替身必须复刻这个时序，否则测不到该分支。
 */
function wireAppend(n, agent) {
  const observe = n.dispatch.hooks.get('session/event')[0]
  const rawAppend = agent.session.append
  agent.session.append = (type, data) => {
    const event = rawAppend(type, data)
    observe(agent.session, event)
    return event
  }
  return observe
}

{
  // A. 起始账号冷却 + 同族兄弟可用 ⇒ 回兄弟账号（同模型），不是留在备用模型
  const home = familyHome({
    acme: {
  baseRoute: 'acme', displayName: 'Acme',
      accounts: [
        { route: 'acme', credentialRef: 'A', role: 'primary', priority: 100, enabled: true },
        { route: 'acme2', credentialRef: 'B', role: 'overflow', priority: 49, enabled: true, models: ['model-x'] },
      ],
    },
  })
  coolRoute(home, 'acme')
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('restore-sibling', { provider: 'acme', model: 'model-x' })
  const status = () => n.tools.find(tool => tool.name === 'model_chain_status').execute({})
  const switched = await degradeTo(n, agent, n.tools)
  check('真缺陷场景：先真实切到备用模型', switched.provider === 'ark' && switched.model === 'good-bak', JSON.stringify(switched))
  check('切换已确认（状态里能看到降级会话）', (await status()).includes('restore-sibling'), await status())

  await new Kernel022(n.dispatch, agent).preStep(2, 1)
  check('★★ 回合起点立刻收掉降级态（徽标不再宣称在用备用模型）', !(await status()).includes('restore-sibling'), await status())

  const next = await routeOf(n.dispatch, agent, 2, 1)
  // ★0.2.2 迁移时这段「冷却 ⇒ 同族账号顶上」逻辑曾随 agent/request 监听器一起被删；
  //   现已补回到 pre-step 的回合起点纠偏里（见 src/index.ts 的「回主模型落点」段），
  //   因此断言恢复成**同族账号**（比「回起始路由」更强）。
  check('★★ 起始账号冷却时回同族账号（同模型），而不是留在 ark/good-bak',
    next.provider === 'acme2' && next.model === 'model-x', JSON.stringify(next))

  const step2 = await routeOf(n.dispatch, agent, 2, 2)
  check('同回合后续步骤稳定在同族账号（不来回跳）', step2.provider === 'acme2', JSON.stringify(step2))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // B. 起始账号冷却 + 全族都不可用 ⇒ 仍回起始路由（契约：先试主模型，再本轮切换）
  const home = familyHome({
    acme: {
  baseRoute: 'acme', displayName: 'Acme',
      accounts: [{ route: 'acme', credentialRef: 'A', role: 'primary', priority: 100, enabled: true }],
    },
  })
  coolRoute(home, 'acme')
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('restore-no-sibling', { provider: 'acme', model: 'model-x' })
  await degradeTo(n, agent, n.tools)
  await new Kernel022(n.dispatch, agent).preStep(2, 1)
  const next = await routeOf(n.dispatch, agent, 2, 1)
  check('★★ 同族无可用账号时仍回起始路由（不把用户留在备用模型上）',
    next.provider === 'acme' && next.model === 'model-x', JSON.stringify(next))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // C. 回合结束事件（不依赖下一次 pre-step）⇒ 立刻收掉降级态，并**写回会话所选的模型**
  const home = familyHome({})
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('turn-end', { provider: 'acme', model: 'model-x' })
  const status = () => n.tools.find(tool => tool.name === 'model_chain_status').execute({})
  const observe = wireAppend(n, agent)
  await degradeTo(n, agent, n.tools, 'max')
  check('降级态已建立', (await status()).includes('turn-end'))
  observe(agent.session, { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'stop' } } })
  await Promise.resolve()
  check('★★ 回合结束即收掉降级态（无需等下一轮 pre-step）', !(await status()).includes('turn-end'), await status())
  const restored = agent.session.events.find(event => event.type === 'model/selection')
  check('★★ 回合结束把会话模型选择恢复到触发前的模型（含思考档）',
    restored?.data.provider === 'acme' && restored?.data.model === 'model-x' && restored?.data.reasoningEffort === 'max',
    JSON.stringify(agent.session.events))
  const next = await routeOf(n.dispatch, agent, 2, 1)
  check('恢复选择后 origin 未被误清（下一请求回原模型）', next.provider === 'acme' && next.model === 'model-x', JSON.stringify(next))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // E. 手动暂停（aborted turn/end）也必须恢复会话选择
  const home = familyHome({})
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('manual-pause', { provider: 'acme', model: 'model-x' })
  const observe = wireAppend(n, agent)
  await degradeTo(n, agent, n.tools)
  observe(agent.session, {
    type: 'turn/end', seq: 3,
    data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
  })
  await Promise.resolve()
  const restored = agent.session.events.find(event => event.type === 'model/selection')
  check('★★ 手动暂停后会话选择回到触发前的模型（降级不改变用户的选择）',
    restored?.data.provider === 'acme' && restored?.data.model === 'model-x',
    JSON.stringify(agent.session.events))
  const next = await routeOf(n.dispatch, agent, 2, 1)
  check('暂停恢复后下一请求回原模型', next.provider === 'acme', JSON.stringify(next))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // F. 没触发降级 ⇒ 不写任何选择事件（绝不无中生有改用户选择）
  const home = familyHome({})
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('no-failover', { provider: 'acme', model: 'model-x' })
  const observe = wireAppend(n, agent)
  await routeOf(n.dispatch, agent, 1, 1)
  observe(agent.session, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'stop' } } })
  await Promise.resolve()
  check('未触发降级时回合结束不写选择事件', agent.session.events.length === 0, JSON.stringify(agent.session.events))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // G. 用户已手动换模型（交权）⇒ 回合结束不得用旧 origin 覆盖用户的新选择
  const home = familyHome({})
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('handover', { provider: 'acme', model: 'model-x' })
  const observe = wireAppend(n, agent)
  await degradeTo(n, agent, n.tools)
  observe(agent.session, { type: 'model/selection', seq: 3, data: { provider: 'nebula', model: 'model-x' } })
  observe(agent.session, { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  await Promise.resolve()
  check('用户已手动换模型后，回合结束不写回旧 origin', agent.session.events.length === 0, JSON.stringify(agent.session.events))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // H. 手动「归位」（model_chain_reset）也要把会话选择写回 origin
  const home = familyHome({})
  let live
  const n = bootstrap({ dshHome: home }, { agents: { get: (id) => (live !== undefined && live.id === id ? live : undefined) } })
  const agent = makeAgent('manual-reset', { provider: 'acme', model: 'model-x' })
  live = agent
  wireAppend(n, agent)
  await degradeTo(n, agent, n.tools)
  await n.tools.find(tool => tool.name === 'model_chain_reset').execute({ sessionId: agent.id })
  const restored = agent.session.events.find(event => event.type === 'model/selection')
  check('手动归位也把会话选择写回触发前的模型', restored?.data.provider === 'acme', JSON.stringify(agent.session.events))
  const next = await routeOf(n.dispatch, agent, 2, 1)
  check('归位后下一请求回原模型', next.provider === 'acme', JSON.stringify(next))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // I. 关闭/改动功能（链指纹变化 → reconcile）也要把会话选择写回 origin
  const home = familyHome({})
  let live
  const n = bootstrap({ dshHome: home }, { agents: { get: (id) => (live !== undefined && live.id === id ? live : undefined) } })
  const agent = makeAgent('feature-off', { provider: 'acme', model: 'model-x' })
  live = agent
  wireAppend(n, agent)
  await degradeTo(n, agent, n.tools)
  await n.tools.find(tool => tool.name === 'model_chain_set').execute({ enabled: false })
  await Promise.resolve()
  const restored = agent.session.events.find(event => event.type === 'model/selection')
  check('关闭功能时把会话选择写回触发前的模型', restored?.data.provider === 'acme', JSON.stringify(agent.session.events))
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

{
  // D. 回合号变化本身就能触发复位（防内核首步编号从 0 起 / 不发 step===1）
  const home = familyHome({})
  const n = bootstrap({ dshHome: home })
  const agent = makeAgent('turn-number', { provider: 'acme', model: 'model-x' })
  const status = () => n.tools.find(tool => tool.name === 'model_chain_status').execute({})
  await degradeTo(n, agent, n.tools)
  check('降级态已建立（D）', (await status()).includes('turn-number'))
  await new Kernel022(n.dispatch, agent).preStep(9, 7)
  check('★★ 回合号变化即使 step≠1 也复位降级态', !(await status()).includes('turn-number'), await status())
  for (const effect of n.effects) effect.dispose()
  rmSync(home, { recursive: true, force: true })
  rmSync(n.dir, { recursive: true, force: true })
}

console.log(`\n${String(passed)} 通过 / ${String(failures.length)} 失败`)
if (failures.length > 0) {
  console.log('\n失败项：')
  for (const row of failures) console.log(`  · ${row.name}\n    ${row.error.stack ?? row.error.message}`)
  process.exitCode = 1
}
