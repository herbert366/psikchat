import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  PERSONAL_PROFILE_AXES, readPersonalProfile, readMentorProfileSignals,
  recordHypothesis, updatePersonalProfile,
} from '../server/personalProfile.mjs'
import { createPersonalProfileHttp } from '../server/personalProfileHttp.mjs'

const time = '2026-12-20T17:43:00.000Z'
const now = () => new Date(time)
const sample = '  Café 漢字 e\u0301 🦊 “sim” \\ \nLinha seguinte  '
function setup(t) {
  const tmp=mkdtempSync(path.join(tmpdir(),'psyk-profile-'))
  t.after(() => rmSync(tmp,{recursive:true,force:true}))
  const dbPath=path.join(tmp,'psykchat.sqlite')
  const db=new DatabaseSync(dbPath)
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE memories(id INTEGER PRIMARY KEY, text TEXT);
    INSERT INTO memories VALUES (12,'PRIVATE_ACTIVE_MEMORY');
    CREATE TABLE local_memory_entries(id INTEGER PRIMARY KEY, text TEXT);
    INSERT INTO local_memory_entries VALUES (1,'PRIVATE_ARCHIVE_V49');
  `)
  db.close()
  return dbPath
}

function audit(dbPath) {
  const db = new DatabaseSync(dbPath,{readOnly:true})
  try {
    return {
      tables: db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r=>r.name),
      memory: db.prepare('SELECT text FROM memories').get().text,
      archive: db.prepare('SELECT text FROM local_memory_entries').get().text,
    }
  } finally { db.close() }
}

const declare=(dbPath,input)=>updatePersonalProfile({dbPath, now, input:{action:'declare',...input}}).axis
const correct=(dbPath,input)=>updatePersonalProfile({dbPath, now, input:{action:'correct',...input}}).axis
const hypothesis=(dbPath,input)=>recordHypothesis({dbPath, now, input})
const get=(dbPath,id)=>readPersonalProfile({dbPath}).axes.find(x=>x.id===id)

test('a read of the existing SQLite is nonmutating; no axis has a manufactured rating', t=>{
  const dbPath=setup(t), before=audit(dbPath)
  const view=readPersonalProfile({dbPath,historyAxis:'work_style'})
  assert.equal(view.version,1)
  assert.deepEqual(view.axes.map(a=>a.id), PERSONAL_PROFILE_AXES.map(a=>a.id))
  for (const a of view.axes) {
    assert.equal(a.source,'no_data')
    assert.equal(a.text,null)
    assert.equal(a.rating,null)
    assert.equal(a.ratingSource,null)
    assert.equal(a.revision,0)
    assert.equal(a.updatedAt,null)
    assert.deepEqual(a.coverage,{evidenceCount:0,hasEvidence:false})
  }
  assert.deepEqual(view.history,[])
  assert.deepEqual(readMentorProfileSignals({dbPath,axes:['work_style','routine']}),[])
  assert.deepEqual(audit(dbPath),before)
  const missing=path.join(path.dirname(dbPath),'typo.sqlite')
  assert.throws(()=>readPersonalProfile({dbPath:missing}))
  assert.equal(existsSync(missing),false)
})

test('typed, independently sourced fields persist exactly across reopened handles and stale writes are refused', t=>{
  const dbPath=setup(t), before=audit(dbPath)
  const x=declare(dbPath,{axis:'work_style',expectedRevision:0,text:sample,rating:0,evidence:['Fato local A','Evidência local B']})
  assert.equal(x.revision,1)
  assert.equal(x.updatedAt,time)
  assert.equal(x.text,sample)
  assert.equal(x.rating,0) // explicit zero is not unknown
  assert.equal(x.textSource,'declared')
  const y=correct(dbPath,{axis:'work_style',expectedRevision:1,text:'O texto final'})
  assert.equal(y.revision,2)
  assert.equal(y.textSource,'corrected')
  assert.equal(y.ratingSource,'declared')
  assert.equal(y.evidenceSource,'declared')
  assert.deepEqual(get(dbPath,'work_style'),y)
  assert.throws(()=>correct(dbPath,{axis:'work_style',expectedRevision:1,text:'OUTDATED'}),
    {code:'revision_conflict',status:409,current:y})
  const result=readPersonalProfile({dbPath,historyAxis:'work_style'})
  assert.deepEqual(result.history.map(a=>[a.revision,a.action]),[[2,'correct'],[1,'declare']])
  assert.equal(result.history[1].text,sample)
  assert.deepEqual(audit(dbPath),{...before,tables:[...before.tables,'personal_profile_revisions'].sort()})
})

test('correction or refutation defeats even a fresh future hypothesis; no duplicate revisions', t=>{
  const dbPath=setup(t)
  const x=hypothesis(dbPath,{axis:'decision',expectedRevision:0,text:'Hypothesis merely',evidence:['local observation']})
  assert.equal(x.applied,true)
  assert.equal(x.axis.source,'inferred')
  assert.equal(x.axis.rating,null)
  assert.deepEqual(readMentorProfileSignals({dbPath,axes:['decision']}),[])
  const y=correct(dbPath,{axis:'decision',expectedRevision:1,text:'Correção explícita'})
  assert.equal(y.revision,2)
  const blocked=hypothesis(dbPath,{axis:'decision',expectedRevision:2,text:'Must not overwrite'})
  assert.deepEqual(blocked,{applied:false,axis:y,reason:'human_value_preserved'})
  const refuted=updatePersonalProfile({dbPath,now,input:{axis:'decision',action:'refute',expectedRevision:2}}).axis
  assert.equal(refuted.source,'corrected')
  assert.equal(refuted.text,null)
  assert.equal(refuted.rating,null)
  assert.deepEqual(refuted.evidence,[])
  const later=hypothesis(dbPath,{axis:'decision',expectedRevision:3,text:'Must not resurrect'})
  assert.equal(later.applied,false)
  assert.deepEqual(readMentorProfileSignals({dbPath,axes:['decision']}),[])
  assert.deepEqual(readPersonalProfile({dbPath,historyAxis:'decision'}).history.map(a=>a.action),['refute','correct','hypothesize'])
})

test('Mentor projection reads only requested human-grounded signal metadata, not profile payload, V49 or memory', t=>{
  const dbPath=setup(t)
  hypothesis(dbPath,{axis:'routine',expectedRevision:0,text:'PRIVATE_INFERRED',evidence:['PRIVATE_INFERRED_EVIDENCE']})
  correct(dbPath,{axis:'routine',expectedRevision:1,rating:9})
  declare(dbPath,{axis:'communication',expectedRevision:0,text:sample,evidence:['PRIVATE_USER_EVIDENCE'],rating:2})
  declare(dbPath,{axis:'learning',expectedRevision:0,text:'PRIVATE_UNREQUESTED'})
  const rows=readMentorProfileSignals({dbPath,axes:['routine','communication','goals']})
  assert.deepEqual(rows,[
    {axis:'routine',source:'corrected',explicitRatingPresent:true,coverage:{evidenceCount:0,hasEvidence:false}},
    {axis:'communication',source:'declared',explicitRatingPresent:true,coverage:{evidenceCount:1,hasEvidence:true}},
  ])
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE|Café|rating":|updatedAt|revision|history/)
  for (const axes of [[], ['bogus'], ['goals','goals'], ['goals','learning','decision','routine']]) {
    assert.throws(()=>readMentorProfileSignals({dbPath,axes}),{code:'invalid_mentor_axes'})
  }
})

test('additive and atomic validation rejects malformed values without creating a partial history', t=>{
  const dbPath=setup(t), before=audit(dbPath)
  const defaults={axis:'goals',expectedRevision:0,text:'one explicit statement'}
  for (const fields of [{axis:'diagnosis'}, {source:'corrected'}, {rating:Infinity}, {rating:11},
    {evidence:['exact','exact']}, {text:'\ud800'}, {text:'a\0b'}, {expectedRevision:-1}]) {
    assert.throws(()=>declare(dbPath,{...defaults,...fields}),{status:400})
  }
  assert.equal(get(dbPath,'goals').revision,0)
  assert.throws(()=>declare(dbPath,{axis:'goals',expectedRevision:1,text:'Stale from cold store'}),{status:409})
  assert.deepEqual(audit(dbPath),before)
})

async function bind(t, dbPath) {
  const server=http.createServer(createPersonalProfileHttp({dbPath,now}))
  t.after(() => { server.closeAllConnections(); server.close() })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const api=origin+'/api/personal-profile'
  const patch=(body,options={})=>fetch(api,{method:'PATCH',
    headers:{origin,'content-type':'application/json',...options.headers},
    body:options.raw??JSON.stringify(body),
  })
  return {origin,api,patch}
}

test('real loopback HTTP persists after refresh, rejects stale competing writes and retains local history', async t=>{
  const dbPath=setup(t)
  const {api,patch}=await bind(t,dbPath)
  const before=await fetch(api)
  assert.equal(before.status,200)
  assert.equal(before.headers.get('cache-control'),'no-store')
  assert.equal(before.headers.get('access-control-allow-origin'),null)
  assert.equal((await before.json()).axes[0].revision,0)
  const initial={axis:'work_style',action:'declare',text:sample,rating:5,expectedRevision:0}
  const both=await Promise.all([patch(initial),patch(initial)])
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409])
  const win=(await both.find(r=>r.ok).json()).axis
  const conflict=await both.find(r=>r.status===409).json()
  assert.deepEqual(conflict,{code:'revision_conflict',current:win})
  assert.equal(win.text,sample)
  const correction=await patch({axis:'work_style',action:'correct',text:'Não use o texto antigo.',expectedRevision:1})
  assert.equal(correction.status,200)
  const history=await (await fetch(api+'?history=work_style',{cache:'reload'})).json()
  assert.equal(history.axes[0].text,'Não use o texto antigo.')
  assert.equal(history.axes[0].source,'corrected')
  assert.equal(history.history[1].text,sample)
  assert.equal(get(dbPath,'work_style').revision,2)
})

test('the private route does not accept foreign peers/hosts, cross-origin, raw HTML mode, large or malformed JSON', async t=>{
  const dbPath=setup(t)
  const {api,patch,origin}=await bind(t,dbPath)
  const initial={axis:'work_style',action:'declare',text:sample,expectedRevision:0}
  const foreign=await patch(initial,{headers:{origin:'http://other.localhost'}})
  assert.equal(foreign.status,403)
  assert.equal(foreign.headers.get('access-control-allow-origin'),null)
  // Fetch owns some browser transport headers. Exercise exact headers at the
  // local server boundary using a plain Node HTTP request instead.
  const direct=async headers => {
    const response=await new Promise((resolve,reject)=>{
      http.get(api,{headers},resolve).on('error',reject)
    })
    response.resume()
    return response.statusCode
  }
  assert.equal(await direct({Host:'not-psykchat.localhost'}),403)
  assert.equal(await direct({'sec-fetch-site':'same-site'}),403)
  assert.equal((await fetch(api,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(initial)})).status,403)
  assert.equal((await patch(initial,{headers:{'content-type':'text/html'}})).status,415)
  assert.equal((await patch(initial,{raw:Buffer.from([0xff,0x80])})).status,400)
  const oversized=await patch(initial,{raw:' '.repeat(60*1024)})
  assert.equal(oversized.status,413)
  assert.equal((await patch({...initial,action:'hypothesize'})).status,400)
  assert.equal((await fetch(api+'?history=goals&history=routine')).status,400)
  assert.equal((await fetch(api+'?dbPath=private')).status,400)
  assert.equal((await fetch(api,{method:'OPTIONS',headers:{origin}})).status,405)
  assert.equal(get(dbPath,'work_style').revision,0)
})

test('a busy SQLite is bounded and does not silently retry a second write', async t=>{
  const dbPath=setup(t)
  const {patch}=await bind(t,dbPath)
  const locker=new DatabaseSync(dbPath)
  locker.exec('BEGIN IMMEDIATE')
  try {
    const response=await patch({axis:'work_style',action:'declare',text:'Temporary wait',expectedRevision:0})
    assert.equal(response.status,503)
    assert.deepEqual(await response.json(),{code:'profile_temporarily_busy'})
  } finally { locker.exec('ROLLBACK'); locker.close() }
  assert.equal(get(dbPath,'work_style').revision,0)
})

test('two separately created handlers after simulated restart share the same canonical SQLite', async t=>{
  const dbPath=setup(t)
  const first=await bind(t,dbPath)
  const saved=await first.patch({axis:'learning',action:'declare',expectedRevision:0,text:sample})
  assert.equal(saved.status,200)
  const second=await bind(t,dbPath)
  const state=await (await fetch(second.api)).json()
  assert.equal(state.axes.find(axis=>axis.id==='learning').text,sample)
  const histories=await (await fetch(second.api+'?history=learning')).json()
  assert.equal(histories.history[0].action,'declare')
})
