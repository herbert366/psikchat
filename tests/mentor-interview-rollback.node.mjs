import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath,pathToFileURL} from 'node:url'
import test from 'node:test'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'
import {readWeeklyMentorDecision} from '../server/personalProfile.mjs'

const expectedOld='914ee80'
const oldPath=resolve(process.env.PSYKCHAT_ROLLBACK_REFERENCE ??
  fileURLToPath(new URL('../../.psikchat-interview-rollback-baseline-20261220',import.meta.url)))
const advice='Que tarefa devo fazer primeiro nesta semana?'
const material='action:ROLLBACK_PRIVATE_SYNTH'
const due='2026-12-15'
const report=()=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',
  to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},
  observation:{mode:'scheduled',checked_at:'2026-12-20T10:42:42-03:00'},
  sources:{focus:{status:'unavailable'},work_timer:{status:'unavailable'},
    pyxis:{status:'partial',currently_open_overdue_tasks_due_in_window:{count:1,invalid_records:0,
      as_of_recife_date:'2026-12-20',references:[{task_id:1,due_date:due,url:'http://pyxis.localhost/?tarefa=1'}]}}}})
const privateHeader={'X-PsykChat-Surface':'mentor-interview','Sec-Fetch-Site':'same-origin'}
const collection=chat=>'/api/chats/'+chat+'/mentor-interview'
const decision=(chat,turn)=>'/api/chats/'+chat+'/messages/'+turn+'/mentor-interview'

