import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'
import {readWeeklyMentorDecision} from '../server/personalProfile.mjs'

const advice='Que tarefa devo fazer primeiro nesta semana?'
const concerns='O que aconteceu de ruim na minha semana?'
const due='2026-12-15'
const title='Revisão 漢 e\u0301 — “pauta” 🚀'
const getReport=(mode,status)=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',
  to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},
  observation:{mode,checked_at:'2026-12-20T10:42:42-03:00'},
  sources:{focus:{status:'unavailable'},work_timer:{status:'unavailable'},pyxis:{status,
    currently_open_overdue_tasks_due_in_window:{count:1,invalid_records:0,as_of_recife_date:'2026-12-20',
      references:[{task_id:1,due_date:due,url:'http://pyxis.localhost/?tarefa=1'}]}}}})

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'psyk-intervention-advice-basis-'))
  const dbPath=join(dir,'synthetic.sqlite')
  let mode='scheduled',status='partial',out='define_done',runtime,origin
  let calls=0
  const start=async (factory=createPsykChatRuntime)=>{
    runtime=await factory({dbPath,collectAudit:async()=>getReport(mode,status),
      taskContext:async()=>[{task_id:1,title,due_date:due,importance:8}],llmClient:{
        embed:async()=>{throw Error('unexpected embedding')},
        generateText:async (messages,options)=>{
          assert.equal(options?.task,'weekly_judgment')
          assert(!JSON.stringify(messages).includes('rendered_advice_json'))
          calls++
          if(out==='fallback')throw Error('synthetic offline')
          if(out==='no_pick')return JSON.stringify({action:'confirm_open',pick:null,assessment:'Uma entrega ficou por fechar.'})
          return JSON.stringify({action:out,pick:1,assessment:''})
        },
      }})
    await new Promise(done=>runtime.server.listen(0,'127.0.0.1',done))
    origin='http://127.0.0.1:'+runtime.server.address().port
  }
  const close=async()=>{
    if(!runtime)return
    const prev=runtime;runtime=null
    await new Promise((yes,no)=>prev.server.close(e=>e?no(e):yes()))
    prev.runtimeDb.close()
  }
  t.after(async()=>{await close();rmSync(dir,{recursive:true,force:true})})
  const req=async(route,method='GET',body,headers={})=>{
    const response=await fetch(origin+route,{method,
      headers:{...(body?{'Content-Type':'application/json'}:{}),...headers},
      ...(body?{body:JSON.stringify(body)}:{})})
    assert(response.ok,`fixture response: ${route} -> ${response.status}`)
    return response.json()
  }
  const db=(read,{readOnly=true}={})=>{
    const connection=new DatabaseSync(dbPath,{readOnly})
    try{return read(connection)}finally{connection.close()}
  }
  const rows=()=>db(conn=>conn.prepare('SELECT * FROM mentor_interview_turns ORDER BY chat_id,turn_uuid').all())
  const endpointRows=()=>db(conn=>conn.prepare('SELECT * FROM chats ORDER BY id').all())
  return {dbPath,start,close,req,db,rows,endpointRows,get origin(){return origin},calls:()=>calls,
    set(settings){({mode=mode,status=status,out=out}=settings)},
    async chat(){return (await req('/api/chats','POST',{title:'Conversa sintética'})).chat.id},
    async message(chat,text=advice){return (await req('/api/chats/'+chat+'/messages','POST',{text})).assistantMessage},
    draft:(chat,turn)=>runtime.runtimeDb.readMentorInterventionDraft(chat,turn),
    issue:(chat,turn,value)=>runtime.runtimeDb.issueMentorInterview(chat,turn,value),
  }
}

