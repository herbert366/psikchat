import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createRuntimeDatabase} from '../server/runtimeDatabase.mjs'
import {publicMessageId} from '../server/chatIdentity.mjs'
import {createInterventionLedger} from '../server/interventionLedger.mjs'

const at='2026-12-20T17:00:00.000Z'
const plan=Object.freeze({objective:'OBJETIVO_PRIVADO_SINTETICO',hypothesis:'BARREIRA_PRIVADA_SINTETICA',
  action:'Se terminar o almoço, abro a seção.',criterion:'Uma sessão iniciada depois do almoço.',reviewOn:'2026-12-27'})
const command=(type,expectedRevision,fields={})=>({type,expectedRevision,operationId:randomUUID(),...fields})
const count=(db,table)=>db.prepare('SELECT count(*) AS n FROM '+table).get().n

async function fixture(t) {
  const temp=mkdtempSync(join(tmpdir(),'psyk-intervention-ledger-'))
  const dbPath=join(temp,'test.sqlite')
  const modelInputs=[]
  const options={dbPath,seedData:{chats:[],memories:[]},llmClient:{
    async embed(...args){modelInputs.push(args);return [1,0]},
    async generateText(input,{stage}={}) {
      modelInputs.push(input)
      return stage==='reply'?'Resposta sintética.':'[]'
    },
  }}
  let runtime,sqlite
  const close=()=>{if(sqlite)sqlite.close();if(runtime)runtime.close();sqlite=runtime=null}
  const openRuntime=()=>{runtime=createRuntimeDatabase(options);return runtime}
  const openLedger=()=>{
    sqlite=new DatabaseSync(dbPath)
    const ledger=createInterventionLedger({sqlite,getChat:runtime.getChat,
      resolveChatReference:runtime.resolveChatReference,clock:()=>new Date(at)})
    return {ledger,sqlite}
  }
  t.after(()=>{close();rmSync(temp,{recursive:true,force:true})})
  const before=openRuntime()
  const a=(await before.createChat('Fixture A')).chat, b=(await before.createChat('Fixture B')).chat
  const aa=await before.sendUserMessage(a.id,'Mensagem sintética A.')
  const bb=await before.sendUserMessage(b.id,'Mensagem sintética B.')
  const turn=publicMessageId(aa.assistantMessage), otherTurn=publicMessageId(bb.assistantMessage)
  assert.ok(turn&&otherTurn&&turn!==otherTurn)
  return {a,b,turn,otherTurn,userTurn:publicMessageId(aa.userMessage),modelInputs,close,openRuntime,openLedger,before}
}

test('only explicit operations distinguish proposal, acceptance, attempt, silence and later self-report',async t=>{
  const f=await fixture(t), {ledger,sqlite}=f.openLedger(), id=randomUUID(), chat=f.a.uuid
  const add=command('propose',0,{turnUuid:f.turn,plan})
  const before=f.modelInputs.length
  assert.deepEqual(ledger.get(chat,id),{status:'not_found'})
  assert.equal(count(sqlite,'mentor_interventions'),0,'creating or reading ordinary chats is not consent')
  assert.equal(ledger.apply(chat,id,add).state,'proposed')
  assert.deepEqual(ledger.apply(chat,id,add),{status:'applied',state:'proposed',revision:1,replayed:true})
  assert.equal(ledger.apply(chat,id,{...add,plan:{...plan,action:'Outro texto'}}).status,'operation_conflict')
  assert.equal(ledger.apply(chat,id,command('attempt',1)).status,'invalid_transition')
  const amended={...plan,criterion:'Início de sessão verificado pela pessoa.'}
  assert.equal(ledger.apply(chat,id,command('amend',1,{plan:amended})).revision,2)
  assert.equal(ledger.apply(chat,id,command('accept',2)).state,'accepted')
  assert.equal(ledger.get(chat,id).feedback,null)
  assert.equal(ledger.apply(chat,id,command('feedback',3,{feedback:'Ainda não testei.'})).status,'invalid_transition')
  assert.equal(ledger.apply(chat,id,command('attempt',3)).state,'attempted')
  assert.equal(ledger.apply(chat,id,command('no_feedback',4)).state,'no_feedback')
  const unanswered=ledger.get(chat,id)
  assert.equal(unanswered.feedback,null)
  assert.equal(unanswered.plan.hypothesisKind,'hypothesis')
  assert.equal(unanswered.plan.criterion,amended.criterion)
  assert.deepEqual(unanswered.source,{kind:'assistant_turn',chatUuid:chat,turnUuid:f.turn})
  assert.equal(ledger.apply(chat,id,command('feedback',5,{feedback:'REGISTRO_PRIVADO_SINTETICO: ainda não sei o efeito.'})).state,'feedback_recorded')
  const final=ledger.get(chat,id)
  assert.deepEqual(final.feedback,{kind:'self_report',text:'REGISTRO_PRIVADO_SINTETICO: ainda não sei o efeito.'})
  assert.deepEqual(final.history.map(x=>x.state),['proposed','proposed','accepted','attempted','no_feedback','feedback_recorded'])
  assert(final.history.every(x=>x.recordedAt===at))
  assert.equal(f.modelInputs.length,before,'no model/embedding in an intervention operation')
})

