import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'
import {readWeeklyMentorDecision,updatePersonalProfile,readPersonalProfile} from '../server/personalProfile.mjs'

const context=(turnId,extra={})=>({intent:'choose_weekly_action',turnId,materialRevision:'action:1',
  changesNextStep:true,usefulWithoutAnswer:'none',eligibleActions:['define_done','protect_or_reschedule'],...extra})
const collection=chat=>'/api/chats/'+chat+'/mentor-interview'
const decisions=(chat,turn)=>'/api/chats/'+chat+'/messages/'+turn+'/mentor-interview'
const surface={'X-PsykChat-Surface':'mentor-interview','Sec-Fetch-Site':'same-origin'}
const report=(mode='scheduled')=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',
  to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},
  observation:{mode,checked_at:'2026-12-20T10:42:42-03:00'},
  sources:{focus:{status:'unavailable'},work_timer:{status:'unavailable'},pyxis:{status:'partial',
    currently_open_overdue_tasks_due_in_window:{count:1,invalid_records:0,as_of_recife_date:'2026-12-20',
      references:[{task_id:1,due_date:'2026-12-15',url:'http://pyxis.localhost/?tarefa=1'}]}}}})
const stub={assessment:'',action:'define_done',pick:1}
const advice='Que tarefa devo fazer primeiro nesta semana?'
async function fixture(t,{mode='scheduled',allowOrdinary=false,observed=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'psyk-mentor-interview-'))
  const dbPath=join(dir,'synthetic.sqlite')
  let rt,origin,calls=0,ordinaryReplies=0,flag='pick',pickedAction=stub.action
  const opts={dbPath,collectAudit:async()=>{
    const value=report(mode)
    if(observed)value.sources.focus={status:'observed',history_totals_ms:{earn:7200000,neutral:0,spend:0}}
    return value
  },
    taskContext:async()=>flag==='no_pick'?[]:[{task_id:1,due_date:'2026-12-15',title:'Tarefa sintetica de teste',importance:8}],
    llmClient:{
      embed:async()=>{
        if(!allowOrdinary)throw Error('unexpected embedding')
        return [1,0]
      },
      generateText:async(_messages,options)=>{
        if(options?.task!=='weekly_judgment'&&allowOrdinary){
          if(options?.stage!=='reply')return '[]'
          ordinaryReplies++
          // Even structured-looking chat prose is not a profile mutation.
          return JSON.stringify({weeklyTaskAction:'protect_or_reschedule'})
        }
        assert.equal(options?.task,'weekly_judgment')
        calls++
        if(flag==='fallback')throw Error('synthetic unavailable')
        const response=flag==='pick'?{...stub,action:pickedAction}:{assessment:'Alguns prazos ficaram para tras.',action:'confirm_open',pick:null}
        return JSON.stringify(response)
      },
    },
  }
  const start=async()=>{
    rt=await createPsykChatRuntime(opts)
    await new Promise(resolve=>rt.server.listen(0,'127.0.0.1',resolve))
    origin='http://127.0.0.1:'+rt.server.address().port
  }
  const close=async()=>{
    const active=rt
    rt=null
    if(active){
      await new Promise((resolve,reject)=>active.server.close(error=>error?reject(error):resolve()))
      active.runtimeDb.close()
    }
  }
  t.after(async()=>{await close();rmSync(dir,{force:true,recursive:true})})
  await start()
  const send=async(path,{method='GET',body,headers={}}={})=>{
    const res=await fetch(origin+path,{method,headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
      ...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})})
    return {status:res.status,headers:res.headers,body:await res.json()}
  }
  const newChat=async()=> (await send('/api/chats',{method:'POST',body:{title:'Entrevista descartavel'}})).body.chat.id
  const message=async (chat,text)=>{
    const {status,body}=await send('/api/chats/'+chat+'/messages',{method:'POST',body:{
      text,mentorInterview:{eligibleActions:['define_done','protect_or_reschedule']},
    }})
    assert.equal(status,200)
    assert.equal(body.assistantMessage.mentorInterview,undefined)
    assert.equal(body.assistantMessage.mentorInterviewBasis,undefined)
    return body.assistantMessage
  }
  const turn=async chat=>(await message(chat,advice)).id
  return {dbPath,send,newChat,turn,message,origin:()=>origin,model:()=>calls,ordinaryReplies:()=>ordinaryReplies,setJudgment:x=>{flag=x},setPickAction:x=>{pickedAction=x},
    issue:(...args)=>rt.runtimeDb.issueMentorInterview(...args),
    read:chat=>send(collection(chat),{headers:surface}),
    reply:(chat,turn,body,headers={})=>send(decisions(chat,turn),{method:'POST',body,
      headers:{...surface,Origin:origin,...headers}}),
    restart:async()=>{await close();await start()},
  }
}
const remember=(offer,choice='define_done')=>({offerId:offer.id,action:'remember',choice})

