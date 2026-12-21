import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { importLocalMemoryPackage } from '../server/localMemoryImport.mjs'
import { handleLocalMemoryEntries, manageLocalMemoryEntry, splitMemoryArchiveBytes } from '../server/localMemoryEntries.mjs'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const payload = Buffer.from('\uFEFFHeader\r\n\r\n\u00e7 \u4e2d e\u0301 \u{1f680}\nLOCAL_ARCHIVE_ONLY\rFinal')
const sha = b => createHash('sha256').update(b).digest('hex')
const get = (port, pathname, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  const req = request({host:'127.0.0.1', port, path:pathname, headers, method}, res => {
    const chunks=[]
    res.on('data', chunk=>chunks.push(chunk))
    res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))}))
  })
  req.on('error',reject)
  req.end()
})
const route = '/api/memory-imports/entries'
const browser = {'Sec-Fetch-Site':'same-origin','X-PsykChat-Surface':'memory-settings'}

test('Native line records preserve exact BOM, separators, Unicode and order', () => {
  const lines = splitMemoryArchiveBytes(payload)
  assert.equal(lines.length, 5)
  assert.equal(lines[1].text, '')
  assert.deepEqual(Buffer.from(lines.map(l=>l.text+l.ending).join('')), payload)
  assert.throws(()=>splitMemoryArchiveBytes(Buffer.from([0xf0,0xff])))
  assert.deepEqual(splitMemoryArchiveBytes(Buffer.from('a\n')), [{text:'a',ending:'\n'}])
})

