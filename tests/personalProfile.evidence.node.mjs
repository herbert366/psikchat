import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'
import { recordHypothesis } from '../server/personalProfile.mjs'
import { projectPersonalProfileEvidence } from '../server/personalProfileEvidence.mjs'

const route='/api/personal-profile'
const goalUrl='http://pyxis.localhost/?tela=perfil&aba=progresso'
const window={
  from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife',
}
const checkedAt='2026-12-20T15:00:00Z'
const fresh=()=>({
  version:1,window,observation:{mode:'scheduled',checked_at:checkedAt},
  sources:{
    focus:{status:'observed',history_totals_ms:{earn:3600000,neutral:4200000,spend:0},attention:{
      status:'observed',classified_ms:7800000,observed_ms:7800000,unclassified_ms:0,
      signals:[{kind:'site',subject:'NO_RAW_FOCUS_SITE.invalid',category:'earn',duration_ms:3600000}],
    }},
    work_timer:{status:'observed',confirmed_seconds:5100,closed_interval_count:3,excluded_active_or_interrupted:1,invalid_record_count:0},
    pyxis:{status:'observed',current_goals:{count:1,invalid_records:0,ids:['private-goal-id']}},
  },
  knowledge:{
    vault:{status:'observed',items:[{title:'NO_RAW_VAULT_TITLE',description:'NO_RAW_VAULT_TEXT',
      description_status:'explicit_frontmatter',url:'obsidian://open?vault=Mind&file=Private'}]},
    pyxis:{
      drafts_and_ideas_created_in_window:{note:{status:'observed',count:1,references:[{title:'NO_RAW_NOTE_TITLE'}]}},
      task_completion_evidence:{status:'observed',count:3,references:[{title:'NO_RAW_PYXIS_TASK'}]},
      current_goal_task_links:{status:'observed',goal_count:1,completed_with_current_link:0,
        excluded_later_goal_change:1,url:goalUrl,references:[{goal_id:'NO_RAW_GOAL_ID',title:'Aprender edição',
          linked_task_count:2,linked_completions_in_window:0,tasks:[{task_id:19,title:'NO_RAW_LINKED_TASK'}]}]},
    },
  },
})

async function app(t, collectAudit) {
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'psyk-profile-evidence-'))
  const dbPath=path.join(folder,'test.sqlite')
  let calls=0
  let runtime
  t.after(async()=>{
    if(runtime) {
      runtime.server.closeAllConnections()
      if(runtime.server.listening) await new Promise(resolve=>runtime.server.close(resolve))
      runtime.runtimeDb.close()
    }
    await fs.rm(folder,{recursive:true,force:true})
  })
  runtime=await createPsykChatRuntime({dbPath,collectAudit,llmClient:{
    async generateText(){calls++;throw Error('unexpected model')},
    async embed(){calls++;throw Error('unexpected embedding')},
  }})
  runtime.server.listen(0,'127.0.0.1')
  await once(runtime.server,'listening')
  const origin='http://127.0.0.1:'+runtime.server.address().port
  return {origin,dbPath,server:runtime.server,modelCalls:()=>calls,
    get:(p=route)=>fetch(origin+p),
    change:(data,p=route)=>fetch(origin+p,{method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(data)}),
  }
}

test('project one valid observed window, local goal links, measured zeros and units; no score or private sources', ()=>{
  const shape=projectPersonalProfileEvidence({version:1,axes:[]},fresh())
  const ev=shape.evidence
  assert.equal(ev.status,'observed')
  assert.equal(ev.checkedAt,checkedAt)
  assert.deepEqual(ev.observations.at(-1).facts.notes, [], 'no note outside the projected period')
  assert.equal(ev.windowCount,1)
  assert.deepEqual(ev.window,{from:window.from_inclusive,to:window.to_exclusive,zone:window.zone})
  assert.deepEqual(ev.coverage,{observed:4,partial:0,unavailable:0})
  const [focus,timer,goals]=ev.observations
  assert.deepEqual(focus.facts,{earnMs:3600000,neutralMs:4200000,spendMs:0,unclassifiedMs:0,scope:'economic_categories_not_attendance'})
  assert.equal(focus.unit,'ms')
  assert.equal(timer.facts.confirmedSeconds,5100)
  assert.equal(timer.unit,'s')
  assert.equal(goals.period,'current_links')
  assert.equal(goals.unit,'count')
  assert.deepEqual(goals.links,[{label:'Objetivos e progresso no Pyxis',url:goalUrl}])
  assert.deepEqual(goals.facts.goals,[{label:'Aprender edição',linkedTasks:2,linkedCompletions:0,status:'observed'}])
  assert.equal(goals.facts.excludedLaterGoalChange,1)
  assert.doesNotMatch(JSON.stringify(shape),/NO_RAW|obsidian:|private-goal-id|score|rating/i)
})

