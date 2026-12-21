import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'

const plan=Object.freeze({objective:'INTERVENCAO_PRIVADA_SINTETICA',
  hypothesis:'O Café, o e\u0301, 中文 e 🚀 ficaram.',action:'Abrir "seção" ou \\alternativa?',
  criterion:'Sessão iniciada.',reviewOn:'2026-12-27'})
const feedback='RESULTADO_PRIVADO_SINTETICO: talvez ajudou.'
const route=(chat,turn)=>'/api/chats/'+chat+'/messages/'+turn+'/mentor-intervention'
const command=(type,expectedRevision,fields={})=>({type,expectedRevision,operationId:randomUUID(),...fields})
const headers={'X-PsykChat-Surface':'mentor-intervention','Sec-Fetch-Site':'same-origin'}

async function fixture(t){
  const folder=mkdtempSync(join(tmpdir(),'psyk-intervention-http-'))
  const dbPath=join(folder,'disposable.sqlite')
  const modelInputs=[],sourceCalls=[]
  const opts={dbPath,collectAudit:async()=>{sourceCalls.push('audit');throw Error('unexpected audit')},
    taskContext:async()=>{sourceCalls.push('tasks');throw Error('unexpected task context')},llmClient:{
      async embed(input){modelInputs.push(input);return [1,0]},
      async generateText(input,{stage}={}){modelInputs.push(input);return stage==='reply'?'Resposta sintética.':'[]'},
    }}
  let runtime,origin
  async function start(factory=createPsykChatRuntime){
    runtime=await factory(opts)
    await new Promise((done,reject)=>runtime.server.listen(0,'127.0.0.1',done).once('error',reject))
    origin='http://127.0.0.1:'+runtime.server.address().port
  }
  async function stop(){
    if(!runtime)return
    const current=runtime;runtime=null
    await new Promise((done,reject)=>current.server.close(error=>error?reject(error):done()))
    current.runtimeDb.close()
  }
  t.after(async()=>{await stop();rmSync(folder,{recursive:true,force:true})})
  async function send(path,{method='GET',body,raw,access={},type='application/json'}={}){
    const result=await fetch(origin+path,{method,headers:{...(body===undefined&&raw===undefined?{}:
      {'Content-Type':type}),...access},body:raw??(body===undefined?undefined:JSON.stringify(body)),
      ...(raw instanceof ReadableStream?{duplex:'half'}:{})})
    return {code:result.status,headers:result.headers,body:await result.json()}
  }
  const get=(path,options={})=>send(path,{access:headers,...options})
  const write=(path,body,extra={})=>send(path,{method:'POST',body,access:{...headers,Origin:origin},...extra})
  const json=async(path,options)=>{
    const result=await send(path,options)
    assert.equal(result.code,200,JSON.stringify(result.body))
    return result.body
  }
  const chat=async title=>(await json('/api/chats',{method:'POST',body:{title}})).chat.id
  const reply=(chatId,text)=>json('/api/chats/'+chatId+'/messages',{method:'POST',body:{text}})
  function db(operation,{write=false}={}){
    const sqlite=new DatabaseSync(dbPath,{readOnly:!write})
    try{return operation(sqlite)}finally{sqlite.close()}
  }
  const records=()=>db(s=>s.prepare('SELECT id,state,revision,plan_json,feedback,turn_uuid FROM mentor_interventions ORDER BY id').all())
  return {start,stop,send,get,write,json,chat,reply,db,records,modelInputs,sourceCalls}
}
const assertPrivateHeaders=result=>{
  assert.equal(result.headers.get('cache-control'),'no-store')
  assert.equal(result.headers.get('cross-origin-resource-policy'),'same-origin')
  assert.equal(result.headers.get('access-control-allow-origin'),null)
}
function assertNoPrivate(value){
  const serialized=JSON.stringify(value)
  for(const marker of [plan.objective,plan.action,feedback,'mentor_intervention','hypothesisKind'])
    assert(!serialized.includes(marker),'private data left its dedicated local path')
}

