import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const hidden='Sintetica sigilosa zeta camada'
const normal='Preferencia sintetica independente'
const vector=() => Buffer.from(new Float32Array([1,0]).buffer)
const date='2026-12-20'
const uid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
test('local archive is reversible and cannot be retrieved, embedded, or cited',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'psyk-memory-lifecycle-'))
  const dbPath=path.join(dir,'synthetic.sqlite')
  let close
  t.after(async()=>{await close?.();fs.rmSync(dir,{force:true,recursive:true})})
  let db=new DatabaseSync(dbPath)
  db.exec("CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT,text TEXT NOT NULL,created_at DATETIME NOT NULL,updated_at DATETIME NOT NULL,feedback_score REAL NOT NULL DEFAULT 0,usage_count INTEGER NOT NULL DEFAULT 0,embedding BLOB NOT NULL,status_history_json TEXT NOT NULL DEFAULT '[]')")
  const seed=db.prepare("INSERT INTO memories(id,text,created_at,updated_at,embedding) VALUES(?,?,?,?,?)")
  seed.run(41,hidden,date,date,vector());seed.run(42,normal,date,date,vector());db.close()
  const events=[]
  const rt=await createPsykChatRuntime({dbPath,llmClient:{
    embed:async text=>{events.push(['embed',text]);return [1,0]},
    generateText:async (messages,options={})=>{events.push(['generate',messages]);return options.stage==='reply'?'Resposta sintetica':'[]'},
  }})
  await new Promise(resolve=>rt.server.listen(0,'127.0.0.1',resolve))
  close=async()=>{await new Promise(resolve=>rt.server.close(resolve));rt.runtimeDb.close()}
  const origin='http://127.0.0.1:'+rt.server.address().port
  const privateHeaders={'x-psykchat-surface':'memory-settings','sec-fetch-site':'same-origin','origin':origin}
  async function call(route,method='GET',payload,extra={}) {
     const r=await fetch(origin+route,{method,headers:{...extra,...(payload===undefined?{}:{'Content-Type':'application/json'})},body:payload===undefined?undefined:JSON.stringify(payload)})
     return {code:r.status, data:r.headers.get('content-type')?.includes('ndjson')
        ?(await r.text()).trim().split('\n').map(JSON.parse):await r.json()}
  }
  const before=(await call('/api/state')).data
  const memory=before.memories.find(m=>m.text===hidden)
  assert.match(memory.id,uid)
  assert.equal((await call('/api/memories/archived')).code,403)
  assert.equal((await call('/api/memories/'+memory.id,'PATCH',{archived:true},{...privateHeaders,origin:'https://untrusted.invalid'})).code,403)
  let res=await call('/api/memories/'+memory.id,'PATCH',{archived:true},privateHeaders)
  assert.equal(res.code,200);assert.deepEqual(res.data.state.memories.map(m=>m.text),[normal])
  assert.equal(events.length,0,'Archive must not call the model')
  res=await call('/api/memories/archived','GET',undefined,privateHeaders)
  assert.deepEqual(res.data.memories.map(m=>[m.id,m.text]),[[memory.id,hidden]])
  assert.equal(res.data.memories[0].embedding,undefined)
  const sim=await call('/api/memories/embedding-similarity','POST',{text:'camada zeta'})
  assert.equal(sim.code,200)
  assert(!JSON.stringify(sim.data).includes(hidden))
  const chat=(await call('/api/chats','POST',{title:'Fixture'})).data.chat
  const stream=await call('/api/chats/'+chat.id+'/messages/stream','POST',{text:'Quero recordar contexto relevante'})
  assert.equal(stream.code,200)
  assert(!JSON.stringify(events).includes(hidden),'Archived text must not enter generated context')
  assert.equal((await call('/api/memories/'+memory.id,'DELETE')).code,404)
  res=await call('/api/memories/'+memory.id,'PATCH',{archived:false},privateHeaders)
  assert.deepEqual(res.data.state.memories.find(m=>m.id===memory.id)?.text,hidden)
  const edit='Sintetica guardada com revisao'
  res=await call('/api/memories/'+memory.id,'PATCH',{text:edit})
  assert.deepEqual(res.data.state.memories.find(m=>m.id===memory.id)?.text,edit)
  await call('/api/memories/'+memory.id,'PATCH',{archived:true},privateHeaders)
  assert.equal((await call('/api/memories/'+memory.id,'DELETE',undefined,privateHeaders)).code,200)
  assert.equal((await call('/api/memories/'+memory.id,'PATCH',{archived:false},privateHeaders)).code,404)
  db=new DatabaseSync(dbPath,{readOnly:true})
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM memories WHERE id=41').get().n,0)
    assert.equal(db.prepare('SELECT count(*) n FROM memory_archived WHERE id=41').get().n,0)
    assert.equal(db.prepare('SELECT count(*) n FROM memories WHERE id=42').get().n,1)
  }finally{db.close()}
})