test('default off, private same-origin, and strict existing conversation/turn public identity',async t=>{
  const f=await fixture(t)
  const a=await f.newChat(),b=await f.newChat(),m=await f.turn(a),other=await f.turn(b)
  assert.deepEqual((await f.read(a)).body,{status:'none'})
  assert.equal(f.issue(a,m,context(other)).status,'invalid_context')
  assert.equal(f.issue(a,m,context(m,{usefulWithoutAnswer:'conditional'})).status,'none')
  assert.equal(f.issue(a,m,context(m,{changesNextStep:false})).status,'none')
  assert.equal(f.issue(a,m,context(m,{eligibleActions:['define_done']})).status,'none')
  assert.equal(f.issue(b,m,context(m)).status,'not_found')
  assert.equal(f.issue(a,'1',context('1')).status,'not_found')
  const {offer}=f.issue(a,m,context(m,{discardThis:'PRIVATE_UNSCOPED_INPUT'}))
  assert.equal(offer.turnId,m)
  assert.deepEqual(f.issue(a,m,context(m,{materialRevision:'action:2'})),{status:'open',offer})
  const shown=await f.read(a)
  assert.deepEqual(shown.body,{status:'open',offer})
  assert.equal(shown.headers.get('access-control-allow-origin'),null)
  assert.equal(shown.headers.get('cache-control'),'no-store')
  const normal=await f.send('/api/chats/'+a)
  assert(!JSON.stringify(normal.body).includes('mentorInterview'))
  assert(!JSON.stringify(normal.body).includes('PRIVATE_UNSCOPED_INPUT'))
  assert(!JSON.stringify(normal.body).includes('action:1'))
  assert.equal((await f.send(collection(a))).status,403)
  assert.equal((await f.send(collection(a),{headers:{...surface,'Sec-Fetch-Site':'cross-site'}})).status,403)
  assert.equal((await f.reply(a,m,remember(offer),{Origin:'http://foreign.localhost'})).status,403)
  assert.equal((await f.reply(a,m,remember(offer),{'X-Forwarded-For':'5.5.5.5'})).status,403)
  assert.equal((await f.reply(b,m,remember(offer))).status,404)
  assert.equal((await f.reply(a,other,remember(offer))).status,404)
  assert.equal((await f.reply(a,randomUUID(),remember(offer))).status,404)
  assert.equal((await f.reply(a,'1',remember(offer))).status,404)
  assert.equal((await f.reply(a,m,{offerId:offer.id,action:'remember',choice:'texto livre'})).status,400)
  assert.equal((await f.reply(a,m,{...remember(offer),context:{intent:'revise_weekly_action'}})).status,400)
  assert.equal((await f.reply(a,m,'x'.repeat(3000))).status,413)
  assert.equal((await f.reply(a,m,{...remember(offer),offerId:'foreign'})).status,409)
  assert.equal((await f.read(a)).body.status,'open')
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{revision:0,choice:null,source:null})
  assert.equal(f.model(),2)
})

