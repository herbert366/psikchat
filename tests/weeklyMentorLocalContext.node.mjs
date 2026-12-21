import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {createRuntimeDatabase} from '../server/runtimeDatabase.mjs'
import {coachWeekly,weeklyCoachingPrompt} from '../server/weeklyCoaching.mjs'
import {createCounselor} from '../server/counselorEvidence.mjs'

const due='2026-12-16'
const tasks=[
 {task_id:11,title:'Revisar contrato Estaleiro rubrica',importance:7,due_date:due},
 {task_id:12,title:'Organizar notas Vidra\u00e7a margens',importance:7,due_date:due},
 {task_id:13,title:'Checar or\u00e7amento Chafariz cronograma',importance:7,due_date:due},
 {task_id:14,title:'Editar roteiro Farol Azul',importance:7,due_date:due},
]
const phrase='O que aconteceu na minha semana de ruim?'
const mentorChoice=(pick=1,action='protect_or_reschedule')=>JSON.stringify({assessment:'',action,pick})
const noTask=JSON.stringify({assessment:'Acompanhe as entregas registradas antes de decidir o que precisa mudar.',action:'check_goal',pick:null})
const reports=()=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},observation:{mode:'scheduled',checked_at:'2026-12-20T10:42:42-03:00'},sources:{
 focus:{status:'observed',history_totals_ms:{earn:3600000,neutral:60000,spend:60000}},
 work_timer:{status:'unavailable'},
 pyxis:{status:'partial',completed_tasks_in_window:{count:19,invalid_records:0,references:[]},
 currently_open_overdue_tasks_due_in_window:{count:4,invalid_records:0,as_of_recife_date:'2026-12-20',
 references:tasks.map(x=>({task_id:x.task_id,url:'http://pyxis.localhost/?tela=prioridades&tarefa='+x.task_id,due_date:due}))},
 current_goals:{count:1,invalid_records:0,ids:['GOAL_PRIVATE']}}}})
async function withDatabase(t,options,operation){
 const dir=mkdtempSync(join(tmpdir(),'psykchat-local-mentor-'))
 const dbPath=join(dir,'test.sqlite')
 const open=()=>createRuntimeDatabase({dbPath,...options})
 let db=open()
 t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true})})
 await db.initialize()
 const id=(await db.createChat()).chat.id
 return operation({db,id,dbPath,reopen:()=>{db.close();db=open();return db}})
}
const asFacts=messages=>JSON.parse(messages[1].content).facts
const trace=x=>x.assistantMessage.mentorAnalysis

test('an active local memory can change the verified shortlist without sending its text or requiring embeddings',async t=>{
 let paid=0
 await withDatabase(t,{
  seedData:{memories:[
   {text:'Prefiro reservar manh\u00e3 para ROTEIRO FAROL MEM_SECRET',feedback_score:1,embedding:[1,0]},
   {text:'CONTRADITO Estaleiro rubrica',feedback_score:99,embedding:[1,0],statusHistory:[{at:'2026-12-20',status:'negative'}]},
   {text:'ROGUE Vidra\u00e7a margens',feedback_score:-1,embedding:[1,0]},
  ],chats:[]},
  readWeeklyAudit:async()=>reports(),
  readWeeklyTaskContext:async()=>tasks,
  llmClient:{generateText:async(messages,opts)=>{
    assert.equal(opts.task,'weekly_judgment')
    assert.equal(asFacts(messages).overdue,4)
    assert.equal(asFacts(messages).candidates.length,3)
    assert.doesNotMatch(JSON.stringify(messages),/MEM_SECRET|ROGUE|CONTRADITO|Farol|Vidra\u00e7a|pyxis\.localhost/)
    paid++;return mentorChoice()
  },embed:()=>assert.fail('weekly embedding called')},
 },async({db,id,reopen})=>{
  const x=await db.sendUserMessage(id,phrase)
  assert.equal(paid,1)
  assert.match(x.assistantMessage.text,/Farol Azul/)
  assert.equal(x.assistantMessage.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].task_id,14)
  assert.equal(trace(x).context.memory,'used')
  assert.deepEqual(trace(x).used,[{kind:'memory',id:1,stage:'local_selection',targetId:14}])
  assert.equal(trace(x).context.counselor,'unavailable')
  assert.deepEqual(reopen().chats().find(c=>c.id===id).messages.at(-1).mentorAnalysis,trace(x))
 })
})

