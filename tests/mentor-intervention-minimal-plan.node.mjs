import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createInterventionLedger} from '../server/interventionLedger.mjs'

const at='2026-12-20T17:00:00.000Z'
const action='Abrir a seção: 漢字, cafe\u0301 e 🧠.'
const complete={objective:'Concluir a revisão',hypothesis:'Há interrupções',action,
  criterion:'Uma seção revisada',reviewOn:'2026-12-28'}
const cmd=(type,expectedRevision,extra={})=>({type,operationId:randomUUID(),expectedRevision,...extra})
const count=(db,table)=>db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n

function fixture(t) {
  const sqlite=new DatabaseSync(':memory:')
  t.after(()=>sqlite.close())
  sqlite.exec('CREATE TABLE chats (id INTEGER PRIMARY KEY); INSERT INTO chats VALUES (42)')
  const chatUuid=randomUUID(), turnUuid=randomUUID(), id=randomUUID()
  const chat={id:42,messages:[{id:turnUuid,author:'assistant'}]}
  const options={sqlite,getChat:key=>key===42?chat:null,
    resolveChatReference:uuid=>uuid===chatUuid?42:null,clock:()=>new Date(at)}
  return {id,chatUuid,turnUuid,sqlite,ledger:createInterventionLedger(options),
    reopen:()=>createInterventionLedger(options)}
}

test('persist an action-only plan without hidden fields, including exact Unicode and receipt replay',t=>{
  const {id,chatUuid,turnUuid,sqlite,ledger,reopen}=fixture(t)
  const propose=cmd('propose',0,{turnUuid,plan:{action}})
  assert.deepEqual(ledger.apply(chatUuid,id,propose),
    {status:'applied',state:'proposed',revision:1,replayed:false})
  assert.equal(sqlite.prepare('SELECT plan_json FROM mentor_interventions').get().plan_json,
    JSON.stringify({action}))
  const reopened=reopen()
  assert.deepEqual(reopened.get(chatUuid,id).plan,{action})
  assert.deepEqual(reopened.apply(chatUuid,id,propose),
    {status:'applied',state:'proposed',revision:1,replayed:true})
  assert.equal(reopened.apply(chatUuid,id,{...propose,plan:{action,criterion:'Dois itens'}}).status,'operation_conflict')
  assert.equal(count(sqlite,'mentor_interventions'),1)
  assert.equal(count(sqlite,'mentor_intervention_receipts'),1)
})

test('reject missing/invalid action, invented fields, invalid dates and invalid supplied optionals',t=>{
  const {id,chatUuid,turnUuid,sqlite,ledger}=fixture(t)
  for(const plan of [{},{objective:'Só objetivo'},{action:'  '},{action:'x'.repeat(401)},
    {action:'x\0y'},{action,objective:null},{action,objective:'x'.repeat(181)},
    {action,hypothesis:'x'.repeat(401)},{action,criterion:'x'.repeat(241)},
    {action,reviewOn:'2026-02-30'},{action,reviewOn:null},{action,dueDate:'2026-12-28'},
    {action,taskId:12},{action,hypothesisKind:'hypothesis'},{action,result:'success'},
    Object.assign(Object.create({criterion:'Não confirmado'}),{action})]){
    assert.equal(ledger.apply(chatUuid,id,cmd('propose',0,{turnUuid,plan})).status,'invalid')
  }
  assert.equal(count(sqlite,'mentor_interventions'),0)
  assert.equal(count(sqlite,'mentor_intervention_receipts'),0)
})

test('a complete plan and its pre-existing receipt survive; explicit amendment only records supplied fields',t=>{
  const {id,chatUuid,turnUuid,sqlite,ledger}=fixture(t)
  const previous=cmd('propose',0,{turnUuid,plan:complete})
  // Simulate the exact persisted full-plan/receipt format of the original ledger.
  sqlite.prepare("INSERT INTO mentor_interventions VALUES (?,42,?,1,'proposed',?,NULL)").run(id,turnUuid,JSON.stringify(complete))
  const old=createHash('sha256').update(JSON.stringify([id,previous])).digest('hex')
  sqlite.prepare("INSERT INTO mentor_intervention_receipts VALUES (42,?,?,?,'propose','proposed',1,?)")
    .run(previous.operationId,id,old,at)
  assert.deepEqual(ledger.get(chatUuid,id).plan,{...complete,hypothesisKind:'hypothesis'})
  const reordered={reviewOn:complete.reviewOn,action,criterion:complete.criterion,
    hypothesis:complete.hypothesis,objective:complete.objective}
  assert.deepEqual(ledger.apply(chatUuid,id,{...previous,plan:reordered}),
    {status:'applied',state:'proposed',revision:1,replayed:true})
  const partial={action,criterion:'Uma seção revisada'}
  assert.equal(ledger.apply(chatUuid,id,cmd('amend',1,{plan:partial})).revision,2)
  assert.deepEqual(ledger.get(chatUuid,id).plan,partial)
  assert.equal(ledger.apply(chatUuid,id,cmd('accept',2)).state,'accepted')
  assert.deepEqual(ledger.get(chatUuid,id).plan,partial)
  assert.equal(ledger.get(chatUuid,id).feedback,null)
})


