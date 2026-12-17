import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseChain, describeEntry, formatChain } from '../src/chain.ts'
import { ModelCatalog } from '../src/catalog.ts'
const route={provider:'p',model:'m'}
const catalog=new ModelCatalog({get:k=>k==='llm'?{prepareCall:async()=>({}),resolveModelInfo:async()=>({reasoning:{efforts:[{id:'off'},{id:'custom'},{id:'high'}],defaultEffort:'high'}})}:undefined})
for(const effort of [null,'off','custom']) test('parse preserves '+effort,()=>assert.deepEqual(parseChain([{...route,reasoningEffort:effort}]),[{...route,reasoningEffort:effort}]))
test('explicit description shows selected effort',()=>assert.match(describeEntry({...route,reasoningEffort:'off'}),/off/))
test('format preserves effort roundtrip',()=>assert.deepEqual(parseChain(formatChain([{...route,reasoningEffort:null}])),[{...route,reasoningEffort:null}]))
test('legacy strings inherit',()=>assert.deepEqual(parseChain(['p|m']),[route]))
test('explicit off overrides main',async()=>assert.equal((await catalog.reasoning({...route,reasoningEffort:'off'},'high')).effort,'off'))
test('explicit custom overrides main',async()=>assert.equal((await catalog.reasoning({...route,reasoningEffort:'custom'},'high')).effort,'custom'))
test('target default clears main',async()=>assert.equal((await catalog.reasoning({...route,reasoningEffort:null},'high')).effort,undefined))
test('unsupported explicit rejected',async()=>assert.equal((await catalog.precheck({...route,reasoningEffort:'max'})).ok,false))
test('capability provides exact ids',async()=>assert.deepEqual((await catalog.capabilities(route)).efforts.map(x=>x.id),['off','custom','high']))
