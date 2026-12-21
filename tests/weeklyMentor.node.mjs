import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'
import {classifyWeeklyReview,projectWeeklyAudit,answerWeeklyReview} from '../server/weeklyMentor.mjs'
const report=()=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},observation:{mode:'scheduled',checked_at:'2026-12-20T10:42:42-03:00'},sources:{
 focus:{status:'observed',history_totals_ms:{earn:3600000,neutral:60000,spend:60000},private:'OMIT'},
 work_timer:{status:'partial',confirmed_seconds:60,closed_interval_count:1,excluded_active_or_interrupted:2,invalid_record_count:0},
 pyxis:{status:'observed',completed_tasks_in_window:{count:3,invalid_records:0,references:[{task_id:1,url:'http://pyxis.localhost/?aba=tarefas&tarefa=1'},{task_id:2,url:'https://example.invalid/?tarefa=2'},{task_id:3,url:'http://pyxis.localhost/?tarefa=9'}]},
 currently_open_overdue_tasks_due_in_window:{count:2,invalid_records:0,as_of_recife_date:'2026-12-20',references:[]},current_goals:{count:1,invalid_records:0,ids:['OMIT']}}}})
const question='oq aconteceu na minha semana de ruim?'
test('classifies personal weekly history, not planning, external teams or wording tasks',()=>{
 assert.equal(classifyWeeklyReview(question),'concerns')
 assert.equal(classifyWeeklyReview('Como foi esta semana?'),'summary')
 assert.equal(classifyWeeklyReview('O que foi feito nos últimos sete dias?'),'summary')
 assert.equal(classifyWeeklyReview('Como foi a semana passada?'),'other_period')
 for(const x of ['planejar minha semana','Como foi a semana da minha equipe?','Crie um prompt sobre o que aconteceu na minha semana.','Boa semana!']) assert.equal(classifyWeeklyReview(x),null,x)
})
test('keeps only needed source records and distinguishes stale and missing from confirmed zero',async()=>{
 const r=projectWeeklyAudit(report())
 assert.equal(r.sources.pyxis.completed_tasks_in_window.references.length,1)
 assert.equal(JSON.stringify(r).includes('OMIT'),false)
 const v=report();v.observation.mode='previous';v.sources.pyxis.status='unavailable'
 const missing=await answerWeeklyReview('concerns',async()=>v)
 assert.match(missing.text,/dados mais recentes/)
 assert.match(missing.text,/não dá pra confirmar os atrasos/i)
 assert.doesNotMatch(missing.text,/\b0 tarefas/)
 const z=report();z.sources.pyxis.currently_open_overdue_tasks_due_in_window.count=0
 assert.match((await answerWeeklyReview('concerns',async()=>z)).text,/não mostrou tarefa/)
 const down=await answerWeeklyReview('concerns',async()=>{throw Error('down')})
 assert.equal(down.report,undefined)
 assert.doesNotMatch(down.text,/Auditor/)
 assert.doesNotMatch((await answerWeeklyReview('other_period')).text,/Auditor|Recife/)
 assert.match(down.text,/não consegui consultar/i)
})
test('chat route reads auditor once, bills no inference, survives SQLite reopen, ordinary turns stay unchanged',async()=>{
 const dbPath=join(mkdtempSync(join(tmpdir(),'PsykChat-weekly-turn-')),'isolated.sqlite')
 let model=0,auditor=0
 const opts={dbPath,collectAudit:async()=>{auditor++;return report()},llmClient:{embed:async()=>{model++;return[1,0]},generateText:async()=>{model++;return'[]'}}}
 let rt=await createPsykChatRuntime(opts),id
 const listen=()=>new Promise(resolve=>rt.server.listen(0,'127.0.0.1',resolve))
 const close=async()=>{await new Promise(resolve=>rt.server.close(resolve));rt.runtimeDb.close()}
 const request=(path,options)=>fetch('http://127.0.0.1:'+rt.server.address().port+path,options)
 const post=async(path,data)=>{
  const r=await request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
  assert.equal(r.status,200);return r.json()
 }
 await listen()
 try{
  id=(await post('/api/chats',{title:'Fixture'})).chat.id
  assert.match(id,/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i)
  const factsQuestion='Como foi esta semana?'
  const o=await post('/api/chats/'+id+'/messages',{text:factsQuestion})
  assert.equal(o.userMessage.text,factsQuestion);assert.match(o.assistantMessage.text,/2 tarefas/)
  assert.match(o.assistantMessage.text,/13 a 19 de dezembro/)
  assert.doesNotMatch(o.assistantMessage.text,/Consultei|Auditor/)
  assert.deepEqual(o.assistantMessage.memoryIds,[])
  assert.deepEqual(o.assistantMessage.weeklyAudit,projectWeeklyAudit(report()))
  assert.equal(auditor,1);assert.equal(model,0)
  assert.equal((await request('/api/auditor/semana')).status,200)
 }finally{await close()}
 rt=await createPsykChatRuntime(opts)
 await listen()
 try{
  // The UUID is a public reference; the database methods use internal SQLite IDs.
  const r=await request('/api/chats/'+id)
  assert.equal(r.status,200)
  const {chat}=await r.json()
  assert.equal(chat.id,id)
  assert.deepEqual(chat.messages.at(-1).weeklyAudit,projectWeeklyAudit(report()))
  assert.equal(rt.runtimeDb.memories().length,0)
  const n=await post('/api/chats/'+id+'/messages',{text:'Me dê ideias de layout'})
  assert.equal(n.assistantMessage.weeklyAudit,undefined);assert.ok(model>0);assert.equal(auditor,2)
 }finally{await close()}
})