test('skip persists across reopens and conversations by material revision without creating profile rows',async t=>{
  const f=await fixture(t)
  const legacy1=await f.newChat(),legacy2=await f.newChat()
  const a=await f.newChat(),m=await f.turn(a)
  const probe=new DatabaseSync(f.dbPath)
  try {
    const write=probe.prepare('UPDATE chats SET history_chat_json=? WHERE public_uuid=?')
    write.run('[314,null,"old primitive"]',legacy1)
    write.run('old corrupted history',legacy2)
  } finally {probe.close()}
  const {offer}=f.issue(a,m,context(m))
  const skip={offerId:offer.id,action:'skip'}
  const first=await f.reply(a,m,skip)
  assert.deepEqual(first.body,{status:'skipped',profileChanged:false})
  await f.restart()
  assert.deepEqual((await f.read(a)).body,{status:'skipped'})
  assert.deepEqual((await f.reply(a,m,skip)).body,{status:'skipped',profileChanged:false,duplicate:true})
  assert.equal((await f.reply(a,m,remember(offer))).status,409)
  const b=await f.newChat(),n=await f.turn(b)
  assert.deepEqual(f.issue(b,n,context(n)),{status:'skipped'})
  assert.deepEqual((await f.read(b)).body,{status:'none'})
  const changed=f.issue(b,n,context(n,{materialRevision:'action:2'}))
  assert.equal(changed.status,'open')
  const next=await f.turn(b)
  assert.equal((await f.reply(b,n,remember(changed.offer))).status,409,'a newer turn makes an unanswered offer stale')
  assert.equal((await f.read(b)).body.status,'none')
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).revision,0)
  const db=new DatabaseSync(f.dbPath,{readOnly:true})
  try {assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_profile_revisions'").get(),undefined)}
  finally {db.close()}
  assert.notEqual(next,n)
  assert.equal(f.model(),3)
})

test('remember and its history receipt commit atomically; retries, stale offers and explicit correction stay scoped',async t=>{
  const f=await fixture(t)
  const a=await f.newChat(),m=await f.turn(a)
  // Pre-existing broad profile content must be preserved and not exposed.
  updatePersonalProfile({dbPath:f.dbPath,input:{axis:'decision',expectedRevision:0,action:'declare',
    text:'Prosa privada não exportada',rating:4,evidence:['FONTE_PRIVADA_SYNTH']}})
  const {offer}=f.issue(a,m,context(m))
  assert.equal(offer.expectedRevision,1)
  assert(!JSON.stringify(offer).includes('FONTE_PRIVADA_SYNTH'))
  const probe=new DatabaseSync(f.dbPath)
  try {
    probe.exec("CREATE TRIGGER fixture_fail_receipt BEFORE UPDATE OF decision_json ON mentor_interview_turns WHEN "+
      "instr(NEW.decision_json,'\"state\":\"saved\"')>0 BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END;")
    const failed=await f.reply(a,m,remember(offer))
    assert.deepEqual(failed.body,{status:'interview_temporarily_unavailable'})
    assert.equal(failed.status,503)
    assert.equal((await f.read(a)).body.status,'open')
    assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{revision:1,choice:null,source:null})
    probe.exec('DROP TRIGGER fixture_fail_receipt')
  } finally {probe.close()}
  const responses=await Promise.all([f.reply(a,m,remember(offer)),f.reply(a,m,remember(offer))])
  assert(responses.every(x=>x.status===200))
  assert.equal(responses.filter(x=>x.body.duplicate===true).length,1)
  assert(responses.every(x=>x.body.status==='saved'&&x.body.revision===2))
  await f.restart()
  assert.deepEqual((await f.read(a)).body,{status:'saved'})
  assert.equal((await f.reply(a,m,remember(offer))).body.duplicate,true)
  assert.equal((await f.reply(a,m,remember(offer,'protect_or_reschedule'))).status,409)
  const n=await f.turn(a)
  assert.deepEqual(f.issue(a,n,context(n)),{status:'none'})
  const rev=f.issue(a,n,context(n,{intent:'revise_weekly_action',materialRevision:'action:2'}))
  assert.equal(rev.status,'open')
  const saved=(await f.reply(a,n,remember(rev.offer,'protect_or_reschedule'))).body
  assert.deepEqual(saved,{status:'saved',profileChanged:true,revision:3,choice:'protect_or_reschedule'})
  const p=readPersonalProfile({dbPath:f.dbPath,historyAxis:'decision'})
  assert.equal(p.history.length,3)
  assert.deepEqual([p.history[0].text,p.history[0].rating,p.history[0].evidence],
    ['Prosa privada não exportada',4,['FONTE_PRIVADA_SYNTH']])
  assert.equal(p.history[0].weeklyTaskActionSource,'corrected')
  assert.equal(f.model(),2)
})


