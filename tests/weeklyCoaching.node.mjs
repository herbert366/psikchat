import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createRuntimeDatabase} from '../server/runtimeDatabase.mjs'
import {parseWeeklyCoaching} from '../server/weeklyCoaching.mjs'

const report=()=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},observation:{mode:'scheduled',checked_at:'2026-12-20T10:42:42-03:00'},sources:{
 focus:{status:'observed',history_totals_ms:{earn:3600000,neutral:60000,spend:60000}},
 work_timer:{status:'unavailable'},
 pyxis:{status:'partial',completed_tasks_in_window:{count:19,invalid_records:0,references:[]},
 currently_open_overdue_tasks_due_in_window:{count:3,invalid_records:0,as_of_recife_date:'2026-12-20',
 references:[{task_id:11,url:'http://pyxis.localhost/?tela=prioridades&tarefa=11',due_date:'2026-12-14'},{task_id:12,url:'http://pyxis.localhost/?tela=prioridades&tarefa=12',due_date:'2026-12-17'}]},
 current_goals:{count:1,invalid_records:0,ids:['GOAL_PRIVATE']}}}})
const model=JSON.stringify({assessment:'',action:'protect_or_reschedule',pick:2})
test('qualitative turn makes one call with sanitized facts and persists the selected local source',async()=>{
 const dbPath=join(mkdtempSync(join(tmpdir(),'PsykChat-coach-')),'test.sqlite')
 let text=0,emb=0,read=0
 const options={dbPath,readWeeklyAudit:async()=>{read++;return report()},readWeeklyTaskContext:async(ids)=>{
  assert.deepEqual(ids,[11,12]);return[{task_id:11,due_date:'2026-12-14',title:'PRIVATE_A',importance:7},{task_id:12,due_date:'2026-12-17',title:'PRIVATE_B',importance:8},{task_id:99,due_date:'2026-12-18',title:'UNRELATED',importance:10}]
 },llmClient:{embed:async()=>{emb++;return[1,0]},generateText:async(messages)=>{
  text++;const s=JSON.stringify(messages)
  assert.doesNotMatch(s,/PRIVATE|UNRELATED|pyxis\.localhost|oq aconteceu/)
  assert.equal(JSON.parse(messages[1].content).facts.overdue,3)
  return model
 }}}
 let db=createRuntimeDatabase(options)
 const id=(await db.createChat()).chat.id
 try{
  const x=await db.sendUserMessage(id,'oq aconteceu na minha semana de ruim?')
  assert.match(x.assistantMessage.text,/PRIVATE_B.*17 de dezembro/)
  assert.match(x.assistantMessage.text,/No pr.ximo bloco.*fechar esse cart.o.*marque um novo prazo/)
  assert.doesNotMatch(x.assistantMessage.text,/Consultei|Auditor|Cobertura incompleta|PRIVATE_A/)
  assert.equal(x.assistantMessage.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].title,'PRIVATE_B')
  assert.equal(x.assistantMessage.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].due_date,'2026-12-17')
  assert.deepEqual(x.assistantMessage.mentorAnalysis,{method:'model',reason:'weekly_judgment',inputs:['focus','pyxis'],
   context:{memory:'not_relevant',archiveMemory:'unavailable',profile:'unavailable',counselor:'unavailable'},used:[]})
  assert.equal(text,1);assert.equal(emb,0);assert.equal(read,1)
  db.close();db=createRuntimeDatabase(options)
  const y=db.chats().find(c=>c.id===id).messages.at(-1)
  assert.deepEqual(y.mentorAnalysis,x.assistantMessage.mentorAnalysis)
  assert.equal(y.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].task_id,12)
  const f=await db.sendUserMessage(id,'Como foi esta semana?')
  assert.match(f.assistantMessage.text,/19 tarefas/)
  assert.deepEqual(f.assistantMessage.mentorAnalysis,{method:'rules',reason:'factual_lookup',inputs:[]})
  assert.equal(text,1);assert.equal(emb,0)
 }finally{db.close()}
})