test('explicit approved archive recovery and a curated lens remain local; the rest is not read',async t=>{
 let selectedSource=0,archive=0,paid=0
 const consult=createCounselor({lenses:[{id:'approved',sourceIds:['approved-book']},{id:'outside',sourceIds:['private']}],
  readSource:async id=>{
   assert.equal(id,'approved-book')
   selectedSource++
   return {id,kind:'book',title:'Oficina p\u00fablica aprovada',
    passages:[{id:'p-1',locator:'cap. 2',text:'Para um roteiro Farol, primeiro defina a transforma\u00e7\u00e3o que a cena precisa mostrar.'}]}
  }})
 await withDatabase(t,{
  readWeeklyAudit:async()=>reports(),readWeeklyTaskContext:async()=>tasks,
  readWeeklyArchiveCandidates:async({terms,limit})=>{
   assert.equal(limit,8);assert.ok(terms.includes('farol'));assert.ok(terms.length<=24);archive++
   return [{id:'archive:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:83',sourceId:'archive-v49',text:'Roteiro Farol - V49_LOCAL_SECRET'}]
  },
  readWeeklyCounselor:args=>consult({lensId:'approved',...args}),
  readWeeklyMentorProfile:async({axes})=>{
   assert.deepEqual(axes,['work_style','decision','goals'])
   return {signals:[{axis:'work_style',source:'corrected',coverage:{evidenceCount:2,hasEvidence:true},explicitRatingPresent:true,
       notes:'PRIVATE_PROFILE',rating:97}],preferences:[
     {id:'file:C:/private',source:'corrected',kind:'weekly_task_action',value:'protect_or_reschedule'},
     {id:'https:external',source:'corrected',kind:'weekly_task_action',value:'protect_or_reschedule'},
     {id:'wrong',source:'inferred',kind:'weekly_task_action',value:'protect_or_reschedule'},
     {id:'profile:decision:weekly_task_action:v2',source:'corrected',kind:'weekly_task_action',value:'define_done'}]}
  },
  llmClient:{generateText:async(messages)=>{
    paid++
    assert.doesNotMatch(JSON.stringify(messages),/V49_LOCAL_SECRET|Oficina|PRIVATE_PROFILE|Farol|profile:decision|archive:012345|archive-v49/)
    return mentorChoice()
  },embed:()=>assert.fail('weekly embedding called')},
 },async({db,id,reopen})=>{
  const x=await db.sendUserMessage(id,phrase)
  assert.equal(paid,1);assert.equal(archive,1);assert.equal(selectedSource,1)
  assert.match(x.assistantMessage.text,/Farol Azul/)
  assert.match(x.assistantMessage.text,/defina o menor resultado/)
  assert.match(x.assistantMessage.text,/transforma\u00e7\u00e3o que a cena precisa mostrar/)
  assert.equal(trace(x).context.archiveMemory,'used')
  assert.equal(trace(x).context.profile,'used')
  assert.equal(trace(x).context.counselor,'used')
  assert.deepEqual(trace(x).used,[
   {kind:'archive_memory',id:'archive:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:83',sourceId:'archive-v49',stage:'local_selection',targetId:14},
   {kind:'profile',id:'profile:decision:weekly_task_action:v2',stage:'local_render',targetId:14},
   {kind:'counselor',id:'approved-book',passageId:'p-1',stage:'local_render',targetId:14},
  ])
  assert.deepEqual(trace(x).profileSignals,[{axis:'work_style',source:'corrected',explicitRatingPresent:true,coverage:{hasEvidence:true,evidenceCount:2}}])
  assert.equal(trace(x).counselorCitation.locator,'cap. 2')
  assert.deepEqual(reopen().chats().find(c=>c.id===id).messages.at(-1).mentorAnalysis,trace(x))
 })
})

test('historical and factual turns do not consult personal callbacks or OpenRouter',async t=>{
 const denied=()=>assert.fail('outside factual scope')
 await withDatabase(t,{
  readWeeklyAudit:async()=>reports(),readWeeklyTaskContext:denied,
  readWeeklyArchiveCandidates:denied,readWeeklyMentorProfile:denied,readWeeklyCounselor:denied,
  llmClient:{generateText:denied,embed:denied},
 },async({db,id})=>{
  const x=await db.sendUserMessage(id,'Quais tarefas atrasaram nesta semana?')
  assert.equal(trace(x).method,'rules')
  assert.deepEqual(trace(x).inputs,[])
  assert.equal(trace(x).used,undefined)
 })
})

