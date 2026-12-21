import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const date = '2026-12-20'
const firstText = 'Preferência histórica íntegra e acentuada'
const otherText = 'Instrumento secundário sem relação'
const archiveId = 'v49:digest:1'
const shapedHistory = [{
  id:'message-1',author:'assistant',text:'Registro sintético',
  memoryIds:[41],
  memoryMatches:[{memoryId:41,similarityPercent:93}],
  memoryEvent:{reason:'created',memoryId:41,detail:'proveniência antiga'},
  memoryEvents:[{reason:'created',memoryId:41,detail:'registro antigo'}],
  memoryFeedbacks:[{memoryId:41,memoryText:firstText,score:1,status:'positive',detail:'feedback histórico'}],
  mentorAnalysis:{used:[{kind:'memory',id:41,stage:'local_selection'}, {kind:'archive_memory',id:archiveId,stage:'local_selection'}]},
}]
const seedSql = "INSERT INTO memories(id,text,created_at,updated_at,feedback_score,usage_count,embedding,status_history_json) VALUES(?,?,?,?,?,?,?,?)"
const seedHistory = 'INSERT INTO chats(id,title,created_at,updated_at,history_chat_json,pinned) VALUES(?,?,?,?,?,?)'
const vec = values => Buffer.from(new Float32Array(values).buffer)

async function start(dbPath, t) {
  const calls=[]
  const llmClient={
    async embed(text) {
      calls.push(['embed', text])
      if (text.includes('Nova preferência')) return [0,0,1]
      return [1,0]
    },
    async generateText(_messages,{stage}={}) {
      calls.push(['text',stage])
      return stage === 'memory' ? '[]' : 'Resposta sintética'
    },
  }
  const runtime = await createPsykChatRuntime({dbPath,llmClient})
  await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+runtime.server.address().port
  let closed=false
  const close=async ()=>{
    if (closed) return
    closed=true
    try {await new Promise(resolve=>runtime.server.close(resolve))}
    finally {runtime.runtimeDb.close()}
  }
  t.after(close)
  return {origin,close,calls}
}

async function call(origin, route, method = 'GET', body) {
  const response=await fetch(origin+route,{
    method,
    ...(body===undefined?{}:{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}),
  })
  return {status:response.status,data:response.headers.get('content-type')?.includes('ndjson')
    ? (await response.text()).trim().split('\n').map(line=>JSON.parse(line))
    : await response.json()}
}

function openLegacy(dbPath) {
  const db=new DatabaseSync(dbPath)
  db.exec("CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT,text TEXT NOT NULL,created_at DATETIME NOT NULL," +
     "updated_at DATETIME NOT NULL,feedback_score REAL NOT NULL,usage_count INTEGER NOT NULL,embedding BLOB NOT NULL,status_history_json TEXT NOT NULL);" +
     "CREATE TABLE chats(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,created_at DATETIME NOT NULL," +
     "updated_at DATETIME NOT NULL,history_chat_json TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0)")
  db.prepare(seedSql).run(41,firstText,date,date,4,3,vec([1,0]),JSON.stringify([{status:'positive',at:date}]))
  db.prepare(seedSql).run(99,otherText,date,date,-1,2,vec([0,1]),'[]')
  db.prepare(seedHistory).run(19,'Conversa fixture',date,date,JSON.stringify(shapedHistory),0)
  db.close()
}