test('Vault shows weekly metadata locally and never invents ratings or note descriptions',async t=>{
  const raw=fresh()
  raw.knowledge.vault={
    status:'observed', created_count:1, modified_count:0,
    themes:{status:'observed',group_count:1,references:[{label:'planejamento',count:1}]},
    items:[
      {title:'Nota sintética',created_in_period:true,description:'Descrição explícita',description_status:'explicit_frontmatter',
       body:'NO_BODY',tags:['planejamento'],recorded_created_date:'2026-12-13',url:'obsidian://open?vault=Fixture&file=Note'},
      {title:'Outra nota',modified_in_period:true,description:'NO_UNVERIFIED_DESCRIPTION',description_status:'not_read',url:'https://example.invalid'},
      {title:'NO_OUT_OF_PERIOD',url:'obsidian://open?vault=Fixture&file=Hidden'},
    ],
  }
  const h=await app(t,async()=>raw)
  const {axes,evidence}=await (await h.get(route+'?view=evidence')).json()
  const vault=evidence.observations.find(x=>x.id==='vault_notes')
  assert.deepEqual(vault.facts,{
    createdCount:1,modifiedCount:0,themeStatus:'observed',themes:[{label:'planejamento',count:1}],
    notes:[
      {title:'Nota sintética',created:true,modified:false,description:'Descrição explícita',
       tags:['planejamento'],date:'2026-12-13',url:'obsidian://open?vault=Fixture&file=Note'},
      {title:'Outra nota',created:false,modified:true,description:'',tags:[],date:'',url:''},
    ],
  })
  assert.doesNotMatch(JSON.stringify(evidence),/NO_BODY|NO_UNVERIFIED_DESCRIPTION|NO_OUT_OF_PERIOD|example.invalid/)
  assert(axes.every(axis=>axis.rating===null&&axis.coverage.hasEvidence===false))
  assert.equal(h.modelCalls(),0)
})

test('partial and unavailable evidence cannot turn absent measures into observed zeros', ()=>{
  const raw=fresh()
  raw.sources.focus.attention={status:'partial',unclassified_ms:0}
  raw.sources.work_timer={status:'no_confirmed_intervals',confirmed_seconds:0,closed_interval_count:0,excluded_active_or_interrupted:1,invalid_record_count:0}
  delete raw.knowledge.pyxis.current_goal_task_links
  const value=projectPersonalProfileEvidence({version:1,axes:[]},raw).evidence
  assert.equal(value.status,'partial')
  assert.deepEqual(value.coverage,{observed:1,partial:2,unavailable:1})
  assert.equal(value.observations[0].facts.earnMs,3600000)
  assert.equal(value.observations[0].facts.unclassifiedMs,null)
  assert.equal(value.observations[1].facts.confirmedSeconds,null)
  assert.equal(value.observations[1].facts.closedIntervals,0)
  assert.equal(value.observations[2].facts.goalCount,1)
  assert.equal(value.observations[2].facts.linkedCompletions,null)
  assert.deepEqual(value.observations[2].links,[])
  raw.sources.focus={status:'no_observed_activity',history_totals_ms:{earn:0,neutral:0,spend:0}}
  delete raw.sources.pyxis
  raw.knowledge.pyxis.current_goal_task_links={status:'observed',url:goalUrl}
  delete raw.knowledge.vault
  const unavailable=projectPersonalProfileEvidence({version:1,axes:[]},raw).evidence
  assert.equal(unavailable.windowCount,0)
  assert.equal(unavailable.status,'unavailable')
  assert.equal(unavailable.observations[0].facts.earnMs,null)
})

