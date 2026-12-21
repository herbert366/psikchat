import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const absent = '00000000-0000-4000-8000-000000000000'
const date = '2026-12-20'
const fixtureGoal = 'Preserve Caf\u00e9, \u5b66\u4e60, e\u0301, emoji \u{1f98a}, "quotes", \\ and\nsecond line exactly.'
const legacyChat = 'INSERT INTO chats(id,title,created_at,updated_at,history_chat_json,pinned) VALUES (?,?,?,?,?,0)'
const oldSchema = 'CREATE TABLE chats (id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,' +
  'created_at DATETIME NOT NULL,updated_at DATETIME NOT NULL,history_chat_json TEXT NOT NULL,pinned INTEGER NOT NULL DEFAULT 0);'+
  'CREATE TABLE message_feedbacks(id INTEGER PRIMARY KEY AUTOINCREMENT,chat_id INTEGER NOT NULL,message_id TEXT NOT NULL,' +
  'type TEXT NOT NULL,content TEXT NOT NULL,created_at DATETIME NOT NULL,embedding BLOB NOT NULL);'
const msg = (id, author, text, extra = {}) => ({id,author,text,...extra})
const fakeClient = () => {
  const calls = { embed: 0, generate: 0 }
  return {calls,
    llmClient:{
      embed: async () => { calls.embed++; return [1,0] },
      generateText: async (_messages, opts) => { calls.generate++; return opts?.stage === 'reply' ? 'Synthetic reply' : '' },
    },
  }
}
async function serve(dbPath, llmClient, distPath) {
  const runtime = await createPsykChatRuntime({
    dbPath, llmClient,
    collectAudit: () => { throw new Error('Unexpected audit access in message UUID fixture') },
  })
  if (distPath) {
    const dist=path.resolve(distPath)
    const [api]=runtime.server.listeners('request')
    runtime.server.removeListener('request',api)
    runtime.server.on('request',(request,response)=>{
      const route=new URL(request.url,'http://127.0.0.1').pathname
      if(route.startsWith('/api/')) return api(request,response)
      const file=path.resolve(dist, route.startsWith('/assets/') ? route.slice(1) : 'index.html')
      if(!file.startsWith(dist+path.sep) || !fs.existsSync(file)) {response.writeHead(404).end();return}
      const content= {'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'}[path.extname(file)]
      response.writeHead(200,{'Content-Type':content ?? 'application/octet-stream'})
      fs.createReadStream(file).pipe(response)
    })
  }
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve))
  return {
    url: 'http://127.0.0.1:'+runtime.server.address().port,
    async close(){ await new Promise(resolve => runtime.server.close(resolve)); runtime.runtimeDb.close() },
  }
}
async function req(live, route, method='GET', data) {
  const response = await fetch(live.url+route, {
    method, headers:{ 'content-type':'application/json' },
    ...(data === undefined ? {} : {body:JSON.stringify(data)}),
  })
  assert.equal(response.status, 200, await response.clone().text())
  return response.headers.get('content-type')?.includes('ndjson')
    ? (await response.text()).trim().split('\n').map(line=>JSON.parse(line))
    : response.json()
}
function snapshot(chat) {
  assert.deepEqual(JSON.parse(chat.history_chat_json), chat.messages)
  for (const m of chat.messages) {
    assert.match(m.id, uuid)
    assert(!Object.hasOwn(m, 'publicUuid'))
    if (m.weeklyRequestId != null) assert.match(m.weeklyRequestId, uuid)
  }
  return chat.messages
}
function fixtures(t, histories) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'psykchat-message-uuid-'))
  const dbPath=path.join(dir,'fixture.sqlite')
  const seed=new DatabaseSync(dbPath)
  try {
    seed.exec(oldSchema)
    for (const [chatId, messages] of histories) seed.prepare(legacyChat).run(chatId, 'Synthetic '+chatId, date, date, JSON.stringify(messages))
    seed.prepare('INSERT INTO message_feedbacks(chat_id,message_id,type,content,created_at,embedding) VALUES(?,?,?,?,?,?)')
      .run(histories[0][0], 'message-2','good', fixtureGoal, date, Buffer.from(new Float32Array([1,0]).buffer))
  } finally { seed.close() }
  let live
  t.after(async()=>{ if(live) await live.close(); fs.rmSync(dir,{recursive:true,force:true}) })
  return {dbPath, async start(client, distPath){ if(live) {await live.close(); live=null} live=await serve(dbPath,client,distPath);return live },
    async stop(){if(live){await live.close();live=null}},
  }
}

