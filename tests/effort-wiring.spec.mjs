/**
 * 思考档位接线（0.2.2 语义）。
 *
 * ★迁移说明：本规格原来用 `hooks['agent/request']` 观察「切换后实际发出的配置」。
 *   0.2.2 起插件不再监听该事件（在内核里改 provider/model/effort 会被硬校验拒绝），
 *   唯一合法的换路由手法是 `agent/pre-step` 捕获 selection + `agent/request-error`
 *   原地改写它。所以这里改用与 `contract-022.spec.mjs` 同语义的迷你内核 `Kernel022`：
 *   捕获 selection → 发请求（含两条硬校验）→ retry 复用同一 selection。
 *
 * 跑法：`node tests/with-hooks.mjs tests/effort-wiring.spec.mjs`
 */

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {apply} from '../src/index.ts'

/** 深冻结（复刻 `@deepseek-ai/dsh-util-values` 的 deepFreeze，用于 seedConfig）。 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

/**
 * 0.2.2 迷你内核（与 `contract-022.spec.mjs` 的 `Kernel022` 同语义，只保留本规格要用的部分）。
 *
 * ① `preStep` 捕获 selection（每次新对象）并交给 `agent/pre-step` waterfall；
 * ② `requestOnce` 用 `{...controls, ...selection}` 的深冻结克隆作 `agent/request` 的 seed；
 * ③ `agent/request` 返回值与 selection 不一致 → 抛官方同文的硬校验错；
 * ④ 请求成功才把 config 落进 durable 请求头（下一次 `model.current()` 据此回落）。
 */
class Kernel022 {
  constructor(dispatch, agent) {
    this.dispatch = dispatch
    this.agent = agent
    this.selection = undefined
    this.decision = undefined
  }

  /** 复刻 `AgentModel.current()`：pending > lastUsed（request/header）> options；每次返回新对象。 */
  modelCurrent() {
    const route = this.agent.session.route()
    const header = this.agent.session.requestHeader()?.config ?? {}
    const pending = this.agent.session._pendingSelection
    // ★request/header 里带着**完整** config（含 reasoningEffort）：0.2.2 的
    //   `modelSelection` 投影里 `lastUsed` 就是由 request/header 折叠出来的 selection，
    //   所以「上一发用了什么档位」会自然成为下一次 `model.current()` 的一部分。
    const base = pending ?? {
      provider: route.provider,
      model: route.model,
      ...header.reasoningEffort === undefined ? {} : { reasoningEffort: header.reasoningEffort },
    }
    return {
      provider: base.provider,
      model: base.model,
      ...base.reasoningEffort === undefined ? {} : { reasoningEffort: base.reasoningEffort },
    }
  }

  /** 复刻 `preStep()`：捕获 selection → 跑 `agent/pre-step` waterfall。 */
  async preStep(turn, step) {
    const selection = this.modelCurrent()
    this.selection = selection
    const decision = await this.dispatch.waterfall('agent/pre-step', {
      agent: this.agent, messages: [], turn, step, signal: undefined, modelSelection: selection,
    }, async () => ({ kind: 'enter', messages: [] }))
    this.decision = { ...decision, selection, turn, step }
    return this.decision
  }

  /** 复刻一次「准备请求 + 发请求」：seed 来自本步 selection，硬校验照官方抄。 */
  async requestOnce() {
    if (this.decision === undefined) throw new Error('内核替身：requestOnce 之前必须先 preStep')
    const selection = this.selection
    const header = this.agent.session.requestHeader()?.config ?? {}
    const { provider: _p, model: _m, reasoningEffort: _e, ...controls } = header
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
    const proposed = await this.dispatch.waterfall('agent/request', {
      agent: this.agent, turn: this.decision.turn, step: this.decision.step, signal: undefined,
    }, async () => seedConfig)
    if (proposed.provider !== selection.provider || proposed.model !== selection.model) {
      throw new Error(`agent "${this.agent.id}": agent/request proposed "${proposed.provider}/${proposed.model}" after step preparation fixed "${selection.provider}/${selection.model}"; use agent.model.select() before step preparation`)
    }
    if (proposed.reasoningEffort !== selection.reasoningEffort) {
      throw new Error(`agent "${this.agent.id}": agent/request proposed reasoning effort "${proposed.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${selection.reasoningEffort ?? 'adapter default'}"; use agent.model.select() before step preparation`)
    }
    this.agent.session.setHeader({ ...proposed })
    return proposed
  }
}

/** 造 Agent 替身（0.2.2：请求头携带完整 config，且 `model.current()` 每次给新对象）。 */
function makeAgent(id, route) {
  let header = { ...route }
  const session = {
    id,
    seq: 0,
    events: [],
    requestHeader: () => ({ config: { ...header } }),
    setHeader: (config) => { header = { ...config } },
    route: () => ({ provider: header.provider, model: header.model }),
    append: () => ({ seq: 0, type: 'noop', data: {} }),
  }
  return { id, session }
}

