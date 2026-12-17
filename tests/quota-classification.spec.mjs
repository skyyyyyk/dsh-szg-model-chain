import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyFailure, failureEvidence, redactFailureText } from '../src/chain.ts'
const wrapped = (status, error, extra={}) => ({code:'PI_AI_ERROR',status,message:status+': '+JSON.stringify({error,...extra})})
const samples = [
 ['incident actual Codex close',{code:'PI_AI_ERROR',message:'WebSocket closed 1000'},'transient',false],
  ['incident actual stream error',{code:'PI_AI_ERROR',message:'Stream error occurred'},'transient',false],
 ['incident actual backup quota',{code:'QUOTA',message:'402: '+JSON.stringify({code:'insufficient_balance',message:'Coding Plan quota is exhausted and wallet balance is insufficient',details:{coding_plan_exhausted:true}})},'quota',true],
 ['429 billing',wrapped(429,{code:'insufficient_quota',message:'quota exceeded'}),'quota',true],
 ['429 credit',wrapped(429,{code:'credit_balance_exhausted',message:'blocked'}),'quota',true],
 ['429 organization spend',wrapped(429,{code:'organization_spend_limit_exceeded',message:'blocked'}),'quota',true],
 ['429 project spend',wrapped(429,{code:'project_spend_limit_exceeded',message:'blocked'}),'quota',true],
 ['429 organization usage',wrapped(429,{code:'organization_usage_limit_exceeded',message:'blocked'}),'quota',true],
 ['429 requests',wrapped(429,{code:'rate_limit_exceeded',message:'requests too quickly'}),'transient',false],
 ['429 ambiguous',{code:'HTTP_429',message:'rejected'},'transient',false],
 ['adapter wrongly quota TPM',{code:'QUOTA',message:'quota: tokens per minute exceeded'},'transient',false],
 ['nested rate beats quota adapter',{code:'QUOTA',message:JSON.stringify({error:{code:'rate_limit_exceeded',message:'rate limit reached'}})},'transient',false],
 ['503 overload',wrapped(503,{code:'server_is_overloaded',message:'try later'}),'transient',false],
 ['503 quoted quota',wrapped(503,{message:'overloaded'},{context:{old_error:'insufficient_quota quota exceeded'}}),'transient',false],
 ['context nested beats quota adapter',wrapped(400,{code:'context_length_exceeded',message:'too long'}),'context',false],
 ['quota context field is not context failure',wrapped(402,{code:'insufficient_balance',message:'balance exhausted'},{context:'context window exceeded'}),'quota',true],
 ['unknown JSON context not evidence',wrapped(400,{code:'bad_json',message:'malformed'},{context:'quota exceeded'}),'unknown',false],
 ['unknown nested context-only',wrapped(400,{code:'bad_json',context:'quota exceeded'}),'unknown',false],
 ['token request too long',{code:'CONTEXT_WINDOW_EXCEEDED',message:'quota'},'context',false],
 ['unsupported reasoning',wrapped(400,{message:'unsupported reasoning effort max'}),'route',true],
 ['unsupported role',wrapped(400,{message:'developer role is not supported'}),'route',true],
 ['401 auth',wrapped(401,{message:'no credentials'}),'auth',true],
 ['usage window Codex',{code:'PI_AI_ERROR',message:'Codex error: The usage limit has been reached'},'usage-window',true],
 ['weekly window',{code:'PI_AI_ERROR',message:'weekly usage limit reached'},'usage-window',true],
 ['aborted',{code:'ABORTED',message:'insufficient quota'},'abort',false],
  // 裸传输层「aborted」：pi-ai 把 undici 的中止散文原样塞进
 // errorMessage，code 兜底成 PI_AI_ERROR ⇒ 旧逻辑判 unknown ⇒ terminal() 零重试打死整轮。
 ['bare transport abort',{code:'PI_AI_ERROR',message:'aborted'},'transient',false],
 ['undici abort prose',{code:'PI_AI_ERROR',message:'The operation was aborted'},'transient',false],
 ['request was aborted prose',{code:'PI_AI_ERROR',message:'Request was aborted.'},'transient',false],
 // 两条边界：4xx 闸门（确定性请求侧错误不许改判瞬时）+ 整体匹配（不许吃掉真额度证据）。
 ['bare abort with 4xx stays terminal',{code:'PI_AI_ERROR',status:400,message:'aborted'},'unknown',false],
 ['abort embedded in quota prose stays quota',{code:'QUOTA',message:'aborted because quota exceeded'},'quota',true],
 ['specific rate code beats usage prose',wrapped(429,{code:'rate_limit_exceeded',message:'usage limit reached'}),'transient',false],
 ['specific slow_down code beats quota prose',wrapped(429,{code:'slow_down',message:'quota exceeded'}),'transient',false],
 ['503 beats usage prose',wrapped(503,{message:'usage limit reached'}),'transient',false],
 ['malformed JSON never parses context prose',{code:'PI_AI_ERROR',message:'400: {"context":"quota exceeded", bad'},'unknown',false],
 ['oversized JSON never parses context prose',{code:'PI_AI_ERROR',message:'400: '+JSON.stringify({context:'quota exceeded',padding:'x'.repeat(20000)})},'unknown',false],
]
for(const [name,f,kind,failover] of samples)test(name,()=>{const c=classifyFailure(f);assert.equal(c.kind,kind);assert.equal(c.failover,failover)})
test('裸 aborted 附带重试退避下限（断流不能 250ms 立刻重撞同一堵墙）',()=>{
  assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'aborted'}).retryDelayMsFloor,5000)
  assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'The operation was aborted'}).retryDelayMsFloor,5000)
  // 其它瞬时类不设下限：走默认 250ms 指数退避（不扩大改动面）
  assert.equal(classifyFailure({code:'RATE_LIMIT',message:'slow down'}).retryDelayMsFloor,undefined)
  assert.equal(classifyFailure({code:'ABORTED',message:'用户取消'}).retryDelayMsFloor,undefined)
})
test('structured evidence retains status/code/retry only',()=>{const e=failureEvidence({...wrapped(429,{code:'rate_limit_exceeded',message:'slow down'}),providerRetryAfterMs:1234,request:{secret:'never'}});assert.equal(e.status,429);assert.equal(e.upstreamCode,'rate_limit_exceeded');assert.equal(e.retryAfterMs,1234);assert.equal(e.request,undefined)})
test('all credential patterns redacted before truncation',()=>{const s=redactFailureText('authorization=Bearer abcdef api_key="secret123" access_token=oauth123 password=pass sk-long_key https://u:p@x/?token=none');for(const secret of ['abcdef','secret123','oauth123','pass ','sk-long_key','u:p@'])assert(!s.includes(secret),secret)})