test('rejects invented numeric claims, out-of-scope selection and verbose invalid JSON',()=>{
 assert.equal(parseWeeklyCoaching(model,1),null)
 assert.equal(parseWeeklyCoaching(model.replace('protect_or_reschedule','pegue a opcao'),2),null)
 assert.equal(parseWeeklyCoaching('Só dados, sem JSON.',2),null)
 assert.equal(parseWeeklyCoaching(model,2).pick,2)
})

test('a gap does not interrupt the wider interpretation or imply a productivity verdict',async()=>{
 const base=report()
 base.sources.focus.history_totals_ms.earn=20*3600000
 base.sources.work_timer={status:'observed',confirmed_seconds:14*60,closed_interval_count:1,excluded_active_or_interrupted:0,invalid_record_count:0}
 const {coachWeekly,weeklyCoverageQuestion}=await import('../server/weeklyCoaching.mjs')
 let calls=0
 const x=await coachWeekly('concerns',{report:base,text:'Relatório de teste.'},{generate:async()=>{calls++;return JSON.stringify({assessment:'Mesmo com entregas, alguns prazos ficaram para trás.',action:'confirm_open',pick:null})}})
 assert.equal(calls,1)
 assert.match(x.text,/prazos ficaram para tr/)
 assert.deepEqual(x.mentorAnalysis,{method:'model',reason:'weekly_judgment',inputs:['focus','work_timer','pyxis'],
  context:{memory:'unavailable',archiveMemory:'unavailable',profile:'unavailable',counselor:'unavailable'},used:[]})
 assert.doesNotMatch(x.text,/Auditor|Relat/)
 assert.equal(x.report.window.from_inclusive,'2026-12-13T00:00:00-03:00')
 assert.equal(x.report.sources.work_timer.confirmed_seconds,840)
 assert.equal(x.report.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].due_date,'2026-12-14')
 assert.doesNotMatch(x.text,/você pouco trabalhou|você só trabalhou/i)
 base.sources.work_timer.status='partial';assert.equal(weeklyCoverageQuestion(base),'')
})

test('past coverage uses its own dates across months or years',async()=>{
 const base=report()
 base.sources.focus.history_totals_ms.earn=20*3600000
 base.sources.work_timer={status:'observed',confirmed_seconds:14*60}
 base.observation.mode='previous'
 base.window.from_inclusive='2025-12-30T00:00:00-03:00'
 base.window.to_exclusive='2026-01-06T00:00:00-03:00'
 const {coachWeekly}=await import('../server/weeklyCoaching.mjs')
 const x=await coachWeekly('concerns',{report:base,text:'unwanted'},{generate:()=>{throw Error('paid path')}})
 assert.match(x.text,/No .* de 30 de dezembro de 2025 a 5 de janeiro de 2026/)
 assert.doesNotMatch(x.text,/tua semana|unwanted/)
})

test('failed qualitative inference does not leak the raw report',async()=>{
 const base=report()
 const {coachWeekly}=await import('../server/weeklyCoaching.mjs')
 const x=await coachWeekly('advice',{report:base,text:'RAW REPORT'},{generate:()=>{throw Error('offline')}})
 assert.match(x.text,/atraso/)
 assert.equal(x.mentorAnalysis.reason,'model_unavailable')
 assert.doesNotMatch(x.text,/RAW REPORT|Auditor/)
 assert.deepEqual(x.report,base)
 assert.notEqual(x.report,base)
})

test('factual overdue questions do not route to paid interpretation',async()=>{
 const {classifyWeeklyReview}=await import('../server/weeklyMentor.mjs')
 assert.equal(classifyWeeklyReview('Quais tarefas atrasadas nesta semana?'),'summary')
 assert.equal(classifyWeeklyReview('Quais tarefas atrasaram nesta semana?'),'summary')
})
test('title and description are visible locally but goal links are opaque in the model projection',async()=>{
 const {projectWeeklyKnowledge,knowledgeFacts}=await import('../server/weeklyKnowledge.mjs')
 const k=projectWeeklyKnowledge({vault:{status:'observed',total_markdown:100,created_count:2,modified_count:3,items:[{title:'NICHO_PRIVADO',description:'CONTEUDO_PRIVADO',description_status:'explicit_frontmatter',created_in_period:true}]},
   pyxis:{drafts_and_ideas_created_in_window:{idea:{status:'observed',count:1,references:[{title:'IDEIA_PRIVADA',created_at:'2026-12-18'}]}},
     current_goal_task_links:{status:'observed',goal_count:1,references:[{title:'OBJETIVO_PRIVADO',linked_task_count:2,tasks:[{task_id:11,title:'PRIVADO'}]}]}}})
 assert.equal(k.vault.items[0].title,'NICHO_PRIVADO')
 assert.equal(k.vault.items[0].description,'CONTEUDO_PRIVADO')
 const a=knowledgeFacts(k,{completed_tasks_in_window:{references:[{task_id:11}]}},[{task_id:11}])
 assert.equal(a.goals_with_links[0].completed_links_observed,1)
 assert.deepEqual(a.goals_with_links[0].candidate_options,[1])
 assert.doesNotMatch(JSON.stringify(a),/PRIVAD|task_id|title|description/)
})