test('HTTP commands are explicit and scoped; GET/F5 does not write or infer',async t=>{
  const f=await fixture(t);await f.start()
  const a=await f.chat('Fixture A'), b=await f.chat('Fixture B')
  const {userMessage,assistantMessage}=await f.reply(a,'Mensagem sintética A.')
  const other=(await f.reply(b,'Mensagem sintética B.')).assistantMessage
  const path=route(a,assistantMessage.id), before=f.modelInputs.length
  const oldState=await f.json('/api/state')
  const oldProfile=await f.json('/api/personal-profile')
  assert.deepEqual(f.records(),[])
  assert.equal((await f.get(path)).code,404)
  assert.deepEqual(f.records(),[])
  assert.equal((await f.write(route(a,userMessage.id),command('propose',0,{plan}))).code,404)
  assert.equal((await f.write(route(a,other.id),command('propose',0,{plan}))).code,404)

  const add=command('propose',0,{plan})
  assert.equal((await f.write(path,{...add,turnUuid:other.id})).code,400)
  assert.deepEqual((await f.write(path,add)).body,{status:'applied',state:'proposed',revision:1,replayed:false})
  assert.deepEqual((await f.write(path,add)).body,{status:'applied',state:'proposed',revision:1,replayed:true})
  assert.equal((await f.write(path,{...add,plan:{...plan,action:'Mudou.'}})).body.status,'operation_conflict')
  assert.equal((await f.write(path,command('propose',0,{plan}))).body.status,'proposal_conflict')
  assert.equal((await f.get(route(b,assistantMessage.id))).code,404)
  assert.equal((await f.write(route(b,assistantMessage.id),command('accept',1))).code,404)
  assert.equal((await f.write(path,command('attempt',1))).body.status,'invalid_transition')
  const afterAdd=await f.get(path)
  assertPrivateHeaders(afterAdd)
  assert.equal(afterAdd.body.id,assistantMessage.id)
  assert.deepEqual(afterAdd.body.source,{kind:'assistant_turn',chatUuid:a,turnUuid:assistantMessage.id})
  assert.deepEqual(afterAdd.body.plan,{...plan,hypothesisKind:'hypothesis'})
  const snapshot=f.records()
  assert.deepEqual((await f.get(path)).body,afterAdd.body)
  assert.deepEqual(f.records(),snapshot)
  const amend=command('amend',1,{plan:{...plan,criterion:'Escolhi outro critério.'}})
  assert.equal((await f.write(path,amend)).body.revision,2)
  const stale=await f.write(path,command('accept',1))
  assert.equal(stale.code,409);assert.equal(stale.body.status,'stale')
  assert.equal((await f.write(path,command('accept',2))).body.state,'accepted')
  assert.equal((await f.get(path)).body.feedback,null)
  assert.equal((await f.write(path,command('attempt',3))).body.state,'attempted')
  assert.equal((await f.write(path,command('no_feedback',4))).body.state,'no_feedback')
  assert.equal((await f.get(path)).body.feedback,null)
  assert.equal((await f.write(path,command('feedback',5,{feedback}))).body.state,'feedback_recorded')
  assert.deepEqual((await f.get(path)).body.feedback,{kind:'self_report',text:feedback})
  assert.deepEqual(await f.json('/api/state'),oldState,'no public chat mutation')
  assert.deepEqual(await f.json('/api/personal-profile'),oldProfile,'no profile mutation')
  assertNoPrivate(await f.json('/api/chats/'+a))
  assert.equal(f.modelInputs.length,before,'nothing reaches even the injected model')
  assert.deepEqual(f.sourceCalls,[])

  await f.stop();await f.start()
  assert.equal((await f.get(path)).body.feedback.text,feedback)
  const ordinary=await f.reply(a,'Uma nova mensagem normal.')
  assertNoPrivate(ordinary);assertNoPrivate(f.modelInputs)
  assert.equal(f.records().length,1,'ordinary generation never records an intervention')
})

test('private transport rejects wrong origin/surface, unsupported methods, and invalid bytes before writes',async t=>{
  const f=await fixture(t);await f.start()
  const a=await f.chat('Fixture C'), turn=(await f.reply(a,'Mensagem sintética C.')).assistantMessage.id
  const path=route(a,turn), add=command('propose',0,{plan})
  assert.equal((await f.send(path)).code,403)
  assert.equal((await f.write(path,add,{access:headers})).code,403)
  const offOrigin=await f.write(path,add,{access:{...headers,Origin:'http://outside.invalid'}})
  assert.equal(offOrigin.code,403);assertPrivateHeaders(offOrigin)
  assert.equal((await f.get(path,{method:'OPTIONS'})).code,405)
  assert.equal((await f.get(path,{method:'DELETE'})).code,405)
  assert.equal((await f.get(path+'?stale=1')).code,404)
  assert.equal((await f.get(route('1',turn))).code,404)
  assert.equal((await f.get(route(a,'1'))).code,404)
  assert.equal((await f.write(path,add,{type:'text/plain'})).code,415)
  assert.equal((await f.write(path,undefined,{raw:new Uint8Array([0xff])})).code,400)
  assert.equal((await f.write(path,command('propose',0,{plan:{...plan,action:'\ud800'}}))).code,400)
  assert.equal((await f.write(path,command('propose',0,{plan:{...plan,action:'linha 1\nlinha 2'}}))).code,400)
  assert.equal((await f.write(path,undefined,{raw:' '.repeat(8193)})).code,413)
  const chunks=new ReadableStream({start(c){
    c.enqueue(Buffer.alloc(5000,32));c.enqueue(Buffer.alloc(4000,32));c.close()
  }})
  // A separate bounded request sends chunks without Content-Length.
  assert.equal((await f.write(path,undefined,{raw:chunks})).code,413)
  assert.deepEqual(f.records(),[])
  assert.equal((await f.write(path,add)).code,200,'positive control')
})