function setup(){
  const home=mkdtempSync(join(tmpdir(),'effort-'))
  const dispatch={hooks:new Map(),on(e,h,o={}){const l=this.hooks.get(e)??[];if(o.prepend===true)l.unshift(h);else l.push(h);this.hooks.set(e,l);return()=>{}},async waterfall(e,p,inner){const l=[...(this.hooks.get(e)??[])];const run=async i=>{const h=l[i];return h===undefined?await inner():await h(p,()=>run(i+1))};return await run(0)}}
  const tools=[],dispose=[];let handler
  const llm={listProviders:()=>[],prepareCall:async()=>({}),resolveModelInfo:async()=>({reasoning:{efforts:[{id:'off'},{id:'custom'},{id:'high'}]}})}
  const services={llm,webServer:{register:r=>{handler=r.handler;return()=>{}}},connection:{requestRejection:()=>undefined}}
  const ctx={get:k=>services[k],tools:{register:t=>tools.push(t)},on:(e,f)=>dispatch.on(e,f),effect:f=>dispose.push(f()),inject:(d,f)=>f(ctx),logger:{info(){},warn(){},error(){}}}
  apply(ctx,{enabled:true,dshHome:home})
  return{hooks:Object.fromEntries(dispatch.hooks),dispatch,tools,llm,agent:(id,route)=>makeAgent(id,route),handler:()=>handler,close:()=>{dispose.forEach(f=>f?.());rmSync(home,{recursive:true,force:true})}}
}

for(const main of ['high',undefined]) test('continuous requests and origin restoration '+main,async()=>{
  const s=setup()
  try{
    await s.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:[{provider:'b',model:'m',reasoningEffort:'off'}]})
    const original={provider:'a',model:'main',...(main?{reasoningEffort:main}:{})}
    const agent=s.agent('s',original)
    const kernel=new Kernel022(s.dispatch,agent)
    // 第 1 步：主模型 a/main 发一次（未降级）
    await kernel.preStep(1,1)
    const first=await kernel.requestOnce()
    assert.deepEqual({provider:first.provider,model:first.model}, {provider:'a',model:'main'})
    // AUTH ⇒ 插件把**本步 selection** 原地改写成 b/m（思考档 off），并返回 retry
    assert.equal((await s.dispatch.waterfall('agent/request-error',{agent,provider:'a',turn:1,step:1,failure:{code:'AUTH'}},async()=>null)).kind,'retry')
    // 重试：同一 selection ⇒ 实际发出 b/m + effort off
    for(let step=1;step<=3;step++){
      const config=step===1?await kernel.requestOnce():await(async()=>{await kernel.preStep(1,step);return await kernel.requestOnce()})()
      assert.equal(config.reasoningEffort,'off')
      assert.equal(config.provider,'b')
    }
    // 下一回合起点：pre-step 把 selection 改回 origin（含原思考档）⇒ 请求回到 original
    await kernel.preStep(2,1)
    const restored=await kernel.requestOnce()
    assert.deepEqual({provider:restored.provider,model:restored.model,...(restored.reasoningEffort===undefined?{}:{reasoningEffort:restored.reasoningEffort})}, original)
  }finally{s.close()}
})

test('capabilities endpoint exposes official efforts',async()=>{
  const s=setup()
  try{
    let result
    await s.handler()({url:'/szg-model-chain/capabilities?provider=b&model=m',method:'GET',headers:{}},{writeHead(){},end:t=>result=JSON.parse(t)})
    assert.equal(result.ok,true)
    assert.deepEqual(result.efforts.map(x=>x.id),['off','custom','high'])
  }finally{s.close()}
})

test('save unsupported explicit fails without writing',async()=>{
  const s=setup()
  try{
    await assert.rejects(s.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:[{provider:'b',model:'m',reasoningEffort:'unsupported'}]}),/思考/)
  }finally{s.close()}
})

// ★[0.2.2 语义已不适用] 原断言（0.2.1）：「能力查询失败 ⇒ agent/request 抛错 /capability/，
//   绝不能让请求带着旧备用路由发出去」。
//   0.2.2 的实现把能力查询挪到了**切换预检**里（request-error → catalog.precheck）：
//   查不到能力 ⇒ 预检判候选不可用 ⇒ **整条链跳过**，如实失败（不返回 retry），
//   selection 一个字段都没被改写。所以「带着旧备用路由发出去」这个风险面已经消失，
//   原来的「必须抛错阻断」也就没有存在意义（阻断与不切换是同一个结果）。
//   这里断言的是**新语义**：能力判不了就不切、不返回 retry、本步 selection 原样。
test('capability failure cannot send old route with pending fallback [0.2.2 语义已不适用]',async()=>{
  const s=setup()
  try{
    await s.tools.find(t=>t.name==='model_chain_set').execute({enabled:true,entries:[{provider:'b',model:'m',reasoningEffort:'off'}]})
    const agent=s.agent('s',{provider:'a',model:'main'})
    const kernel=new Kernel022(s.dispatch,agent)
    await kernel.preStep(1,1)
    await kernel.requestOnce()
    s.llm.resolveModelInfo=async()=>{throw new Error('capability unavailable')}
    const action=await s.dispatch.waterfall('agent/request-error',{agent,provider:'a',turn:1,step:1,failure:{code:'AUTH'}},async()=>null)
    assert.equal(action,null)
    // 关键：本步 selection 没有被改写 ⇒ 重试不可能带着别的路由发出去
    assert.equal(kernel.selection.provider,'a')
    assert.equal(kernel.selection.model,'main')
    const config=await kernel.requestOnce()
    assert.equal(config.provider,'a')
    assert.equal(config.model,'main')
  }finally{s.close()}
})

test('disable remains available during capability outage',async()=>{
  const s=setup()
  try{
    const tool=s.tools.find(t=>t.name==='model_chain_set')
    await tool.execute({enabled:true,entries:[{provider:'b',model:'m',reasoningEffort:'off'}]})
    s.llm.resolveModelInfo=async()=>{throw new Error('offline')}
    await assert.doesNotReject(tool.execute({enabled:false}))
  }finally{s.close()}
})

test('tool schema supports structured entries',()=>{
  const s=setup()
  try{
    const t=s.tools.find(t=>t.name==='model_chain_set')
    assert.ok(t.parameters.properties.entries.items.oneOf)
  }finally{s.close()}
})