test('the private reader projects the final rendered choice, including a confirmed preference override; never writes',async t=>{
  const f=await fixture(t);await f.start()
  const chat=await f.chat()
  const first=await f.message(chat)
  const before=[f.rows(),f.endpointRows(),f.calls()]
  const firstDraft=f.draft(chat,first.id)
  assert.deepEqual(firstDraft.task,{id:1,title})
  assert.match(firstDraft.action,/defina o menor resultado/)
  assert(first.text.includes(firstDraft.action))
  assert.deepEqual(f.draft(chat,first.id.toUpperCase()),firstDraft)
  assert.deepEqual([f.rows(),f.endpointRows(),f.calls()],before)
  assert.equal(f.db(c=>c.prepare('SELECT count(*) AS n FROM mentor_interventions').get().n),0)
  assert.equal(f.db(c=>c.prepare('SELECT count(*) AS n FROM mentor_intervention_receipts').get().n),0)
  const foreign=await f.chat()
  assert.equal(f.draft(foreign,first.id),null)
  assert.equal(f.draft(chat,randomUUID()),null)
  assert.equal(f.draft(chat,'1'),null)
  assert.equal(f.draft('1',first.id),null)

  const offer=f.issue(chat,first.id,{intent:'choose_weekly_action',turnId:first.id,
    materialRevision:'basis-test:1',changesNextStep:true,usefulWithoutAnswer:'none',
    eligibleActions:['define_done','protect_or_reschedule']})
  assert.equal(offer.status,'open')
  const result=await f.req('/api/chats/'+chat+'/messages/'+first.id+'/mentor-interview','POST',
    {action:'remember',offerId:offer.offer.id,choice:'protect_or_reschedule'},
    {Origin:f.origin,'Sec-Fetch-Site':'same-origin','X-PsykChat-Surface':'mentor-interview'})
  assert.equal(result.status,'saved')
  assert.equal(readWeeklyMentorDecision({dbPath:f.dbPath}).choice,'protect_or_reschedule')
  const second=await f.message(chat)
  const secondDraft=f.draft(chat,second.id)
  assert.match(secondDraft.action,/eu priorizaria fechar/)
  assert(second.text.includes(secondDraft.action))
  assert.deepEqual(JSON.parse(f.rows().find(r=>r.turn_uuid===second.id).rendered_advice_json).action,'protect_or_reschedule')
  const publicState=JSON.stringify([await f.req('/api/state'),await f.req('/api/chats/'+chat),second])
  for(const field of ['rendered_advice_json','"interviewBasis"','"readMentorInterventionDraft"','"action":"protect_or_reschedule"'])
    assert(!publicState.includes(field),field)

  // A changed reference or body cannot inherit a typed action by reusing a turn ID.
  const raw=f.endpointRows().find(row=>row.public_uuid===chat).history_chat_json
  const replace=(transform)=>f.db(conn=>{
    const history=JSON.parse(raw)
    transform(history.find(msg=>msg.id===second.id))
    conn.prepare('UPDATE chats SET history_chat_json=? WHERE public_uuid=?').run(JSON.stringify(history),chat)
  },{readOnly:false})
  replace(turn=>{turn.text+=' (alterado)'})
  assert.equal(f.draft(chat,second.id),null)
  replace(turn=>{turn.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references[0].title='Outra tarefa'})
  assert.equal(f.draft(chat,second.id),null)
  replace(turn=>{turn.weeklyAudit.sources.pyxis.currently_open_overdue_tasks_due_in_window.references=[]})
  assert.equal(f.draft(chat,second.id),null)
  replace(()=>{})
  assert.deepEqual(f.draft(chat,second.id),secondDraft)
})

test('fallback, concerns, prior snapshot, unavailable source and unselected facts do not supply a draft',async t=>{
  const f=await fixture(t);await f.start()
  const cases=[
    {out:'fallback'}, {out:'define_done',text:concerns}, {mode:'previous'},
    {mode:'scheduled',status:'unavailable'}, {status:'partial',out:'no_pick'},
  ]
  for(const {text,...settings} of cases){
    f.set(settings)
    const chat=await f.chat()
    const turn=await f.message(chat,text)
    assert.equal(f.draft(chat,turn.id),null,JSON.stringify(settings))
  }
  assert(f.rows().every(row=>row.rendered_advice_json===null))
})

test('f6e01ab rollback has no new fields, leaves old rows empty and resumes exact private draft',async t=>{
  const root=process.env.PSYKCHAT_ADVICE_BASIS_ROLLBACK
  if(!root){t.skip('Set PSYKCHAT_ADVICE_BASIS_ROLLBACK to an isolated f6e01ab worktree');return}
  const oldRoot=resolve(root)
  assert.equal(execFileSync('git',['-C',oldRoot,'rev-parse','--short=7','HEAD'],{encoding:'utf8'}).trim(),'f6e01ab')
  assert.equal(execFileSync('git',['-C',oldRoot,'status','--porcelain','--','server'],{encoding:'utf8'}).trim(),'')
  const {createPsykChatRuntime:oldRuntime}=await import(pathToFileURL(join(oldRoot,'server/runtimeHttp.mjs')).href)
  const f=await fixture(t);await f.start(oldRuntime)
  const chat=await f.chat()
  const old=await f.message(chat)
  assert(!Object.hasOwn(f.rows()[0],'rendered_advice_json'))
  await f.close()
  await f.start()
  assert.equal(f.draft(chat,old.id),null)
  assert.equal(f.rows()[0].rendered_advice_json,null)
  const fresh=await f.message(chat)
  const preview=f.draft(chat,fresh.id)
  assert.equal(preview.task.title,title)
  await f.close()
  await f.start(oldRuntime)
  const transcript=JSON.stringify(await f.req('/api/chats/'+chat))
  assert(!transcript.includes('rendered_advice_json'))
  assert(!transcript.includes(JSON.parse(f.rows().find(x=>x.turn_uuid===fresh.id).rendered_advice_json).digest))
  const rolledBack=await f.message(chat)
  assert.equal(f.rows().find(x=>x.turn_uuid===rolledBack.id).rendered_advice_json,null)
  await f.close()
  await f.start()
  assert.equal(f.draft(chat,rolledBack.id),null)
  assert.deepEqual(f.draft(chat,fresh.id),preview)
  assert.equal(f.db(c=>c.prepare('PRAGMA table_info(mentor_interview_turns)').all()
    .filter(x=>x.name==='rendered_advice_json').length),1)
  await f.req('/api/chats/'+chat,'DELETE')
  assert.equal(f.rows().length,0)
})
