import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyFailure, shouldFailover } from '../src/chain.ts'
import { ModelCatalog } from '../src/catalog.ts'
import { ChainRuntime } from '../src/runtime.ts'
test('rate-limit quota per minute is not billing quota',()=>assert.equal(classifyFailure({code:'RATE_LIMIT',message:'quota per minute exceeded'}).kind,'transient'))
test('wrapped tokens per minute is transient',()=>assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'quota: tokens per minute exceeded'}).kind,'transient'))
test('wrapped requests per minute is transient',()=>assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'quota: requests per minute exceeded'}).kind,'transient'))
test('confirmed reasoning mapping survives pending removal',()=>{const r=new ChainRuntime();r.setPending('s',{entry:{provider:'p',model:'m'},ordinal:1,code:'AUTH',seq:0,from:'a/b',message:'x',classification:'auth',reason:'x',reasoningNote:'medium → high'});r.confirm('s');assert.equal(r.pendingOf('s'),undefined);assert.equal(r.degradedSessions()[0].reasoningNote,'medium → high')})
const route = { provider: 'p', model: 'm' }
const catalog = efforts => new ModelCatalog({ get: key => key === 'llm' ? { resolveModelInfo: async () => ({ reasoning: { efforts: efforts.map(id => ({id})) } }) } : undefined })
test('PI_AI_ERROR WS normal close stays transient',()=>assert.equal(classifyFailure({code:'PI_AI_ERROR',message:'WebSocket closed 1000'}).kind,'transient'))
test('PI_AI_ERROR unknown does not fail over',()=>assert.equal(shouldFailover({code:'PI_AI_ERROR',message:'unknown vendor failure'}),false))
test('PI_AI_ERROR usage window is not billing exhaustion',()=>{const c=classifyFailure({code:'PI_AI_ERROR',message:'usage limit reached'});assert.equal(c.kind,'usage-window');assert.equal(c.failover,true)})
test('HTTP status auth is evidence even with generic code',()=>assert.equal(shouldFailover({code:'PI_AI_ERROR',status:401,message:'rejected'}),true))
test('context outranks quota hints',()=>assert.equal(classifyFailure({code:'CONTEXT_WINDOW_EXCEEDED',message:'quota'}).kind,'context'))
test('abort outranks quota hints',()=>assert.equal(classifyFailure({code:'ABORTED',message:'quota'}).kind,'abort'))
test('HTTP 400 is not unconditional switch',()=>assert.equal(shouldFailover({code:'HTTP_400',message:'bad JSON'}),false))
test('unsupported exact effort does not alias arbitrary IDs',async()=>assert.equal((await catalog(['custom']).reasoning(route,'medium')).effort,undefined))
test('exact custom effort preserved',async()=>assert.equal((await catalog(['custom']).reasoning(route,'custom')).effort,'custom'))
test('custom origin not guessed as high',async()=>assert.equal((await catalog(['high']).reasoning(route,'custom')).effort,undefined))
test('same high effort stays high',async()=>assert.equal((await catalog(['high','max']).reasoning(route,'high')).effort,'high'))
test('known level maps nearest stronger on tie',async()=>assert.equal((await catalog(['low','high']).reasoning(route,'medium')).effort,'high'))
test('nonreasoning target omits explicit effort',async()=>assert.equal((await catalog([]).reasoning(route,'high')).effort,undefined))
test('no explicit effort remains adapter default',async()=>assert.equal((await catalog(['high']).reasoning(route,undefined)).effort,undefined))
test('pending is not successful active state',()=>{const r=new ChainRuntime();r.setPending('s',{entry:route,ordinal:1,code:'AUTH',seq:0,from:'a/b',message:'x',classification:'auth',reason:'x'});assert.equal(r.switchCount,0);assert.equal(r.degradedSessions()[0].activeIdx,0);assert.deepEqual(r.degradedSessions()[0].pendingEntry,route)})
test('pending confirmation is one-shot',()=>{const r=new ChainRuntime();r.setPending('s',{entry:route,ordinal:1,code:'AUTH',seq:0,from:'a/b',message:'x',classification:'auth',reason:'x'});r.confirm('s');r.confirm('s');assert.equal(r.switchCount,1)})
test('reset retains original controls but manual clear removes durable origin',()=>{const dir=mkdtempSync(join(tmpdir(),'mc-backend-'));const path=join(dir,'origins.json');try{const r=new ChainRuntime(path);r.rememberConfig('s',{provider:'p',model:'a',reasoningEffort:'max',temperature:0.3});r.resetForNewTurn('s');assert.equal(new ChainRuntime(path).configOf('s').reasoningEffort,'max');r.clear('s');assert.equal(new ChainRuntime(path).originOf('s'),null);assert.deepEqual(JSON.parse(readFileSync(path)),{})}finally{rmSync(dir,{recursive:true,force:true})}})
test('old or corrupted durable file does not manufacture origin',()=>{const dir=mkdtempSync(join(tmpdir(),'mc-old-'));const path=join(dir,'origins.json');try{writeFileSync(path,'{bad');assert.equal(new ChainRuntime(path).originOf('s'),null)}finally{rmSync(dir,{recursive:true,force:true})}})
test('credential cache updates when API reference changes without namespace change',async()=>{let ref='KEY_ONE';const seen=[];const c=new ModelCatalog({get:key=>({llm:{prepareCall:async()=>({})},settings:{describe:()=>[{ns:'llm',value:{providers:{p:{apiKeyEnv:ref}}}}]},credentials:{resolve:async key=>{seen.push(key);return {value:'x'}}}})[key]});await c.precheck(route);ref='KEY_TWO';await c.precheck(route);assert.deepEqual(seen,['KEY_ONE','KEY_TWO'])})