test('ordinary history, rating, retained training examples and embeddings exclude previous private weekly text',async t=>{
 const exposures=[]
 const embed=async value=>{exposures.push(String(value));return [1,0]}
 await withDatabase(t,{
  readWeeklyAudit:async()=>reports(),readWeeklyTaskContext:async()=>tasks,
  readWeeklyCounselor:async()=>({status:'found',citations:[{
    sourceId:'public',passageId:'p-x',kind:'book',title:'CURATED_LOCAL_ONLY',
    quote:'Estaleiro e rubrica s\u00e3o essenciais no texto de prova.'}]}),
  llmClient:{embed,generateText:async(messages,opts)=>{
    exposures.push(JSON.stringify(messages))
    return opts.task==='weekly_judgment'?mentorChoice():opts.stage==='reply'?'Resposta normal.':'[]'
  }},
 },async({db,id,dbPath,reopen})=>{
  const x=await db.sendUserMessage(id,'O que aconteceu na minha semana de ruim? SINAL_LOCAL_DA_REVISAO')
  assert.equal(trace(x).method,'model')
  assert.match(x.assistantMessage.text,/Estaleiro/)
  assert.match(x.assistantMessage.text,/CURATED_LOCAL_ONLY/)
  const before=exposures.length
  await db.rateAssistantMessage(id,x.assistantMessage.id,1)
  assert.equal(exposures.length,before,'rating leaked through embeddings')
  // Simulate a positive feedback row saved by a version before this guard.
  const legacy=new DatabaseSync(dbPath)
  legacy.prepare('INSERT INTO message_feedbacks (chat_id,message_id,type,content,created_at,embedding) VALUES(?,?,?,?,?,?)')
    .run(id,x.assistantMessage.id,'good',x.assistantMessage.text,'2026-12-20','[1,0]')
  legacy.close()
  const active=reopen()
  await active.sendUserMessage(id,'Me diga uma coisa sobre chocolate.')
  assert.ok(exposures.length>before)
  for(const out of exposures)assert.doesNotMatch(out,/SINAL_LOCAL_DA_REVISAO|CURATED_LOCAL_ONLY|Estaleiro|pyxis\.localhost/)
 })
})

test('unlinked observed work changes the next step, but hides private labels and does not assert zero progress',async()=>{
 const base=reports()
 const report={...base,knowledge:{goals:{status:'partial',count:3,items:[{title:'GOAL_SECRET',goalId:'goal-1',linked:1,taskIds:[11]}],linkedCompletions:0},
  vault:{status:'observed',created:6,modified:6,items:[{title:'VAULT_SECRET'}]},
  notes:{status:'observed',count:2},ideas:{status:'observed',count:0},
  completions:{status:'observed',count:19,channels:{verified_agent:19,browser_channel:0,unverified:0},items:[{title:'DONE_SECRET'}]}}}
 report.sources.focus.attention={status:'observed',observed_ms:1000,classified_ms:900,unclassified_ms:100,signals:[
  {kind:'domain',category:'earn',subject:'FOCUS_SECRET',duration_ms:750},
  {kind:'domain',category:'PRIVATE_CATEGORY',subject:'FOCUS_PRIVATE',duration_ms:150}
 ]}
 let calls=0
 const x=await coachWeekly('advice',{report,text:'Relat\u00f3rio.'},{generate:async messages=>{
  calls++;const raw=JSON.stringify(messages)
  assert.doesNotMatch(raw,/GOAL_SECRET|VAULT_SECRET|DONE_SECRET|FOCUS_SECRET|FOCUS_PRIVATE|PRIVATE_CATEGORY|goal-1|pyxis\.localhost/)
  assert.deepEqual(asFacts(messages).attention.signals,[{option:1,category:'earn',duration_ms:750},{option:2,category:'unknown',duration_ms:150}])
  assert.equal(asFacts(messages).available_relation,'goal_link_gap')
  return noTask
 }})
 assert.equal(calls,1)
 const plain=await coachWeekly('advice',{report:base,text:'Relat\u00f3rio.'},{generate:async()=>noTask})
 assert.doesNotMatch(plain.text,/registre o v.nculo no Pyxis/)
 assert.match(x.text,/n\u00e3o quer dizer que n\u00e3o houve avan\u00e7o/)
 assert.match(x.text,/Agentes marcaram 19 tarefas/)
 assert.match(x.text,/registre o v.nculo no Pyxis/)
 assert.deepEqual(x.mentorAnalysis.used.map(v=>v.kind),['pyxis_completions','pyxis_goal_links'])
 assert.equal(weeklyCoachingPrompt('advice',structuredClone(report),[]).length,2)
})