test('HTTP public memory UUIDs across legacy, update, creation, sources, stream and diagnostics', async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'psykchat-memory-identity-'))
  const dbPath=path.join(dir,'fixture.sqlite')
  let live
  t.after(async()=>{try {await live?.close()} finally {fs.rmSync(dir,{recursive:true,force:true})}})
  openLegacy(dbPath)
  live=await start(dbPath,t)
  let r=await call(live.origin,'/api/state')
  assert.equal(r.status,200)
  const original=r.data.memories.find(x=>x.text===firstText)
  const other=r.data.memories.find(x=>x.text===otherText)
  assert.match(original.id,v4)
  assert.match(other.id,v4)
  assert.notEqual(original.id,other.id)
  assert.equal(original.feedback_score,4)
  assert.equal(original.usage_count,3)
  assert.deepEqual(original.statusHistory,[{status:'positive',at:date}])
  assert.equal(live.calls.length,0)
  const chatId=r.data.chats[0].id
  const assertSource = chat => {
    const m=chat.messages[0]
    assert.deepEqual(JSON.parse(chat.history_chat_json),chat.messages)
    assert.equal(m.memoryIds[0],original.id)
    assert.equal(m.memoryMatches[0].memoryId,original.id)
    assert.equal(m.memoryEvent.memoryId,original.id)
    assert.equal(m.memoryEvents[0].memoryId,original.id)
    assert.equal(m.memoryFeedbacks[0].memoryId,original.id)
    assert.equal(m.mentorAnalysis.used[0].id,original.id)
    assert.equal(m.mentorAnalysis.used[1].id,archiveId)
  }
  assertSource(r.data.chats[0])
  assertSource((await call(live.origin,'/api/chats/'+chatId)).data.chat)
  for(const bad of ['00041','invalid','9007199254740993','3b6a2979-7211-4c28-9fea-7e2e4639751a']) {
    assert.equal((await call(live.origin,'/api/memories/'+bad,'PATCH',{text:'nao gravar'})).status,404)
    assert.equal((await call(live.origin,'/api/memories/'+bad,'DELETE')).status,404)
  }
  assert.equal(live.calls.length,0)
  r=await call(live.origin,'/api/memories/41','PATCH',{text:'Preferência histórica revisada'})
  assert.equal(r.status,200)
  assert.equal(r.data.state.memories.find(x=>x.id===original.id).text,'Preferência histórica revisada')
  assert.equal(r.data.state.memories.find(x=>x.id===other.id).text,otherText)
  r=await call(live.origin,'/api/memories/'+original.id.toUpperCase(),'PATCH',{text:firstText})
  assert.equal(r.status,200)
  assert.equal(r.data.state.memories.find(x=>x.id===original.id).text,firstText)
  r=await call(live.origin,'/api/memories','POST',{text:'Nova preferência distinta',chatId})
  assert.equal(r.status,200)
  const created=r.data.memoryEvent.memoryId
  assert.match(created,v4)
  assert.notEqual(created,original.id)
  assert.equal(r.data.eventMessage.memoryIds[0],created)
  assert.equal(r.data.eventMessage.memoryEvent.memoryId,created)
  assert.equal(r.data.state.memories.find(x=>x.id===created).text,'Nova preferência distinta')
  r=await call(live.origin,'/api/memories/embedding-similarity','POST',{text:firstText,page:0,pageSize:5})
  assert.equal(r.status,200)
  assert.equal(r.data.items[0].id,original.id)
  assert(r.data.items.every(item=>v4.test(item.id)))
  r=await call(live.origin,'/api/chats/'+chatId+'/messages/stream','POST',{text:'Pergunta de teste?'})
  assert.equal(r.status,200)
  assert.ok(r.data.length>1)
  const streamed=r.data.at(-1)
  assert.equal(streamed.done,true)
  assert(streamed.assistantMessage.memoryIds.includes(original.id))
  assert(streamed.assistantMessage.memoryMatches.some(ref=>ref.memoryId===original.id))
  assert(streamed.state.memories.every(item=>v4.test(item.id)))
  const probe=new DatabaseSync(dbPath)
  try {
    const pk=probe.prepare('SELECT id FROM memories WHERE public_uuid=?').get(created).id
    assert.equal((await call(live.origin,'/api/memories/'+pk,'DELETE')).status,404)
    assert.equal(probe.prepare('SELECT count(*) n FROM memory_legacy_aliases').get().n,2)
    assert.throws(()=>probe.prepare("UPDATE memories SET public_uuid=NULL WHERE id=41").run(),/immutable/)
    assert.throws(()=>probe.prepare("UPDATE memories SET public_uuid=? WHERE id=99").run(original.id),/immutable/)
    assert.throws(()=>probe.prepare("INSERT INTO memories(text,created_at,updated_at,feedback_score,usage_count,embedding,status_history_json,public_uuid) VALUES(?,?,?,0,0,?,'[]',?)")
      .run('duplicate',date,date,vec([0]),original.id),/UNIQUE/)
  } finally {probe.close()}
  await live.close()
  live=await start(dbPath,t)
  r=await call(live.origin,'/api/state')
  assert.equal(r.data.memories.find(x=>x.text===firstText).id,original.id)
  assert.equal(r.data.memories.find(x=>x.text==='Nova preferência distinta').id,created)
  r=await call(live.origin,'/api/memories/'+original.id,'DELETE')
  assert.equal(r.status,200)
  const after=r.data.state.chats[0].messages[0]
  assert.deepEqual(after.memoryIds,[])
  assert.deepEqual(after.memoryMatches,[])
  assert.equal(after.memoryEvent,null)
  assert.deepEqual(after.memoryFeedbacks,[])
  assert(!JSON.stringify(after).includes(firstText),'deleted memory snapshots must not survive in linked machine metadata')
  assert.deepEqual(after.mentorAnalysis.used.map(x=>x.id),[archiveId])
  assert.equal((await call(live.origin,'/api/memories/41','DELETE')).status,404)
  assert.equal((await call(live.origin,'/api/memories/'+original.id,'DELETE')).status,404)

  // Simulate an older process explicitly reusing a retired internal row ID.
  const prior=new DatabaseSync(dbPath)
  try {prior.prepare(seedSql).run(41,'Novo registro no espaço antigo',date,date,0,0,vec([0]),'[]')}
  finally {prior.close()}
  assert.equal((await call(live.origin,'/api/memories/41','DELETE')).status,404)
  r=await call(live.origin,'/api/state')
  const replaced=r.data.memories.find(x=>x.text==='Novo registro no espaço antigo')
  assert.match(replaced.id,v4)
  assert.notEqual(replaced.id,original.id)
  const remains=r.data.chats[0].messages[0]
  assert.equal(remains.memoryEvent,null)
  assert.deepEqual(remains.memoryFeedbacks,[])

  // A rollback-era INSERT not reusing a public number gains its own alias.
  const compatibility=new DatabaseSync(dbPath)
  try {compatibility.prepare(seedSql).run(204,'Legado depois de reversão',date,date,0,0,vec([0]),'[]')}
  finally {compatibility.close()}
  r=await call(live.origin,'/api/memories/204','PATCH',{text:'Atualizada por alias recém-criado'})
  assert.equal(r.status,200)
  assert(r.data.state.memories.some(x=>v4.test(x.id)&&x.text==='Atualizada por alias recém-criado'))
})