test('server cannot issue from factual recap/mention, fallback, nondecisive advice, stale audit or the wrong request',async t=>{
  const f=await fixture(t)
  const chat=await f.newChat()
  const fact=await f.message(chat,'Como foi esta semana? A entrevista foi bem?')
  assert.equal(fact.mentorAnalysis.method,'rules')
  assert.equal(f.issue(chat,fact.id,context(fact.id)).status,'not_eligible')
  assert.equal(f.model(),0)
  assert.deepEqual((await f.read(chat)).body,{status:'none'})

  f.setJudgment('fallback')
  const fallback=await f.message(chat,advice)
  assert.equal(fallback.mentorAnalysis.method,'fallback')
  assert.match(fallback.text,/Tarefa sintetica de teste/)
  assert.equal(f.issue(chat,fallback.id,context(fallback.id)).status,'not_eligible')

  f.setJudgment('no_pick')
  const noPick=await f.message(chat,advice)
  assert.equal(noPick.mentorAnalysis.method,'model')
  assert.equal(f.issue(chat,noPick.id,context(noPick.id)).status,'not_eligible')

  f.setJudgment('pick')
  const selected=await f.message(chat,advice)
  const db=new DatabaseSync(f.dbPath)
  try {
    const history=db.prepare('SELECT history_chat_json AS messages FROM chats WHERE public_uuid=?').get(chat).messages
    const rows=JSON.parse(history)
    const saved=rows.find(m=>m.id===selected.id)
    assert.equal(saved.mentorInterviewBasis,undefined)
    const basis=db.prepare('SELECT task_id,due_date FROM mentor_interview_turns WHERE turn_uuid=?').get(selected.id)
    assert.deepEqual({...basis},{task_id:1,due_date:'2026-12-15'})
    const put=db.prepare('UPDATE chats SET history_chat_json=? WHERE public_uuid=?')
    const linked=saved.weeklyRequestId
    saved.weeklyRequestId=rows.find(m=>m.author==='user').id
    put.run(JSON.stringify(rows),chat)
    assert.equal(f.issue(chat,selected.id,context(selected.id)).status,'not_eligible')
    saved.weeklyRequestId=linked
    const ref=saved.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0]
    const date=ref.due_date
    ref.due_date='2026-12-16'
    put.run(JSON.stringify(rows),chat)
    assert.equal(f.issue(chat,selected.id,context(selected.id)).status,'not_eligible')
    ref.due_date=date
    put.run(JSON.stringify(rows),chat)
  } finally {db.close()}
  assert.equal(f.issue(chat,selected.id,context(selected.id)).status,'open')
  assert.equal(f.model(),3,'exactly three stub calls for advice, none for factual or offer operations')

  const staleAudit=await fixture(t,{mode:'previous'})
  staleAudit.setJudgment('no_pick')
  const staleChat=await staleAudit.newChat(),staleTurn=await staleAudit.turn(staleChat)
  assert.equal(staleAudit.issue(staleChat,staleTurn,context(staleTurn)).status,'not_eligible')
  assert.equal(staleAudit.model(),1)
})