test('scope requires an assistant turn in the same chat; no rebinding, auto state or numeric alias',async t=>{
  const f=await fixture(t), {ledger}=f.openLedger(), id=randomUUID()
  const add=(turnUuid)=>command('propose',0,{turnUuid,plan})
  assert.equal(ledger.apply(String(f.a.id),id,add(f.turn)).status,'invalid')
  assert.equal(ledger.apply(f.a.uuid,id,add(f.userTurn)).status,'not_found')
  assert.equal(ledger.apply(f.a.uuid,id,add(f.otherTurn)).status,'not_found')
  assert.equal(ledger.apply(f.a.uuid,id,add(f.turn)).state,'proposed')
  assert.equal(ledger.apply(f.a.uuid,randomUUID(),add(f.turn)).status,'proposal_conflict')
  assert.equal(ledger.apply(f.b.uuid,id,add(f.otherTurn)).status,'proposal_conflict')
  assert.equal(ledger.get(f.b.uuid,id).status,'not_found')
  assert.equal(ledger.apply(f.b.uuid,id,command('accept',1)).status,'not_found')
  assert.equal(ledger.apply(f.a.uuid,id,command('refuse',1)).state,'refused')
  assert.equal(ledger.apply(f.a.uuid,id,command('accept',2)).status,'invalid_transition')
  const other=randomUUID()
  ledger.apply(f.b.uuid,other,add(f.otherTurn))
  assert.equal(ledger.apply(f.b.uuid,other,command('accept',1)).state,'accepted')
  assert.equal(ledger.apply(f.b.uuid,other,command('withdraw',1)).status,'stale')
  assert.equal(ledger.apply(f.b.uuid,other,command('withdraw',2)).state,'withdrawn')
  assert.equal(ledger.get(f.b.uuid,other).feedback,null)
})

test('strict shape and review date, no arbitrary references or invented result fields',async t=>{
  const f=await fixture(t), {ledger,sqlite}=f.openLedger(), id=randomUUID()
  for(const patch of [{result:'success'},{reviewOn:'2026-02-30'},{criterion:' '},{action:'x'.repeat(401)}])
    assert.equal(ledger.apply(f.a.uuid,id,command('propose',0,{turnUuid:f.turn,plan:{...plan,...patch}})).status,'invalid')
  assert.equal(ledger.apply(f.a.uuid,id,{...command('propose',0,{turnUuid:f.turn,plan}),actor:'inferred'}).status,'invalid')
  assert.equal(ledger.apply(f.a.uuid,id,{type:{toString:true}}).status,'invalid')
  assert.equal(count(sqlite,'mentor_interventions'),0)
})

test('receipt failure rolls back both proposal and decision; same revision cannot be consumed twice',async t=>{
  const f=await fixture(t), {ledger,sqlite}=f.openLedger(), id=randomUUID(), chat=f.a.uuid
  const fail=()=>sqlite.exec("CREATE TRIGGER fixture_receipt_failure BEFORE INSERT ON mentor_intervention_receipts BEGIN SELECT RAISE(ABORT,'fixture'); END;")
  fail()
  const add=command('propose',0,{turnUuid:f.turn,plan})
  assert.throws(()=>ledger.apply(chat,id,add),/fixture/)
  assert.equal(ledger.get(chat,id).status,'not_found')
  sqlite.exec('DROP TRIGGER fixture_receipt_failure')
  ledger.apply(chat,id,add)
  fail()
  const accept=command('accept',1)
  assert.throws(()=>ledger.apply(chat,id,accept),/fixture/)
  assert.equal(ledger.get(chat,id).state,'proposed')
  sqlite.exec('DROP TRIGGER fixture_receipt_failure')
  assert.equal(ledger.apply(chat,id,accept).state,'accepted')
  assert.equal(ledger.apply(chat,id,command('refuse',1)).status,'stale')
  assert.equal(count(sqlite,'mentor_intervention_receipts'),2)
})