test('canonical client keeps weekly reasoning envelope and does not send private source fields',async t=>{
 let calls=0
 await withDatabase(t,{
  apiKey:'synthetic-no-network',readWeeklyAudit:async()=>reports(),readWeeklyTaskContext:async()=>tasks,
  fetchImpl:async(url,opts)=>{
   assert.ok(url.endsWith('/chat/completions'))
   const request=JSON.parse(opts.body)
   assert.equal(request.max_tokens,3000)
   assert.deepEqual(request.reasoning,{max_tokens:512,exclude:true})
   assert.deepEqual(request.response_format,{type:'json_object'})
   assert.equal(request.provider.zdr,true)
   assert.equal(request.provider.data_collection,'deny')
   assert.equal(request.provider.allow_fallbacks,false)
   assert.doesNotMatch(opts.body,/Farol|Estaleiro|pyxis\.localhost|no-network/)
   calls++
   return Response.json({choices:[{finish_reason:'stop',message:{content:mentorChoice()}}],
     model:request.model,provider:'Relace',usage:{prompt_tokens:580,completion_tokens:181,cost:0.0001}})
  }
 },async({db,id})=>{
  const x=await db.sendUserMessage(id,phrase)
  assert.equal(calls,1)
  assert.equal(trace(x).method,'model')
  assert.equal(x.assistantMessage.usage.costUsd,0.0001)
  const f=await db.sendUserMessage(id,'Quais tarefas atrasaram nesta semana?')
  assert.equal(trace(f).method,'rules')
  assert.equal(calls,1)
 })
})

test('a corrected goal preference can override a default recommendation only through an observed link',async()=>{
 const report=reports()
 const rows=[...tasks.slice(0,3),{...tasks[3],importance:6}]
 report.knowledge={vault:{status:'unavailable'},notes:{status:'unavailable'},ideas:{status:'unavailable'},
  goals:{status:'observed',count:1,items:[{goalId:'goal-personal',title:'PRIVATE_GOAL',linked:1,taskIds:[14]}]}}
 const preferred={id:'priority-today',source:'corrected',kind:'priority_goal',goalId:'goal-personal'}
 const execute=(r,p)=>coachWeekly('concerns',{report:r,text:'Relat\u00f3rio.'},{
  readTaskContext:async()=>rows,readProfile:async()=>({signals:[],preferences:[p]}),
  generate:async messages=>{
   assert.doesNotMatch(JSON.stringify(messages),/PRIVATE_GOAL|goal-personal|priority-today/)
   return mentorChoice()
  }})
 const x=await execute(report,preferred)
 assert.match(x.text,/Farol Azul/)
 assert.deepEqual(x.mentorAnalysis.used,[{kind:'profile',id:'priority-today',stage:'local_selection',targetId:14}])
 const noLink=structuredClone(report)
 noLink.knowledge.goals.items[0].taskIds=[]
 const y=await execute(noLink,preferred)
 assert.match(y.text,/Estaleiro/)
 assert.equal(y.mentorAnalysis.context.profile,'not_used')
 assert.deepEqual(y.mentorAnalysis.used,[])
 const guessed=await execute(report,{...preferred,source:'inferred'})
 assert.match(guessed.text,/Estaleiro/)
 assert.deepEqual(guessed.mentorAnalysis.used,[])
});


import {createWeeklyContractReader} from '../server/weeklyAudit.mjs'