// ── AccountQuotaExceeded 漏判回归（真实上游报文，非手搓）──
// 旧逻辑：provider=ark, code=RATE_LIMIT, upstreamCode=AccountQuotaExceeded, status=429，
// 全部被判成 transient ⇒ 一次都没降级。下面 message 的形态取自真实上游报文。
const arkRealError = {code:'AccountQuotaExceeded',message:'You have exceeded the 5-hour usage quota. '
 +'It will reset at 2026-01-01 00:00:00 +0000 UTC. We recommend upgrading your plan for more quota, '
 +'or waiting for the reset. Request id: req_demo_00000000000000000000',
 param:'',type:'TooManyRequests'}
const arkEnvelope = (err,status=429)=>({code:'PI_AI_ERROR',status,
  message:status+': '+JSON.stringify({error:err})})
test('ark AccountQuotaExceeded 真实报文 → usage-window 且可降级',()=>{
  const c=classifyFailure(arkEnvelope(arkRealError))
  assert.equal(c.kind,'usage-window');assert.equal(c.failover,true)
})
test('AccountQuotaExceeded 各类写法（含无分隔符）都必须可降级',()=>{
  // 归一化比对的用途：上游 code 原样透传 / 带下划线 / 全小写都要命中
  for(const up of ['AccountQuotaExceeded','ACCOUNT_QUOTA_EXCEEDED','QuotaExceeded','accountquotaexceeded']){
    const c=classifyFailure({code:'HTTP_429',upstreamCode:up,status:429,
      message:'429: '+JSON.stringify({error:{code:up,message:'exceeded the 5-hour usage quota'}})})
    assert.equal(c.failover,true,up+' 应可降级')
    assert.equal(c.kind,'usage-window',up+' 应判 usage-window')
  }
})
test('真正瞬时限流仍不降级（防本次修复扩大化）',()=>{
  for(const f of [wrapped(429,{code:'rate_limit_exceeded',message:'requests too quickly'}),
                  wrapped(429,{code:'slow_down',message:'slow down please'}),
                  {code:'HTTP_429',message:'rejected'}]){
    const c=classifyFailure(f);assert.equal(c.kind,'transient',JSON.stringify(f));assert.equal(c.failover,false)
  }
})