test('the ordinary runtime projects only chat state and private rows survive reopening',async t=>{
  // The pinned old server is exercised separately by the HTTP rollback fixture.
  const f=await fixture(t), {ledger}=f.openLedger(), id=randomUUID()
  const a=f.a, b=f.b, before=JSON.stringify(f.before.listState())
  ledger.apply(a.uuid,id,command('propose',0,{turnUuid:f.turn,plan}))
  ledger.apply(a.uuid,id,command('accept',1))
  const deleting=randomUUID()
  ledger.apply(b.uuid,deleting,command('propose',0,{turnUuid:f.otherTurn,plan}))
  assert.equal(JSON.stringify(f.before.listState()),before)
  f.close()
  const old=f.openRuntime()
  assert.equal(JSON.stringify(old.listState()),before)
  assert.equal(old.getChat(a.id).history_chat_json,JSON.parse(before).chats.find(c=>c.uuid===a.uuid).history_chat_json)
  const msg=await old.sendUserMessage(a.id,'Mais uma mensagem sintética.')
  for(const surface of [old.listState(),msg,f.modelInputs]) {
    const serialized=JSON.stringify(surface)
    for(const tag of [id,plan.hypothesis,plan.objective,'mentor_intervention'])assert(!serialized.includes(tag))
  }
  old.deleteChat(b.id)
  f.close()
  f.openRuntime()
  const reopened=f.openLedger()
  assert.equal(reopened.ledger.get(a.uuid,id).state,'accepted')
  assert.equal(count(reopened.sqlite,'mentor_interventions'),1)
  assert.equal(count(reopened.sqlite,'mentor_intervention_receipts'),2)
})

test('explicit erasure clears private payload and receipts; stale retries cannot recreate it',async t=>{
  const f=await fixture(t), {ledger,sqlite}=f.openLedger(), id=randomUUID(), chat=f.a.uuid
  const add=command('propose',0,{turnUuid:f.turn,plan})
  ledger.apply(chat,id,add)
  assert.equal(ledger.apply(chat,id,command('erase',2)).status,'stale')
  const erase=command('erase',1)
  assert.equal(ledger.apply(chat,id,erase).status,'erased')
  assert.equal(ledger.apply(chat,id,erase).status,'erased')
  assert.equal(ledger.apply(chat,id,add).status,'not_found')
  assert.equal(ledger.get(chat,id).status,'not_found')
  assert.equal(count(sqlite,'mentor_intervention_receipts'),0)
  const scrubbed=sqlite.prepare('SELECT plan_json,feedback,turn_uuid FROM mentor_interventions').get()
  assert.deepEqual({...scrubbed},{plan_json:null,feedback:null,turn_uuid:null})
  assert.equal(ledger.apply(chat,randomUUID(),command('propose',0,{turnUuid:f.turn,plan})).state,'proposed')
})


test('missing source hides the plan but remains erasable by the same chat',async t=>{
  const f=await fixture(t), {ledger,sqlite}=f.openLedger(), id=randomUUID(), chat=f.a.uuid
  ledger.apply(chat,id,command('propose',0,{turnUuid:f.turn,plan}))
  sqlite.prepare('UPDATE chats SET history_chat_json=? WHERE id=?').run('[]',f.a.id)
  assert.equal(ledger.get(chat,id).status,'not_found')
  assert.equal(ledger.apply(chat,id,command('accept',1)).status,'not_found')
  assert.equal(ledger.apply(f.b.uuid,id,command('erase',1)).status,'not_found')
  assert.equal(ledger.apply(chat,id,command('erase',1)).status,'erased')
  assert.equal(count(sqlite,'mentor_intervention_receipts'),0)
})