test('private erasure survives missing source; ordinary chat deletion removes receipts',async t=>{
  const f=await fixture(t);await f.start()
  const a=await f.chat('Fixture D'), b=await f.chat('Fixture E')
  const aa=await f.reply(a,'Mensagem sintética D.'), bb=await f.reply(b,'Mensagem sintética E.')
  const aPath=route(a,aa.assistantMessage.id), bPath=route(b,bb.assistantMessage.id)
  const add=command('propose',0,{plan})
  assert.equal((await f.write(aPath,add)).code,200)
  assert.equal((await f.write(bPath,command('propose',0,{plan}))).code,200)
  await f.stop()
  // There is no standalone edit/regenerate HTTP route in this version. Model the
  // source turn disappearing by editing only the disposable fixture while stopped.
  f.db(sqlite=>{
    const row=sqlite.prepare('SELECT history_chat_json FROM chats WHERE public_uuid=?').get(a)
    const history=JSON.parse(row.history_chat_json)
    assert.equal(history.length,2)
    sqlite.prepare('UPDATE chats SET history_chat_json=? WHERE public_uuid=?').run(JSON.stringify(history.slice(0,1)),a)
  },{write:true})
  await f.start()
  assert.equal((await f.get(aPath)).code,404)
  assert.equal((await f.write(aPath,command('accept',1))).code,404)
  const erase=command('erase',1)
  assert.equal((await f.write(route(b,aa.assistantMessage.id),erase)).code,404)
  assert.equal((await f.write(aPath,erase)).body.status,'erased')
  assert.equal((await f.write(aPath,erase)).body.status,'erased')
  assert.equal((await f.write(aPath,add)).code,404)
  assert.equal((await f.send('/api/chats/'+b,{method:'DELETE'})).code,200)
  assert.deepEqual(f.records().map(x=>({...x})),[{id:aa.assistantMessage.id,state:'erased',revision:2,
    plan_json:null,feedback:null,turn_uuid:null}])
  assert.equal(f.db(s=>s.prepare('SELECT COUNT(*) AS n FROM mentor_intervention_receipts').get().n),0)
})

test('pinned previous HTTP runtime never exposes the private ledger; candidate reopens it',async t=>{
  if(!process.env.PSYKCHAT_INTERVENTION_BASELINE){
    t.skip('Set PSYKCHAT_INTERVENTION_BASELINE to a clean f6e01ab server checkout');return
  }
  const base=resolve(process.env.PSYKCHAT_INTERVENTION_BASELINE)
  assert.equal(execFileSync('git',['-C',base,'rev-parse','--short=7','HEAD'],{encoding:'utf8'}).trim(),'f6e01ab')
  assert.equal(execFileSync('git',['-C',base,'status','--porcelain','--','server'],{encoding:'utf8'}).trim(),'')
  const {createPsykChatRuntime:old}=await import(pathToFileURL(join(base,'server','runtimeHttp.mjs')).href)
  const f=await fixture(t);await f.start(old)
  const a=await f.chat('Fixture old'), turn=(await f.reply(a,'Mensagem sintética antiga.')).assistantMessage.id
  const path=route(a,turn)
  await f.stop();await f.start()
  const put=await f.write(path,command('propose',0,{plan}))
  assert.equal(put.code,200)
  await f.stop();await f.start(old)
  assert.equal((await f.get(path)).code,404)
  assertNoPrivate(await f.json('/api/state'));assertNoPrivate(await f.json('/api/chats/'+a))
  const ordinary=await f.reply(a,'Mensagem normal na versão antiga.')
  assertNoPrivate(ordinary);assertNoPrivate(f.modelInputs)
  await f.stop();await f.start()
  assert.deepEqual((await f.get(path)).body.plan,{...plan,hypothesisKind:'hypothesis'})
})
