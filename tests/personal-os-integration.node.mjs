import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'
import { recordHypothesis } from '../server/personalProfile.mjs'
import { projectWeeklyAudit } from '../server/weeklyMentor.mjs'

test('the public local API supports durable user correction and keeps the personal profile outside app-wide state', async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'psykchat-profile-integration-'))
 const dbPath=path.join(dir,'fixture.sqlite')
 const exact='EXAMPLE_PROFILE_LOCAL_ONLY_2026'
 const evidence='Fixture evidence only'
 let runtime
 try{
   runtime=await createPsykChatRuntime({dbPath,llmClient:{async generateText(){throw Error('unexpected inference')},async embed(){throw Error('unexpected embedding')}}})
   await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
   const origin='http://127.0.0.1:'+runtime.server.address().port
   const get=async(pathname='/api/personal-profile')=>fetch(origin+pathname)
   const change=async(data,headers={Origin:origin})=>fetch(origin+'/api/personal-profile',{
     method:'PATCH',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data),
   })
   const initial=await get();assert.equal(initial.status,200);assert.equal(initial.headers.get('cache-control'),'no-store')
   assert((await initial.json()).axes.every(a=>a.rating===null&&a.source==='no_data'))
   assert(recordHypothesis({dbPath,input:{axis:'decision',expectedRevision:0,text:exact,evidence:[evidence]}}).applied)
   const patch={axis:'decision',expectedRevision:1,action:'correct',text:'Isto está corrigido.',rating:7}
   assert.equal((await change(patch,{Origin:'https://example.invalid'})).status,403)
   const saved=await change(patch);assert.equal(saved.status,200)
   assert.equal((await saved.json()).axis.rating,7)
   const stale=await change(patch);assert.equal(stale.status,409)
   assert.equal(recordHypothesis({dbPath,input:{axis:'decision',expectedRevision:2,text:'Nova hipótese',evidence:[evidence]}}).applied,false)
   const reloaded=(await (await get()).json()).axes.find(a=>a.id==='decision')
   assert.equal(reloaded.source,'corrected');assert.equal(reloaded.rating,7)
   const general=await (await get('/api/state')).text()
   assert(!general.includes(exact));assert(!general.includes('Isto está corrigido.'))
 }finally{
   if(runtime){
      runtime.server.closeAllConnections()
      if(runtime.server.listening)await new Promise(resolve=>runtime.server.close(resolve))
      runtime.runtimeDb.close()
   }
   await rm(dir,{recursive:true,force:true})
 }
})

test('weekly projection keeps five bounded local signals and excludes raw site URLs',()=>{
 const signals=Array.from({length:8},(_,i)=>({
   kind:'site',subject:i===0?'https://private.invalid/title?token=hidden':'example.invalid',
   category:i===1?'unclassified':'neutral',duration_ms:600000-i,
 }))
 const projected=projectWeeklyAudit({
   version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},
   sources:{focus:{status:'observed',history_totals_ms:{earn:0,neutral:3000000,spend:0},
    attention:{status:'observed',observed_ms:3000000,classified_ms:2400000,unclassified_ms:600000,signals}}},
 })
 assert.equal(projected.sources.focus.attention.signals.length,5)
 assert.equal(projected.sources.focus.attention.signals[0].subject,null)
 assert.equal(projected.sources.focus.attention.signals[2].subject,'example.invalid')
 assert(!JSON.stringify(projected).includes('token=hidden'))
})
