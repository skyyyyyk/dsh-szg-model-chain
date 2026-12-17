import {test} from 'node:test'
import assert from 'node:assert/strict'
import {ModelCatalog} from '../src/catalog.ts'
import {createChainLink} from '../src/client/link.ts'

test('capabilities preserve declared names descriptions and default',async()=>{
 const reasoning={efforts:[{id:'high',name:'High',description:'More reasoning'}],defaultEffort:'high'}
 const catalog=new ModelCatalog({get:k=>k==='llm'?{resolveModelInfo:async()=>({reasoning})}:undefined})
 assert.deepEqual(await catalog.capabilities({provider:'p',model:'m'}),reasoning)
})
test('link retains default effort from capability response',async()=>{
 const old=globalThis.fetch;globalThis.fetch=async()=>({json:async()=>({ok:true,efforts:[{id:'high',name:'High'}],defaultEffort:'high'})})
 const link=createChainLink();try{await link.loadCapabilities('p','m');assert.equal(link.state.getSnapshot().capabilities['["p","m"]'].defaultEffort,'high')}finally{link.dispose();globalThis.fetch=old}
})
test('model failure does not refetch without explicit retry',async()=>{
 const old=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return {status:503,json:async()=>({ok:false,error:'offline'})}}
 const link=createChainLink();try{
  link.loadModels('p');await new Promise(r=>setImmediate(r));
  assert.equal(link.state.getSnapshot().modelsErrors?.p,'offline')
  link.loadModels('p');await new Promise(r=>setImmediate(r));assert.equal(calls,1)
  globalThis.fetch=async()=>{calls++;return {json:async()=>({ok:true,models:[{id:'m'}]})}}
  link.loadModels('p',true);await new Promise(r=>setImmediate(r));assert.equal(calls,2);assert.equal(link.state.getSnapshot().modelsErrors?.p,undefined);assert.equal(link.state.getSnapshot().models.p[0].id,'m')
 }finally{link.dispose();globalThis.fetch=old}
})