test('only an explicit authorized typed correction informs the next weekly action, with provenance and no onboarding',async t=>{
  const f=await fixture(t,{allowOrdinary:true,observed:true})
  const chat=await f.newChat()
  const correctionText='Quero corrigir: prefiro reservar tempo, não quebrar as tarefas.'
  const ordinary=await f.message(chat,correctionText)
  assert.match(ordinary.text,/weeklyTaskAction/)
  assert.equal(f.ordinaryReplies(),1)
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{revision:0,choice:null,source:null})
  assert.equal((await f.reply(chat,ordinary.id,{offerId:'invented',action:'remember',
    choice:'protect_or_reschedule'})).status,404)
  assert.deepEqual((await f.read(chat)).body,{status:'none'})

  const patch=(input,origin=f.origin())=>f.send('/api/personal-profile',{
    method:'PATCH',body:{axis:'decision',...input},
    headers:{Origin:origin,'Sec-Fetch-Site':'same-origin'},
  })
  const broad=await patch({action:'declare',expectedRevision:0,text:correctionText,evidence:['LOCAL_ONLY_SOURCE']})
  assert.equal(broad.status,200)
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{revision:1,choice:null,source:null})
  const first=await f.message(chat,advice)
  assert.match(first.text,/defina o menor resultado/i,'observation and broad prose never override the weekly default')
  assert.equal(f.model(),1)
  assert.equal(first.mentorAnalysis.used.some(x=>x.kind==='profile'&&x.stage==='local_render'),false)
  assert.deepEqual((await f.read(chat)).body,{status:'none'},'a valid advice turn does not itself create an interview')
  assert.equal(f.issue(chat,first.id,context(first.id,{usefulWithoutAnswer:'conditional'})).status,'none')
  assert.equal(f.issue(chat,first.id,context(first.id,{changesNextStep:false})).status,'none')
  assert.equal(f.model(),1,'checking whether to ask must not call the model')

  const typed={action:'correct',expectedRevision:1,weeklyTaskAction:'protect_or_reschedule'}
  assert.equal((await patch(typed,'http://foreign.localhost')).status,403)
  assert.equal((await patch({...typed,action:'hypothesize'})).status,400)
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{revision:1,choice:null,source:null})
  const accepted=await patch(typed)
  assert.equal(accepted.status,200)
  assert.equal(accepted.body.axis.weeklyTaskActionSource,'corrected')
  assert.equal(accepted.body.axis.text,correctionText)
  assert.deepEqual(accepted.body.axis.evidence,['LOCAL_ONLY_SOURCE'])
  assert.equal((await patch(typed)).status,409,'the existing revision guard rejects a stale correction')
  await f.restart()

  const second=await f.message(chat,advice)
  assert.match(second.text,/priorizaria fechar esse cart.o/i)
  assert(second.mentorAnalysis.used.some(x=>x.kind==='profile'&&x.stage==='local_render'&&
    x.id==='profile:decision:weekly_task_action:v2'&&x.targetId===1))
  assert(!JSON.stringify(second).includes(correctionText))
  assert(!JSON.stringify(second).includes('LOCAL_ONLY_SOURCE'))
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),{
    revision:2,choice:'protect_or_reschedule',source:'corrected',
  })
  assert.deepEqual((await f.read(chat)).body,{status:'none',correction:{turnId:second.id}})
  assert.equal(f.model(),2,'only the two simulated weekly judgments run')
})