test('official React memory controls use the UUID and survive refresh (isolated browser)', {
  skip: process.env.PSYKCHAT_MEMORY_UUID_BROWSER !== '1',
}, async t=>{
  const { createRequire }=await import('node:module')
  const require=createRequire(import.meta.url)
  let pw
  try {pw=require('playwright')}
  catch {pw=require(path.join(process.env.APPDATA,'npm','node_modules','playwright'))}
  const {preview}=await import('vite')
  const root=path.dirname(path.dirname(import.meta.filename))
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'psykchat-memory-uuid-browser-'))
  const dbPath=path.join(dir,'fixture.sqlite')
  let api, ui, browser
  t.after(async()=>{
    try {await browser?.close()}
    finally {
      try {await ui?.close()}
      finally {
        try {await api?.close()}
        finally {fs.rmSync(dir,{recursive:true,force:true})}
      }
    }
  })
  openLegacy(dbPath)
  api=await start(dbPath,t)
  const seed=(await call(api.origin,'/api/state')).data
  const id=seed.memories.find(x=>x.text===firstText).id
  assert.match(id,v4)
  const dist=path.resolve(root,process.env.PSYKCHAT_TEST_DIST||'dist')
  assert(fs.existsSync(path.join(dist,'index.html')), 'Run the same-origin build before Chromium')
  ui=await preview({
    root, configFile:false, envDir:false, publicDir:false, build:{outDir:dist},
    preview:{host:'127.0.0.1',port:0,strictPort:true,open:false,proxy:{'/api':api.origin}},
  })
  const origin='http://127.0.0.1:'+ui.httpServer.address().port
  browser=await pw.chromium.launch({headless:true})
  const page=await browser.newPage({viewport:{width:1366,height:850}})
  const errors=[]
  const network=[]
  const denied=[]
  await page.route('**/*',route=>{
    if(new URL(route.request().url()).origin===origin) return route.continue()
    denied.push(route.request().resourceType())
    return route.abort()
  })
  page.on('pageerror',error=>errors.push(error.message))
  page.on('request',q=>{if(q.method()!=='GET')network.push([q.method(),new URL(q.url()).pathname])})
  const url=origin+'/config/memoria'
  assert.equal((await page.goto(url,{timeout:14000})).status(),200)
  const row=page.getByRole('row').filter({ hasText:firstText })
  await row.getByRole('button',{name:'Editar',exact:true}).click({timeout:8000})
  const dialog=page.getByRole('dialog')
  const changed='Preferência editada pelo navegador'
  await dialog.locator('#saved-memory-text').fill(changed)
  await Promise.all([page.waitForResponse(response=>
    new URL(response.url()).pathname==='/api/memories/'+id && response.request().method()==='PATCH' && response.status()===200,
    {timeout:9000}),
    dialog.getByRole('button',{name:'Salvar',exact:true}).click(),
  ])
  await page.getByRole('row').filter({hasText:changed}).waitFor()
  assert.equal((await page.reload()).status(),200)
  const edited=page.getByRole('row').filter({hasText:changed})
  await edited.getByRole('button',{name:'Apagar',exact:true}).waitFor()
  const afterEdit=(await call(api.origin,'/api/state')).data.memories
  assert.equal(afterEdit.find(x=>x.text===changed).id,id)
  await Promise.all([page.waitForResponse(response=>
    new URL(response.url()).pathname==='/api/memories/'+id && response.request().method()==='DELETE' && response.status()===200,
    {timeout:9000}),
    edited.getByRole('button',{name:'Apagar',exact:true}).click(),
  ])
  await edited.waitFor({state:'hidden'})
  assert.equal((await page.reload()).status(),200)
  await page.getByRole('row').filter({hasText:otherText}).waitFor()
  assert.equal(await edited.count(),0)
  assert.deepEqual(network,[['PATCH','/api/memories/'+id],['DELETE','/api/memories/'+id]])
  assert.deepEqual(errors,[])
  assert.deepEqual(denied,[])
  assert.equal(api.calls.every(([kind])=>kind==='embed'),true)
  assert.deepEqual((await call(api.origin,'/api/state')).data.memories.map(x=>x.text),[otherText])
})