test('the actual wide weekly judgment crosses the timer and Pyxis evidence in one paid-path call',async()=>{
 const base=report()
 base.sources.focus.history_totals_ms.earn=59*3600000+6*60000
 base.sources.work_timer={status:'observed',confirmed_seconds:885,closed_interval_count:2,excluded_active_or_interrupted:0,invalid_record_count:0}
 base.sources.pyxis.currently_open_overdue_tasks_due_in_window.count=1
 base.sources.pyxis.current_goals.count=3
 base.knowledge={vault:{status:'observed',total_markdown:100,created_count:2,modified_count:3,items:[{title:'SEGREDO_VAULT',description:'SEGREDO_NOTE',description_status:'explicit_frontmatter',created_in_period:true}]}}
 const dbPath=join(mkdtempSync(join(tmpdir(),'PsykChat-voice-')),'test.sqlite')
 let paid=0
 const options={dbPath,readWeeklyAudit:async()=>base,
  readWeeklyTaskContext:async()=>[{task_id:11,due_date:'2026-12-14',title:'CARTAO_PRIVADO',importance:5}],llmClient:{
  generateText:async messages=>{
   paid++; const facts=JSON.parse(messages[1].content).facts
   assert.equal(facts.coverage_gap.classified,212760)
   assert.equal(facts.timer_seconds,885)
   assert.equal(facts.overdue,1)
   assert.equal(facts.completed,19)
   assert.equal(facts.active_goals_count,3)
   assert.doesNotMatch(JSON.stringify(messages),/SEGREDO|GOAL_PRIVATE|CARTAO_PRIVADO|pyxis\.localhost/)
   assert.match(messages[0].content,/selecione UMA/)
   return JSON.stringify({assessment:'',action:'define_done',pick:1})
  },embed:async()=>{throw Error('unexpected embed')},
 }}
 let db=createRuntimeDatabase(options)
 try{
  const id=(await db.createChat()).chat.id
  const events=[]
  const x=await db.sendUserMessageStream(id,'o que aconteceu na minha semana de ruim?',event=>events.push(event))
  const {text,weeklyAudit,mentorAnalysis}=x.assistantMessage
  assert.match(text,/CARTAO_PRIVADO.*14 de dezembro/)
  assert.match(text,/menor resultado.*novo prazo/)
  assert.doesNotMatch(text,/Consultei|Auditor|trabalhou pouco|afastou/)
  assert.equal(weeklyAudit.window.to_exclusive,base.window.to_exclusive)
  assert.deepEqual(weeklyAudit.sources.focus,base.sources.focus)
  assert.deepEqual(weeklyAudit.sources.work_timer,base.sources.work_timer)
  assert.equal(paid,1)
  assert.deepEqual(mentorAnalysis,{method:'model',reason:'weekly_judgment',inputs:['focus','work_timer','pyxis','vault_metadata'],
   context:{memory:'not_relevant',archiveMemory:'unavailable',profile:'unavailable',counselor:'unavailable'},
   used:[{kind:'focus',id:'history_totals_ms',stage:'local_render'},{kind:'work_timer',id:'confirmed_seconds',stage:'local_render'}]})
  assert.deepEqual(events.find(event=>event.assistantMessage?.mentorAnalysis)?.assistantMessage?.mentorAnalysis,mentorAnalysis)
  db.close();db=createRuntimeDatabase(options)
  assert.deepEqual(db.chats().find(c=>c.id===id).messages.at(-1).mentorAnalysis,mentorAnalysis)
 }finally{db.close()}
})