test('legacy association names become UUIDs over real local HTTP, without altering rollback/feedback identities', async t => {
  const seedMessages=[
    msg('message-1','user','Prior question'),
    msg('message-2','assistant',fixtureGoal,{rating:1}),
    msg('message-3','assistant','Weekly turn',{weeklyRequestId:'message-1'}),
    msg('message-4','system','Prior note event'),
  ]
  const f=fixtures(t, [[19,seedMessages],[28,[msg('message-2','assistant','Different chat')]]])
  const {llmClient,calls}=fakeClient()
  let live=await f.start(llmClient)
  const a=(await req(live,'/api/chats/19')).chat
  const b=(await req(live,'/api/chats/28')).chat
  const identities=snapshot(a).map(m=>m.id)
  assert.equal(new Set([...identities,...snapshot(b).map(m=>m.id)]).size,5)
  assert.equal(a.messages[1].text,fixtureGoal)
  assert.equal(a.messages[1].rating,1)
  assert.equal(a.messages[2].weeklyRequestId,identities[0])
  assert(!JSON.stringify(a).includes('message-'))
  const rated = await req(live,'/api/chats/'+a.id+'/messages/message-2/rating','POST',{rating:-1})
  assert.equal(snapshot(rated.state.chats.find(c=>c.id===a.id))[1].rating,-1)
  await req(live,'/api/chats/'+a.id+'/messages/'+identities[1].toUpperCase()+'/rating','POST',{rating:1})
  for (const id of [identities[0], b.messages[0].id, absent]) {
    await req(live,'/api/chats/'+a.id+'/messages/'+id+'/rating','POST',{rating:-1})
  }
  assert.deepEqual(calls,{embed:2,generate:0})
  await f.stop()
  const legacy=new DatabaseSync(f.dbPath)
  try {
    const stored=JSON.parse(legacy.prepare('SELECT history_chat_json FROM chats WHERE id=19').get().history_chat_json)
    assert.deepEqual(stored.map(m=>m.id),seedMessages.map(m=>m.id))
    assert.equal(stored[2].weeklyRequestId,'message-1')
    assert.equal(stored[1].text,fixtureGoal)
    assert.deepEqual(legacy.prepare('SELECT message_id FROM message_feedbacks ORDER BY id').all().map(x=>x.message_id),
      ['message-2','message-2','message-2'])
    stored.push(msg('message-200','assistant','Added by previous runtime'))
    legacy.prepare('UPDATE chats SET history_chat_json=? WHERE id=19').run(JSON.stringify(stored))
  } finally { legacy.close() }
  live=await f.start(llmClient)
  const after=(await req(live,'/api/chats/'+a.id)).chat
  assert.deepEqual(snapshot(after).slice(0,4).map(m=>m.id),identities)
  assert.equal(after.messages[4].text,'Added by previous runtime')
  await req(live,'/api/chats/'+a.id+'/messages/message-200/rating','POST',{rating:1})
  assert.equal((await req(live,'/api/chats/'+a.id)).chat.messages[4].rating,1)
  const lastPublicId=after.messages[4].id
  live=await f.start(llmClient)
  assert.equal((await req(live,'/api/chats/'+a.id)).chat.messages[4].id,lastPublicId)
})