test('the integrated route is optional, loopback local, and reuses one in-flight auditor read', async t=>{
  let collects=0, start, finish
  const begun=new Promise(resolve=>{start=resolve})
  const block=new Promise(resolve=>{finish=resolve})
  const h=await app(t,async()=>{collects++;start();await block;return fresh()})
  const plain=await h.get()
  assert.equal(plain.status,200)
  assert.equal((await plain.json()).evidence,undefined)
  assert.equal((await h.get(route+'?view=evidence&history=decision')).status,400)
  assert.equal((await h.get(route+'?view=unknown')).status,400)
  assert.equal(await h.change({axis:'decision'},route+'?view=evidence').then(r=>r.status),400)
  assert.equal((await fetch(h.origin+route+'?view=evidence',{headers:{Origin:'http://example.invalid'}})).status,403)
  assert.equal(collects,0)
  const fetchEvidence=h.get(route+'?view=evidence')
  await begun
  const sharedRequest=new Promise(resolve=>h.server.prependOnceListener('request',resolve))
  const simultaneously=h.get('/api/auditor/semana')
  await sharedRequest
  finish()
  const [profile,audit]=await Promise.all([fetchEvidence,simultaneously])
  assert.equal(profile.status,200)
  assert.equal(profile.headers.get('cache-control'),'no-store')
  assert.equal(audit.status,200)
  assert.equal((await profile.json()).evidence.windowCount,1)
  assert.equal(collects,1)
  assert.equal(h.modelCalls(),0)
})

test('a correction made during collection wins over the saved hypothesis, including on subsequent reload', async t=>{
  let start, finish, collects=0
  const begun=new Promise(resolve=>{start=resolve})
  const block=new Promise(resolve=>{finish=resolve})
  const h=await app(t,async()=>{if(++collects===1){start();await block}return fresh()})
  const hint={axis:'work_style',expectedRevision:0,text:'Hipótese anterior',evidence:['Rótulo local revisável']}
  assert.equal(recordHypothesis({dbPath:h.dbPath,input:hint}).applied,true)
  const pending=h.get(route+'?view=evidence')
  await begun
  const saved=await h.change({axis:'work_style',expectedRevision:1,action:'correct',text:'Correção humana'})
  assert.equal(saved.status,200)
  finish()
  const result=await (await pending).json()
  const axis=result.axes.find(a=>a.id==='work_style')
  assert.equal(axis.source,'corrected')
  assert.equal(axis.text,'Correção humana')
  assert.equal(axis.rating,null)
  assert.deepEqual(result.evidence.hypotheses,[])
  const reload=await (await h.get(route+'?view=evidence')).json()
  assert.equal(reload.axes.find(a=>a.id==='work_style').revision,2)
  const history=await (await h.get(route+'?history=work_style')).json()
  assert.equal(history.history.find(a=>a.revision===1).text,hint.text)
  assert.equal(h.modelCalls(),0)
})

test('source failure leaves an active local hypothesis reviewable; previous evidence keeps its own period', async t=>{
  let fail=true
  const h=await app(t,async()=>{
    if(fail) throw Error('unavailable fixture')
    const data=fresh()
    data.observation.mode='previous'
    return data
  })
  recordHypothesis({dbPath:h.dbPath,input:{axis:'learning',expectedRevision:0,text:'Hipótese à espera de revisão',evidence:['Fonte local, sem confirmação']}})
  const missing=await h.get(route+'?view=evidence')
  assert.equal(missing.status,200)
  const noEvidence=(await missing.json()).evidence
  assert.equal(noEvidence.status,'unavailable')
  assert.equal(noEvidence.window,null)
  assert.equal(noEvidence.windowCount,0)
  assert.equal(noEvidence.hypotheses[0].axis,'learning')
  assert.equal(noEvidence.hypotheses[0].evidenceStatus,'local_labels')
  assert.deepEqual(noEvidence.hypotheses[0].evidence,['Fonte local, sem confirmação'])
  fail=false
  const previous=(await (await h.get(route+'?view=evidence')).json()).evidence
  assert.equal(previous.status,'previous')
  assert.equal(previous.checkedAt,checkedAt)
  assert.equal(previous.window.from,window.from_inclusive)
  assert.equal(h.modelCalls(),0)
})