test('missing or malformed model output labels the evidence-derived fallback',async()=>{
 const base=report()
 const {coachWeekly}=await import('../server/weeklyCoaching.mjs')
 const x=await coachWeekly('concerns',{report:base,text:'raw'},{generate:async()=>'{junk}'})
 assert.equal(x.mentorAnalysis.reason,'unusable_model_response')
 assert.match(x.text,/3 tarefas com prazo/)
 const down=await coachWeekly('advice',{text:'indisponivel'},{generate:()=>{throw Error('unexpected')}})
 assert.deepEqual(down.mentorAnalysis,{method:'fallback',reason:'not_enough_data',inputs:[]})
})

test('a real-client length response is billed once and identified as output_limit, not downtime',async()=>{
 const dbPath=join(mkdtempSync(join(tmpdir(),'PsykChat-provider-limit-')),'test.sqlite')
 let requested=0
 const db=createRuntimeDatabase({dbPath,readWeeklyAudit:async()=>report(),apiKey:'fixture-token',
  fetchImpl:async(url,opts)=>{
   requested++
   const body=JSON.parse(opts.body)
   assert.ok(url.endsWith('/chat/completions'))
   assert.deepEqual(body.provider.only,['relace'])
   assert.equal(body.provider.zdr,true)
   assert.equal(body.provider.data_collection,'deny')
   assert.equal(body.provider.allow_fallbacks,false)
   assert.deepEqual(body.reasoning,{max_tokens:512,exclude:true})
   assert.equal(body.max_tokens,3000)
   return Response.json({choices:[{finish_reason:'length',message:{content:''}}],usage:{prompt_tokens:500,completion_tokens:3000,cost:0.0003}})
  }})
 try{
  const id=(await db.createChat()).chat.id
  const x=await db.sendUserMessage(id,'o que aconteceu na minha semana de ruim?')
  assert.equal(x.assistantMessage.mentorAnalysis.reason,'output_limit')
  assert.equal(x.assistantMessage.usage.costUsd,0.0003)
  const factual=await db.sendUserMessage(id,'Quais tarefas atrasaram nesta semana?')
  assert.equal(factual.assistantMessage.mentorAnalysis.method,'rules')
  assert.equal(requested,1)
 }finally{db.close()}
})

test('a rescheduled candidate cannot be selected or rendered as still due',async()=>{
 const base=report()
 const {coachWeekly}=await import('../server/weeklyCoaching.mjs')
 const x=await coachWeekly('concerns',{report:base},{readTaskContext:async()=>[
  {task_id:11,due_date:'2026-12-22',title:'CARTAO_REAGENDADO',importance:10},
 ],generate:async messages=>{
  assert.deepEqual(JSON.parse(messages[1].content).facts.candidates,[])
  return JSON.stringify({assessment:'Os prazos registrados precisam ser conferidos.',action:'confirm_open',pick:null})
 }})
 assert.doesNotMatch(x.text,/CARTAO_REAGENDADO|14 de dezembro|22 de dezembro/)
})

test('a coverage gap with no overdue tasks yields a measurement check, not a fabricated problem',async()=>{
 const base=report()
 base.sources.focus.history_totals_ms.earn=59*3600000
 base.sources.work_timer={status:'observed',confirmed_seconds:885}
 base.sources.pyxis.currently_open_overdue_tasks_due_in_window={count:0,invalid_records:0,as_of_recife_date:'2026-12-20',references:[]}
 const {coachWeekly}=await import('../server/weeklyCoaching.mjs')
 const x=await coachWeekly('concerns',{report:base},{generate:async messages=>{
  assert.equal(JSON.parse(messages[1].content).facts.overdue,0)
  return JSON.stringify({assessment:'As entregas aconteceram, mas o tempo aparece de formas diferentes.',action:'check_timer',pick:null})
 }})
 assert.match(x.text,/mesma sess.o aparece nos dois registros/)
 assert.doesNotMatch(x.text,/tarefa em atraso|novo prazo|trabalhou pouco/)
 assert.equal(x.mentorAnalysis.method,'model')
})