test('upgrading and downgrading preserves private choices without adding fields to the public transcript',async t=>{
  const file=join(oldPath,'server','runtimeHttp.mjs')
  if(!existsSync(file)&&!process.env.PSYKCHAT_ROLLBACK_REFERENCE){
    t.skip('Set PSYKCHAT_ROLLBACK_REFERENCE to an isolated 914ee80 checkout')
    return
  }
  const revision=execFileSync('git',['-C',oldPath,'rev-parse','--short=7','HEAD'],{encoding:'utf8'}).trim()
  assert.equal(revision,expectedOld)
  assert.equal(execFileSync('git',['-C',oldPath,'status','--porcelain','--','server'],{encoding:'utf8'}).trim(),'')
  const {createPsykChatRuntime:oldRuntime}=await import(pathToFileURL(file).href)
  const folder=mkdtempSync(join(tmpdir(),'psyk-private-interview-rollback-'))
  const dbPath=join(folder,'disposable.sqlite')
  let runtime,origin,chosen='define_done'
  const textInputs=[],embeddingInputs=[],draftReceipts=[]
  let adviceCalls=0
  const opts={dbPath,collectAudit:async()=>report(),taskContext:async()=>[
    {task_id:1,due_date:due,title:'Tarefa sintética',importance:8},
  ],llmClient:{
    async embed(...args){embeddingInputs.push(args);return [1,0]},
    async generateText(messages,options){
      textInputs.push(messages)
      if(options?.task==='weekly_judgment'){
        adviceCalls++
        return JSON.stringify({action:chosen,pick:1,assessment:''})
      }
      return options?.stage==='reply'?'Resposta sintética da versão anterior.':'[]'
    },
  }}
  const start=async factory=>{
    runtime=await factory(opts)
    await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
    origin='http://127.0.0.1:'+runtime.server.address().port
  }
  const close=async()=>{
    if(!runtime)return
    const previous=runtime;runtime=null
    await new Promise((resolve,reject)=>previous.server.close(error=>error?reject(error):resolve()))
    previous.runtimeDb.close()
  }
  t.after(async()=>{await close();rmSync(folder,{recursive:true,force:true})})
  const fetchFrom=async(route,method='GET',body,headers={})=>fetch(origin+route,{
    method,headers:{...(body?{'Content-Type':'application/json'}:{}),...headers},
    body:body?JSON.stringify(body):undefined,
  })
  const json=async(...args)=>{
    const response=await fetchFrom(...args)
    const payload=await response.json()
    assert.equal(response.status,200,JSON.stringify(payload))
    return payload
  }
  const getPrivate=chat=>json(collection(chat),'GET',null,privateHeader)
  const reply=(chat,turn,body)=>json(decision(chat,turn),'POST',body,{...privateHeader,Origin:origin})
  const newChat=async title=>(await json('/api/chats','POST',{title})).chat.id
  const message=(chat,text)=>json('/api/chats/'+chat+'/messages','POST',{text})
  const row=chat=>{
    const db=new DatabaseSync(dbPath,{readOnly:true})
    try {
      return db.prepare(`SELECT turn_uuid,decision_json FROM mentor_interview_turns p
                          JOIN chats c ON p.chat_id=c.id WHERE c.public_uuid=? ORDER BY p.turn_uuid`).all(chat)
    } finally {db.close()}
  }
  const assertPublic=value=>{
    const payload=JSON.stringify(value)
    for(const sentinel of ['mentorInterview','mentor_interview_turns',material,...draftReceipts])
      assert(!payload.includes(sentinel),'private interview data not present in generic output')
  }
  const checkSurfaces=async chats=>{
    const state=await json('/api/state')
    assertPublic(state)
    for(const chat of chats){
      const detail=(await json('/api/chats/'+chat)).chat
      assertPublic(detail)
      assertPublic(JSON.parse(detail.history_chat_json))
      assert.deepEqual(JSON.parse(detail.history_chat_json),detail.messages)
      const fromState=state.chats.find(record=>record.id===chat)
      assert.deepEqual(fromState.messages,detail.messages)
    }
  }
  await start(oldRuntime)
  const savedChat=await newChat('Fixture saved'),openChat=await newChat('Fixture reopen')
  const deletedChat=await newChat('Fixture cleanup')
  await close()

  await start(createPsykChatRuntime)
  const failBasis=new DatabaseSync(dbPath)
  try {
    failBasis.exec("CREATE TRIGGER fixture_fail_basis BEFORE INSERT ON mentor_interview_turns "+
      "BEGIN SELECT RAISE(ABORT,'synthetic basis write failure'); END")
    const failed=await fetchFrom('/api/chats/'+savedChat+'/messages','POST',{text:advice})
    assert.equal(failed.status,500)
    await failed.json()
    const afterFailed=(await json('/api/chats/'+savedChat)).chat
    assert.deepEqual(afterFailed.messages.map(message=>message.author),['user'])
    assert.deepEqual(row(savedChat),[])
    failBasis.exec('DROP TRIGGER fixture_fail_basis')
  } finally {failBasis.close()}
  const turn=(await message(savedChat,advice)).assistantMessage.id
  const made=runtime.runtimeDb.issueMentorInterview(savedChat,turn,{
    intent:'choose_weekly_action',turnId:turn,materialRevision:material,changesNextStep:true,
    usefulWithoutAnswer:'none',eligibleActions:['define_done','protect_or_reschedule'],
  })
  assert.equal(made.status,'open');draftReceipts.push(made.offer.id)
  const first={offerId:made.offer.id,action:'remember',choice:'define_done'}
  const saved=await reply(savedChat,turn,first)
  assert.equal(saved.status,'saved')
  assert.equal(readWeeklyMentorDecision({dbPath}).choice,'define_done')

  // Deliberately return a different default: the saved preference is now
  // material, enabling the real correction controls on these two turns.
  chosen='protect_or_reschedule'
  const pendingTurn=(await message(openChat,advice)).assistantMessage.id
  const dropTurn=(await message(deletedChat,advice)).assistantMessage.id
  const pending=await reply(openChat,pendingTurn,{action:'open_correction'})
  const removed=await reply(deletedChat,dropTurn,{action:'open_correction'})
  assert.equal(pending.status,'open')
  assert.equal(removed.status,'open')
  draftReceipts.push(pending.offer.id,removed.offer.id)
  assert.equal(row(openChat).length,1)
  const before=readWeeklyMentorDecision({dbPath})
  const completedSetup=adviceCalls
  await checkSurfaces([savedChat,openChat,deletedChat])
  await close()

  await start(oldRuntime)
  assert.equal((await fetchFrom(collection(openChat),'GET',null,privateHeader)).status,404)
  await checkSurfaces([savedChat,openChat,deletedChat])
  const replyStream=await fetchFrom('/api/chats/'+deletedChat+'/messages/stream','POST',{text:'Retome o tema de layout'})
  assert.equal(replyStream.status,200)
  const frames=(await replyStream.text()).trim().split('\n').map(JSON.parse)
  assert(frames.length>1)
  assert(frames.at(-1).done===true)
  for(const frame of frames)assertPublic(frame)
  assertPublic(textInputs)
  assertPublic(embeddingInputs)
  assert.equal(adviceCalls,completedSetup)
  // Delete via the real old HTTP route. This version knows nothing about the
  // side table; the SQLite trigger must still perform its normal cleanup.
  const gone=await fetchFrom('/api/chats/'+deletedChat,'DELETE')
  assert.equal(gone.status,200)
  assertPublic(await gone.json())
  const db=new DatabaseSync(dbPath,{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM mentor_interview_turns WHERE turn_uuid=?').get(dropTurn).n,0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM mentor_interview_turns').get().n,2)
  } finally {db.close()}
  await close()

  await start(createPsykChatRuntime)
  await checkSurfaces([savedChat,openChat])
  assert.deepEqual(await getPrivate(openChat),pending,'rehydrates the identical private offer after rollback and reactivation')
  assert.deepEqual(await reply(savedChat,turn,first),{...saved,duplicate:true})
  assert.deepEqual(readWeeklyMentorDecision({dbPath}),before)
  const accepted=await reply(openChat,pendingTurn,{action:'remember',offerId:pending.offer.id,choice:'protect_or_reschedule'})
  assert.equal(accepted.status,'saved')
  assert.equal(readWeeklyMentorDecision({dbPath}).revision,before.revision+1)
  assert.equal(adviceCalls,completedSetup)
  assertPublic(textInputs)
})