test('new messages have one public UUID across streamed progress, state, detail and rating', async t => {
  const f=fixtures(t, [[19,[msg('message-2','assistant',fixtureGoal)]]])
  const {llmClient}=fakeClient()
  let live=await f.start(llmClient)
  const created = await req(live,'/api/chats','POST',{title:'Synthetic stream'})
  const key=created.chat.id
  const stream=await req(live,'/api/chats/'+key+'/messages/stream','POST',{text:'Plain synthetic request'})
  const final=stream.at(-1)
  assert.equal(final.done,true)
  assert.match(final.userMessage.id,uuid)
  assert.match(final.assistantMessage.id,uuid)
  assert.notEqual(final.assistantMessage.id,final.userMessage.id)
  for (const event of stream) {
    assert.equal(event.userMessage.id,final.userMessage.id)
    snapshot(event.state.chats.find(c=>c.id===key))
  }
  assert.equal(final.assistantMessage.text,'Synthetic reply')
  await req(live,'/api/chats/'+key+'/messages/'+final.assistantMessage.id+'/rating','POST',{rating:1})
  live=await f.start(llmClient)
  const state=await req(live,'/api/state')
  const restored=snapshot(state.chats.find(c=>c.id===key))
  assert.deepEqual(restored.map(m=>m.id),[final.userMessage.id,final.assistantMessage.id])
  assert.equal(restored[1].rating,1)
})

test('ambiguous legacy aliases cannot rate the wrong message, even within one chat', async t => {
  const f=fixtures(t, [[19,[msg('message-2','assistant','First'),msg('message-2','assistant','Second')]]])
  const {llmClient,calls}=fakeClient()
  const live=await f.start(llmClient)
  const chat=(await req(live,'/api/chats/19')).chat
  const [one,two]=snapshot(chat)
  assert.notEqual(one.id,two.id)
  await req(live,'/api/chats/'+chat.id+'/messages/message-2/rating','POST',{rating:-1})
  assert.equal(calls.embed,0)
  await req(live,'/api/chats/'+chat.id+'/messages/'+two.id+'/rating','POST',{rating:-1})
  const after=(await req(live,'/api/chats/'+chat.id)).chat
  assert.deepEqual(after.messages.map(m=>m.rating),[0,-1])
})

const browserDist = process.env.PSYKCHAT_MESSAGE_UUID_DIST
test('isolated Chromium rates the migrated message over UUID and shows the rating after F5',
  { skip: !browserDist }, async t => {
    const {createRequire}=await import('node:module')
    const require=createRequire(import.meta.url)
    let chromium
    try { ({chromium}=require('playwright')) }
    catch { ({chromium}=require(path.join(process.env.APPDATA,'npm','node_modules','playwright'))) }
    const f=fixtures(t, [[19,[msg('message-2','assistant','Migrated rating fixture')]]])
    const {llmClient,calls}=fakeClient()
    const live=await f.start(llmClient, browserDist)
    const chat=(await req(live,'/api/chats/19')).chat
    const id=snapshot(chat)[0].id
    const url=live.url+'/conversa/'+chat.id
    const c=await chromium.launch({headless:true})
    const context=await c.newContext({viewport:{width:1366,height:820}})
    const page=await context.newPage()
    page.setDefaultTimeout(8000)
    const pageErrors=[]
    const external=[]
    page.on('pageerror',e=>pageErrors.push(e.message))
    await page.route('**/*',route=>{
      const target=new URL(route.request().url())
      if (target.origin===live.url) return route.continue()
      external.push(target.origin)
      return route.abort()
    })
    try {
      assert.equal((await page.goto(url)).status(),200)
      await page.getByText('Migrated rating fixture',{exact:true}).waitFor()
      async function revealFeedback() {
        await page.locator('.profile-trigger').click()
        await page.getByRole('button',{name:'Diagn\u00f3sticos no chat'}).click()
      }
      await revealFeedback()
      const positive=page.getByRole('button',{name:'Resposta positiva'})
      assert.equal(await positive.getAttribute('aria-pressed'),'false')
      const requested=page.waitForResponse(response=>response.url().endsWith('/messages/'+id+'/rating') &&
        response.request().method()==='POST')
      await positive.click()
      assert.equal((await requested).status(),200)
      await page.waitForFunction(()=>document.querySelector('[aria-label="Resposta positiva"]')?.getAttribute('aria-pressed')==='true')
      assert.equal((await page.reload()).status(),200)
      await page.getByText('Migrated rating fixture',{exact:true}).waitFor()
      await revealFeedback()
      assert.equal(await positive.getAttribute('aria-pressed'),'true')
      assert.equal((await req(live,'/api/chats/'+chat.id)).chat.messages[0].rating,1)
      assert.deepEqual(pageErrors,[])
      assert.deepEqual(external,[])
      assert.deepEqual(calls,{embed:1,generate:0})
    } finally { await c.close() }
  })