// ── 真实生产报文回归：OpenAI 泛化 type `rate_limit_error` + weekly usage limit ──
// 报文形态：
//   `429: {"message":"You've reached your weekly usage limit for your plan. Your limit resets at
//    <ISO 时间>. Please wait for the window to reset or upgrade your plan to
//    continue.","type":"rate_limit_error","code":"RATE_LIMITED"}`
// ★漏判根因：pi-ai `classifyPiAiError` 先用 `/\b429\b|rate.?limit/` 归一化成 RATE_LIMIT，
//   且 type 落到 upstreamCode=RATE_LIMIT_ERROR ⇒ 命中「明确结构化速率限制」短路，
//   真正的额度证据被吃掉 ⇒ 判 transient 不切换，一次都没降级。
const openaiWeekly429 = {code:'PI_AI_ERROR',message:'429: '+JSON.stringify({
  message:"You've reached your weekly usage limit for your plan. Your limit resets at "
   +'2026-01-01T00:00:00.000Z. Please wait for the window to reset or upgrade your plan to continue.',
  type:'rate_limit_error',code:'RATE_LIMITED'})}
test('OpenAI 泛化 rate_limit_error + weekly usage limit → usage-window 且可降级',()=>{
  const c=classifyFailure(openaiWeekly429)
  assert.equal(c.kind,'usage-window');assert.equal(c.failover,true)
})
test('但明确的限流种类码仍压过额度措辞（既有契约不被推翻）',()=>{
  for(const code of ['rate_limit_exceeded','slow_down','too_many_requests']){
    const c=classifyFailure(wrapped(429,{code,message:'usage limit reached'}))
    assert.equal(c.kind,'transient',code);assert.equal(c.failover,false,code)
  }
})

// ── 真实生产报文回归：pi-ai 泛化散文 `Stream error occurred` ──
// 该报文让整个回合以「Stream error occurred / PI_AI_ERROR」失败。
// ★漏判根因：宿主 `classifyPiAiError` 的传输类正则只认 `stream ended (before|without)` 等，
//   接不住这句散文 ⇒ 兜底 PI_AI_ERROR ⇒ 本函数落 `unknown` ⇒ `failover:false` 且非 transient
//   ⇒ index.ts:758 直接 terminal()，**零重试**。
// ★对照：同线路的 `Connection error.` / `Upstream stream ended before terminal chunk` /
//   `pi-ai stream idle timeout after 300000ms` 三种兄弟报文全被宿主判成 TRANSPORT（会重试）。
test('真实报文 Stream error occurred → transient（保留原模型重试）',()=>{
  const c=classifyFailure({code:'PI_AI_ERROR',message:'Stream error occurred'})
  assert.equal(c.kind,'transient');assert.equal(c.failover,false)
})
test('断流的其它写法同样判 transient，且不翻案额度/鉴权措辞',()=>{
  for(const m of ['Stream error occurred','stream was interrupted','upstream stream reset',
                  'Stream ended unexpectedly','stream closed by upstream',
                  // 「语序/措辞一变就复发」的缺口，同批补上
                  'error while streaming the response','upstream terminated the stream',
                  'stream idle timeout','Streaming response failed']){
    const c=classifyFailure({code:'PI_AI_ERROR',message:m})
    assert.equal(c.kind,'transient',m);assert.equal(c.failover,false,m)
  }
  // 本规则位于兜底前最后一格：更早的额度判定必须照旧赢（顺序铁律）
  assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'Stream error occurred: usage limit reached'}).kind,'usage-window')
  assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'stream error: insufficient balance'}).kind,'quota')
})
test('4xx 闸门：带确定性状态码的失败不得因文案含 stream 被改判成可重试',()=>{
  for(const [status,msg] of [[400,'stream request failed validation'],[404,'stream endpoint not found'],
                             [422,'stream parameter rejected']]){
    const c=classifyFailure({code:'PI_AI_ERROR',status,message:msg})
    assert.equal(c.kind,'unknown',msg);assert.equal(c.failover,false,msg)
  }
  // 同一文案但没有状态码 = 本次事故形态（裸散文）→ 仍按断流处理
  assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'stream request failed'}).kind,'transient')
})