test('official HTTP handler serves stable rows only on same-origin settings and does not mutate live memory format', async () => {
  const dir=mkdtempSync(path.join(os.tmpdir(),'psikchat-archive-table-fixture-'))
  const dbPath=path.join(dir,'fixture.sqlite')
  const sourcePath=path.join(dir,'fixture.txt')
  const calls=[]
  const llmClient={embed:async x=>{calls.push(x);return []},generateText:async x=>{calls.push(x);return ''}}
  const runtime=await createPsykChatRuntime({dbPath,llmClient})
  try {
    await runtime.runtimeDb.createMemory('Regular active memory')
    await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
    const {port}=runtime.server.address()
    assert.deepEqual((await get(port,route,browser)).body,{entries:[]})
    writeFileSync(sourcePath,payload)
    importLocalMemoryPackage({dbPath,sourcePath,expectedDigest:sha(payload),version:'Fixture',title:'Package test'})
    const modelCallsBefore=calls.length
    const first=await get(port,route,browser)
    const second=await get(port,route,browser)
    assert.deepEqual(first, {...second,headers:{...second.headers,date:first.headers.date}})
    assert.equal(first.status,200)
    assert.equal(first.headers['cache-control'],'no-store')
    assert.equal(first.headers['cross-origin-resource-policy'],'same-origin')
    assert(!('access-control-allow-origin' in first.headers))
    assert.deepEqual(first.body.entries.map(x=>x.text),['\uFEFFHeader','\u00e7 \u4e2d e\u0301 \u{1f680}','LOCAL_ARCHIVE_ONLY','Final'])
    assert.deepEqual(first.body.entries.map(x=>x.id),[1,3,4,5].map(n=>'archive:'+sha(payload)+':'+n))
    assert(first.body.entries.every(x=>x.status==='local_archive'&&x.title==='Package test'))
    for(const [headers,method,error] of [
      [{},'GET',403],
      [{'Sec-Fetch-Site':'same-origin'},'GET',403],
      [{'X-PsykChat-Surface':'memory-settings'},'GET',403],
      [{...browser,'Sec-Fetch-Site':'cross-site'},'GET',403],
      [{...browser,'Sec-Fetch-Site':'same-site'},'GET',403],
      [{...browser,Origin:'http://other.localhost'},'GET',403],
      [{...browser,Host:'other.localhost'},'GET',403],
      [{...browser,'X-Forwarded-For':'203.0.113.1'},'GET',403],
      [{...browser,Forwarded:'for=203.0.113.1'},'GET',403],
      [{Origin:'http://other.localhost'},'OPTIONS',405],
      [browser,'DELETE',405],
    ]) {
      const blocked=await get(port,route,headers,method)
      assert.equal(blocked.status,error)
      assert(!('access-control-allow-origin' in blocked.headers))
      assert(!JSON.stringify(blocked.body).includes('LOCAL_ARCHIVE_ONLY'))
    }
    const id = first.body.entries[1].id
    const mutate = new DatabaseSync(dbPath)
    try {
      assert.equal(manageLocalMemoryEntry(mutate, id, { action:'archive', expectedRevision:0 }).status,'updated')
      const archiveResponse = await get(port,route,browser)
      assert.equal(archiveResponse.body.entries.find(x=>x.id===id)?.status,'archived')
      assert.equal(archiveResponse.body.entries.find(x=>x.id===id)?.text, first.body.entries[1].text)
      const blocked = await get(port,route)
      assert.equal(blocked.status,403)
      assert(!JSON.stringify(blocked.body).includes(first.body.entries[1].text))
      assert.equal(manageLocalMemoryEntry(mutate, id, { action:'restore', expectedRevision:1 }).status,'updated')
      const refreshed = await get(port,route,browser)
      assert.deepEqual(refreshed.body.entries,[first.body.entries[0],{...first.body.entries[1],revision:2},...first.body.entries.slice(2)])
    } finally { mutate.close() }
    const state=await get(port,'/api/state')
    assert.deepEqual(state.body.memories.map(x=>x.text),['Regular active memory'])
    assert(!JSON.stringify(state.body).includes('LOCAL_ARCHIVE_ONLY'))
    assert.equal(calls.length,modelCallsBefore)
    await runtime.runtimeDb.embeddingsSearch({chatText:'LOCAL_ARCHIVE_ONLY'})
    assert.equal(runtime.runtimeDb.listState().memories.length,1)
    const db=new DatabaseSync(dbPath,{readOnly:true})
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM memory_imports').get().count,1)
      assert.equal(sha(db.prepare('SELECT payload FROM memory_imports').get().payload),sha(payload))
    } finally {db.close()}
  } finally {
    await new Promise(resolve=>runtime.server.close(resolve))
    runtime.runtimeDb.close()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('socket from a non-local peer is blocked before opening any database', () => {
  let status
  const response={writeHead(code,responseHeaders){status=code;assert(!('access-control-allow-origin' in responseHeaders));return this},end(){}}
  const request={method:'GET',socket:{remoteAddress:'203.0.113.1'},headers:{host:'psikchat.localhost','sec-fetch-site':'same-origin','x-psykchat-surface':'memory-settings'}}
  handleLocalMemoryEntries('db-must-not-be-opened',request,response,new URL('http://psikchat.localhost'+route))
  assert.equal(status,403)
})

test('protected imported HTTP mutations edit, archive, restore and delete an exact entry', async () => {
  const dir=mkdtempSync(path.join(os.tmpdir(),'psikchat-import-mutation-http-'))
  const dbPath=path.join(dir,'fixture.sqlite'), sourcePath=path.join(dir,'fixture.txt')
  const runtime=await createPsykChatRuntime({dbPath,llmClient:{
    embed:async()=>{throw Error('unexpected model call')},
    generateText:async()=>{throw Error('unexpected model call')},
  }})
  try {
    writeFileSync(sourcePath,payload)
    const digest=sha(payload)
    importLocalMemoryPackage({dbPath,sourcePath,expectedDigest:digest,version:'Fixture',title:'Protected test'})
    await new Promise(resolve=>runtime.server.listen(0,'127.0.0.1',resolve))
    const origin='http://127.0.0.1:'+runtime.server.address().port
    const id='archive:'+digest+':3'
    const patch=async (data,headers=browser) => {
      const res=await fetch(origin+route+'/'+encodeURIComponent(id),{
        method:'PATCH',headers:{'content-type':'application/json',...headers},body:JSON.stringify(data),
      })
      assert.equal(res.headers.get('access-control-allow-origin'),null)
      return {code:res.status,data:await res.json()}
    }
    const listed=async()=> (await get(runtime.server.address().port,route,browser)).body.entries
    assert.equal((await patch({action:'archive',expectedRevision:0},{})).code,403)
    assert.equal((await patch({action:'archive',expectedRevision:0},{...browser,origin:'http://other.localhost'})).code,403)
    assert.equal((await patch({action:'archive'})).code,400)
    const text='Revisao \u4e2d \u00e7'
    assert.equal((await patch({action:'edit',text,expectedRevision:0})).code,200)
    assert.equal((await patch({action:'archive',expectedRevision:0})).code,409)
    assert.equal((await patch({action:'archive',expectedRevision:1})).code,200)
    assert.deepEqual((await listed()).filter(x=>x.id===id).map(x=>[x.text,x.status,x.revision]),[[text,'archived',2]])
    assert.equal((await patch({action:'restore',expectedRevision:2})).code,200)
    assert.equal((await listed()).find(x=>x.id===id)?.status,'local_archive')
    const deleted=await patch({action:'delete',expectedRevision:3})
    assert.equal(deleted.code,200)
    assert.equal(deleted.data.status,'updated')
    assert(!JSON.stringify(deleted.data).includes(text))
    assert.equal((await patch({action:'restore',expectedRevision:4})).code,404)
    assert.deepEqual((await listed()).map(x=>x.id),[1,4,5].map(n=>'archive:'+digest+':'+n))
  } finally {
    await new Promise(resolve=>runtime.server.close(resolve))
    runtime.runtimeDb.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