test('explicit creation-and-acceptance has no intermediate proposal, attempt or implicit write',t=>{
  const {id,chatUuid,turnUuid,sqlite,ledger,reopen}=fixture(t)
  const accept=cmd('accept_plan',0,{turnUuid,plan:{action}})
  assert.deepEqual(ledger.get(chatUuid,id),{status:'not_found'})
  assert.equal(count(sqlite,'mentor_interventions'),0)
  assert.equal(ledger.apply(chatUuid,id,cmd('accept',1)).status,'not_found')
  assert.equal(ledger.apply(chatUuid,id,{...accept,expectedRevision:1}).status,'invalid')
  assert.equal(ledger.apply(chatUuid,id,{...accept,turnUuid:randomUUID()}).status,'not_found')
  assert.equal(count(sqlite,'mentor_interventions'),0)
  sqlite.exec("CREATE TRIGGER reject_accept_fixture BEFORE INSERT ON mentor_intervention_receipts BEGIN SELECT RAISE(ABORT,'fixture'); END;")
  assert.throws(()=>ledger.apply(chatUuid,id,accept),/fixture/)
  assert.equal(count(sqlite,'mentor_interventions'),0,'failure of the receipt rolls back the acceptance')
  assert.equal(count(sqlite,'mentor_intervention_receipts'),0)
  sqlite.exec('DROP TRIGGER reject_accept_fixture')
  assert.deepEqual(ledger.apply(chatUuid,id,accept),
    {status:'applied',state:'accepted',revision:1,replayed:false})
  const reopened=reopen()
  const state=reopened.get(chatUuid,id)
  assert.equal(state.state,'accepted')
  assert.deepEqual(state.plan,{action})
  assert.equal(state.feedback,null)
  assert.deepEqual(state.history,[{type:'accept_plan',state:'accepted',revision:1,recordedAt:at}])
  assert.deepEqual(reopened.apply(chatUuid,id,accept),
    {status:'applied',state:'accepted',revision:1,replayed:true})
  assert.equal(reopened.apply(chatUuid,id,{...accept,plan:{action:'Mudou'}}).status,'operation_conflict')
  assert.equal(reopened.apply(chatUuid,id,{...accept,operationId:randomUUID()}).status,'proposal_conflict')
  assert.equal(reopened.apply(chatUuid,id,cmd('feedback',1,{feedback:'Não tentei'})).status,'invalid_transition')
  assert.equal(count(sqlite,'mentor_interventions'),1)
  assert.equal(count(sqlite,'mentor_intervention_receipts'),1)
  assert.equal(reopened.apply(chatUuid,id,cmd('attempt',1)).state,'attempted')
})

test('accept_plan cannot replace an existing proposal or bypass a tombstone',t=>{
  const {id,chatUuid,turnUuid,ledger,sqlite}=fixture(t)
  const propose=cmd('propose',0,{turnUuid,plan:{action}})
  assert.equal(ledger.apply(chatUuid,id,propose).state,'proposed')
  const accept=cmd('accept_plan',0,{turnUuid,plan:{action:'Não substituir'}})
  assert.equal(ledger.apply(chatUuid,id,accept).status,'proposal_conflict')
  assert.deepEqual(ledger.get(chatUuid,id).plan,{action})
  assert.equal(ledger.get(chatUuid,id).state,'proposed')
  assert.equal(ledger.apply(chatUuid,id,cmd('erase',1)).status,'erased')
  assert.equal(ledger.apply(chatUuid,id,accept).status,'not_found')
  assert.equal(count(sqlite,'mentor_intervention_receipts'),0)
})