test('manual review correction opens only for material preference use; stale, replay and scope remain protected',async t=>{
  const f=await fixture(t)
  const chat=await f.newChat(), other=await f.newChat()
  const openRequest={action:'open_correction'}
  updatePersonalProfile({dbPath:f.dbPath,input:{axis:'decision',expectedRevision:0,action:'declare',
    weeklyTaskAction:'protect_or_reschedule',text:'SYNTH_PRIVATE_DESC'}})
  const fact=await f.message(other,'Como foi esta semana?')
  assert.deepEqual((await f.read(other)).body,{status:'none'})
  assert.equal((await f.reply(other,fact.id,openRequest)).status,404)
  f.setJudgment('fallback')
  const fallback=await f.turn(chat)
  assert.deepEqual((await f.read(chat)).body,{status:'none'})
  assert.equal((await f.reply(chat,fallback,openRequest)).status,404)
  f.setJudgment('pick')
  f.setPickAction('protect_or_reschedule')
  const unchangedAdvice=await f.turn(chat)
  assert.deepEqual((await f.read(chat)).body,{status:'none'})
  assert.equal((await f.reply(chat,unchangedAdvice,openRequest)).status,409)
  f.setPickAction('define_done')
  const current=await f.turn(chat)
  assert.deepEqual((await f.read(chat)).body,{status:'none',correction:{turnId:current}})
  assert.equal((await f.reply(chat,current,{...openRequest,choice:'define_done'})).status,400)
  assert.equal((await f.reply(chat,current,openRequest,{Origin:'http://foreign.localhost'})).status,403)
  assert.equal((await f.reply(other,current,openRequest)).status,404)
  const started=await f.reply(chat,current,openRequest)
  assert.equal(started.status,200)
  assert.equal(started.body.status,'open')
  assert.equal(started.body.offer.presentation,'correction')
  assert.equal(started.body.offer.turnId,current)
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).revision,1,'opening is not consent')
  const replayOpen=await f.reply(chat,current,openRequest)
  assert.deepEqual(replayOpen.body,started.body)
  await f.restart()
  assert.deepEqual((await f.read(chat)).body,started.body)
  assert.deepEqual((await f.read(other)).body,{status:'none'})
  for(const id of [chat,other]){
    const generic=JSON.stringify((await f.send('/api/chats/'+id)).body)
    assert(!generic.includes(started.body.offer.id))
    assert(!generic.includes('SYNTH_PRIVATE_DESC'))
  }

  const old=remember(started.body.offer)
  // A newer profile revision revokes the current capability.
  updatePersonalProfile({dbPath:f.dbPath,input:{axis:'decision',expectedRevision:1,action:'correct',rating:5}})
  assert.equal((await f.reply(chat,current,old)).status,409)
  const fresh=await f.turn(chat)
  const next=(await f.reply(chat,fresh,openRequest)).body
  assert.equal(next.status,'open')
  const selected=await f.reply(chat,fresh,remember(next.offer))
  assert.deepEqual(selected.body,{status:'saved',profileChanged:true,revision:3,choice:'define_done'})
  await f.restart()
  assert.deepEqual((await f.read(chat)).body,{status:'saved'})
  assert.deepEqual((await f.reply(chat,fresh,remember(next.offer))).body,{...selected.body,duplicate:true})
  assert.equal((await f.reply(chat,fresh,remember(next.offer,'protect_or_reschedule'))).status,409)
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).revision,3)
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).source,'corrected')
  assert.equal(f.model(),4,'only simulated advice uses model stub, never correction or replay')
})


test('manually skipped correction stays one chat/material wide across restart',async t=>{
  const f=await fixture(t)
  const a=await f.newChat(), b=await f.newChat()
  const start={action:'open_correction'}
  updatePersonalProfile({dbPath:f.dbPath,input:{axis:'decision',expectedRevision:0,action:'declare',
    weeklyTaskAction:'protect_or_reschedule'}})
  const aTurn=await f.turn(a),bTurn=await f.turn(b)
  assert.deepEqual((await f.read(a)).body,{status:'none',correction:{turnId:aTurn}})
  assert.deepEqual((await f.read(b)).body,{status:'none',correction:{turnId:bTurn}})
  const first=(await f.reply(a,aTurn,start)).body.offer
  const second=(await f.reply(b,bTurn,start)).body.offer
  assert.notEqual(first.id,second.id)
  const profile=readWeeklyMentorDecision({dbPath:f.dbPath})
  assert.deepEqual((await f.reply(a,aTurn,{action:'skip',offerId:first.id})).body,{status:'skipped',profileChanged:false})
  assert.deepEqual(readWeeklyMentorDecision({dbPath:f.dbPath}),profile)
  assert.equal((await f.reply(a,aTurn,start)).status,409)
  const expected={status:'open',offer:second}
  assert.deepEqual((await f.read(b)).body,expected)
  const anotherTurn=await f.turn(a)
  assert.deepEqual((await f.read(a)).body,{status:'none'})
  assert.equal((await f.reply(a,anotherTurn,start)).status,409)
  await f.restart()
  assert.deepEqual((await f.read(a)).body,{status:'none'})
  assert.deepEqual((await f.read(b)).body,expected)
  assert.equal((await f.reply(b,bTurn,remember(second))).body.status,'saved')
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).revision,profile.revision+1)
  assert.equal(f.model(),3,'no extra inference for correction or reload')
})
