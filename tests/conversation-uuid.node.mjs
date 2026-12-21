import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const oldSchema = `CREATE TABLE chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL, history_chat_json TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0)`
const legacyInsert = 'INSERT INTO chats(id,title,created_at,updated_at,history_chat_json,pinned) VALUES (?,?,?,?,?,?)'
const date = '2026-12-20'
const history = JSON.stringify([{id:'msg-1',author:'user',text:'original private fixture'}])
const llmClient = {embed: async()=>[],generateText: async()=>''}

async function serve(dbPath) {
  const runtime = await createPsykChatRuntime({dbPath,llmClient})
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
  const origin = 'http://127.0.0.1:'+runtime.server.address().port
  return {
    origin,
    async close(){ await new Promise(resolve=>runtime.server.close(resolve)); runtime.runtimeDb.close() },
  }
}
async function request(origin, route, method = 'GET', body) {
  const res = await fetch(origin+route,{method,headers:{'Content-Type':'application/json'},
    ...(body === undefined ? {} : {body:JSON.stringify(body)})})
  return {status:res.status,body:res.headers.get('content-type')?.includes('ndjson')
    ? (await res.text()).trim().split('\n').map(line=>JSON.parse(line))
    : await res.json()}
}
function assertPublicChat(chat) {
  assert.match(chat.id,uuid)
  assert(!Object.hasOwn(chat,'uuid'))
  assert(!Object.hasOwn(chat,'legacyId'))
  return chat.id
}

test('legacy migration, UUID CRUD and streamed state on the real local API', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'psykchat-chat-identity-'))
  const dbPath=path.join(dir,'fixture.sqlite')
  let live
  t.after(async()=> {
    try { if(live) await live.close() }
    finally { fs.rmSync(dir,{recursive:true,force:true}) }
  })
  const seed=new DatabaseSync(dbPath)
  seed.exec(oldSchema)
  seed.prepare(legacyInsert).run(19,'Legacy title',date,date,history,1)
  seed.prepare(legacyInsert).run(27,'Another legacy',date,date,'[]',0)
  seed.close()
  live=await serve(dbPath)
  let r=await request(live.origin,'/api/state')
  const [fromState,otherState]=r.body.chats.map(assertPublicChat)
  assert.notEqual(fromState,otherState)
  r=await request(live.origin,'/api/chats/19')
  assert.equal(r.status,200)
  assert.equal(assertPublicChat(r.body.chat),fromState)
  assert.equal(r.body.chat.messages[0].text,'original private fixture')
  assert.equal((await request(live.origin,'/api/chats/'+fromState.toUpperCase())).body.chat.id,fromState)
  r=await request(live.origin,'/api/chats','POST',{title:'New public chat'})
  const created=assertPublicChat(r.body.chat)
  assert.equal(new Set([created,fromState,otherState]).size,3)
  r.body.state.chats.forEach(assertPublicChat)
  const probe=new DatabaseSync(dbPath)
  const pk=probe.prepare('SELECT id FROM chats WHERE public_uuid = ?').get(created).id
  assert.equal(probe.prepare('SELECT COUNT(*) AS n FROM chat_legacy_aliases').get().n,2)
  assert.throws(()=>probe.prepare(`INSERT INTO chats(title,created_at,updated_at,history_chat_json,public_uuid)
    VALUES ('Duplicate',?,?, '[]',?)`).run(date,date,created),/UNIQUE/)
  assert.throws(()=>probe.prepare('UPDATE chats SET public_uuid=NULL WHERE id=?').run(pk),/immutable/)
  probe.close()
  for(const bad of [String(pk),'00019','9007199254740999','not-an-id','00000000-0000-4000-8000-000000000000']) {
    assert.equal((await request(live.origin,'/api/chats/'+bad)).status,404)
    assert.equal((await request(live.origin,'/api/chats/'+bad+'/messages/stream','POST',{text:'must not write'})).status,404)
  }
  r=await request(live.origin,'/api/chats/'+created+'/title','PATCH',{title:'New name'})
  assert(r.body.state.chats.some(chat=>chat.id===created&&chat.title==='New name'))
  r=await request(live.origin,'/api/chats/'+created+'/toggle-pin','POST',{})
  assert(r.body.state.chats.some(chat=>chat.id===created&&chat.pinned))
  r=await request(live.origin,'/api/chats/'+created+'/messages/stream','POST',{text:'Browser stream fixture'})
  assert.equal(r.status,200)
  assert(r.body.length>=2)
  for(const event of r.body) event.state.chats.forEach(assertPublicChat)
  const answer=r.body.at(-1).assistantMessage
  assert.equal(r.body.at(-1).done,true)
  if(answer) assert.equal((await request(live.origin,'/api/chats/'+created+'/messages/'+answer.id+'/rating','POST',{rating:1})).status,200)

  // Rollback-compatible legacy SQL (same explicit INSERT and UPDATE columns).
  await live.close()
  live=null
  const old=new DatabaseSync(dbPath)
  old.prepare(legacyInsert).run(40,'Created by older runtime',date,date,'[]',0)
  old.prepare('UPDATE chats SET title=? WHERE id=?').run('Legacy rename retained',19)
  const insertedDuringRollback=old.prepare('SELECT public_uuid FROM chats WHERE id=40').get().public_uuid
  assert.match(insertedDuringRollback,uuid)
  old.close()
  live=await serve(dbPath)
  assert.equal((await request(live.origin,'/api/chats/19')).body.chat.id,fromState)
  assert.equal((await request(live.origin,'/api/chats/'+created)).body.chat.id,created)
  assert.equal((await request(live.origin,'/api/chats/40')).body.chat.id,insertedDuringRollback)
  assert.equal((await request(live.origin,'/api/chats/19')).body.chat.title,'Legacy rename retained')
  assert.equal((await request(live.origin,'/api/chats/19','DELETE')).status,200)
  const reuse=new DatabaseSync(dbPath)
  reuse.prepare(legacyInsert).run(19,'Different conversation must not inherit 19',date,date,'[]',0)
  const distinct=reuse.prepare('SELECT public_uuid FROM chats WHERE id=19').get().public_uuid
  reuse.close()
  assert.notEqual(distinct,fromState)
  assert.equal((await request(live.origin,'/api/chats/19')).status,404)
  assert.equal((await request(live.origin,'/api/chats/'+fromState)).status,404)
  assert.equal((await request(live.origin,'/api/chats/'+distinct)).body.chat.id,distinct)
})