test('legacy scheduled Focus observation is upgraded once and kept as one live observation',async()=>{
 const original=reports()
 const newer=structuredClone(original)
 delete newer.observation
 newer.sources.focus.attention={status:'observed',observed_ms:300,classified_ms:270,unclassified_ms:30,signals:[]}
 newer.sources.work_timer={status:'observed',confirmed_seconds:26}
 let count=0
 let release
 const wait=new Promise(r=>{release=r})
 const read=createWeeklyContractReader(async()=>original,async end=>{
   assert.equal(end,'2026-12-20'); count++; await wait;return newer
 },{now:()=>Date.parse('2026-12-20T14:59:00Z')})
 const both=Promise.all([read(),read()])
 release()
 const [a,b]=await both
 assert.equal(count,1)
 assert.deepEqual(a,b)
 assert.equal(a.observation.mode,'live')
 assert.equal(a.observation.checked_at,'2026-12-20T14:59:00.000Z')
 assert.equal(a.sources.work_timer.confirmed_seconds,26)
 assert.equal(original.sources.focus.attention,undefined)
 await read()
 assert.equal(count,1)
})

test('do not mix two windows, downgrade coverage, retry an old observation, or refresh a current schema',async()=>{
 const original=reports()
 original.sources.work_timer={status:'observed',confirmed_seconds:49}
 let snapshot=original
 let count=0
 const read=createWeeklyContractReader(async()=>snapshot,async()=>{
   count++
   const live=structuredClone(original);delete live.observation
   live.sources.focus.attention={status:'observed',observed_ms:300,classified_ms:270,unclassified_ms:30,signals:[]}
   if(count===1)live.window.from_inclusive='2026-12-12T00:00:00-03:00'
   if(count===2)live.sources.work_timer={status:'unavailable'}
   return live
 },{now:()=>Date.parse('2026-12-20T14:59:00Z')})
 assert.equal(await read(),original)
 assert.equal(await read(),original)
 assert.equal(count,1)
 snapshot={...original,observation:{...original.observation,checked_at:'2026-12-20T10:44:00-03:00'}}
 assert.equal(await read(),snapshot)
 assert.equal(count,2)
 const modern=structuredClone(original)
 modern.sources.focus.attention={status:'unavailable',reason:'source_unavailable',observed_ms:null,classified_ms:null,unclassified_ms:null,signals:[]}
 snapshot=modern
 assert.equal(await read(),modern)
 assert.equal(count,2)
 snapshot={...original,observation:{...original.observation,mode:'previous'}}
 assert.equal(await read(),snapshot)
 assert.equal(count,2)
})


test('a pending weekly turn never supplies private context to a concurrent ordinary turn',async t=>{
 let markWeekly, releaseMentor
 const weeklyStarted=new Promise(r=>{markWeekly=r})
 const allowMentor=new Promise(r=>{releaseMentor=r})
 const payloads=[]
 await withDatabase(t,{
  readWeeklyAudit:async()=>reports(),readWeeklyTaskContext:async()=>tasks,
  llmClient:{
   embed:async text=>{payloads.push(text);return [1,0]},
   generateText:async(messages,opts)=>{
    const raw=JSON.stringify(messages)
    payloads.push(raw)
    if(opts.task==='weekly_judgment'){markWeekly();await allowMentor;return mentorChoice()}
    return opts.stage==='reply'?'Resposta do turno normal.':'[]'
   },
  },
 },async({db,id})=>{
  const pending=db.sendUserMessage(id,phrase+' PESSOAL_NA_REVISAO')
  try{
   await weeklyStarted
   const other=await db.sendUserMessage(id,'SEGUNDO_TURNO_PUBLICO sobre chocolate.')
   assert.match(other.assistantMessage.text,/turno normal/)
   assert.equal(db.chats().find(c=>c.id===id).messages.filter(m=>m.weeklyLocalRequest===true).length,1)
  }finally{releaseMentor()}
  const weekly=await pending
  assert.equal(weekly.assistantMessage.weeklyRequestId,weekly.userMessage.id)
  assert.match(weekly.assistantMessage.text,/Estaleiro rubrica/)
  const after=payloads.length
  await db.sendUserMessage(id,'TERCEIRO_TURNO_PUBLICO sobre bolo.')
  const recorded=db.chats().find(c=>c.id===id).messages
  assert.equal(recorded.filter(m=>m.author==='user').length,3)
  assert.equal(recorded.filter(m=>m.author==='assistant').length,3)
  assert.ok(payloads.slice(after).some(p=>p.includes('SEGUNDO_TURNO_PUBLICO')))
  for(const outbound of payloads)assert.doesNotMatch(outbound,/PESSOAL_NA_REVISAO|Estaleiro rubrica/)
 })
})
