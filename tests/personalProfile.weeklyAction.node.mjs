import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  readPersonalProfile, recordHypothesis, updatePersonalProfile, readWeeklyMentorPreferences,
} from '../server/personalProfile.mjs'
import { createPersonalProfileHttp } from '../server/personalProfileHttp.mjs'

const stamp = '2026-12-20T17:52:00.000Z'
const now = () => new Date(stamp)
const apiPath = '/api/personal-profile'

function init(t, legacy = false) {
  const folder = mkdtempSync(path.join(tmpdir(), 'psyk-profile-action-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const dbPath = path.join(folder, 'fixture.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    if (legacy) {
      // 9bd84f0 checkout's committed table, before any typed preference exists.
      db.exec(`CREATE TABLE personal_profile_revisions (
        axis TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        source TEXT NOT NULL CHECK (source IN ('declared','inferred','corrected')),
        action TEXT NOT NULL CHECK (action IN ('declare','hypothesize','correct','refute')),
        text TEXT,
        text_source TEXT CHECK (text_source IN ('declared','inferred','corrected')),
        rating REAL CHECK (rating BETWEEN 0 AND 10),
        rating_source TEXT CHECK (rating_source IN ('declared','corrected')),
        evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
        evidence_source TEXT CHECK (evidence_source IN ('declared','inferred','corrected')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(axis, revision)
      ) STRICT`)
      db.prepare(`INSERT INTO personal_profile_revisions VALUES
        ('decision', 1, 'declared', 'declare', 'CONTEUDO LOCAL', 'declared', 6, 'declared',
         '["PROVA LOCAL"]', 'declared', ?)`).run(stamp)
    }
  } finally { db.close() }
  return dbPath
}
function columns(dbPath) {
  const db = new DatabaseSync(dbPath,{readOnly:true})
  try { return db.prepare('PRAGMA table_info(personal_profile_revisions)').all().map(row=>row.name) }
  finally { db.close() }
}
const edit = (dbPath, input) => updatePersonalProfile({ dbPath, now, input: {
  axis: 'decision', action: 'declare', ...input,
} }).axis
const view = dbPath => readPersonalProfile({ dbPath, historyAxis: 'decision' })
const decision = dbPath => view(dbPath).axes.find(axis => axis.id === 'decision')
const prefs = dbPath => readWeeklyMentorPreferences({ dbPath })
const item = (revision, source, value) => [{
  id: 'profile:decision:weekly_task_action:v' + revision, source, kind: 'weekly_task_action', value,
}]

test('a legacy database and an unopened profile expose no typed preference without changing schema', t => {
  const dbPath = init(t,true)
  const before = columns(dbPath)
  assert.ok(!before.includes('weekly_task_action'))
  assert.equal(decision(dbPath).text, 'CONTEUDO LOCAL')
  assert.equal(decision(dbPath).weeklyTaskAction, null)
  assert.equal(decision(dbPath).weeklyTaskActionSource, null)
  assert.equal(view(dbPath).history[0].weeklyTaskAction, null)
  assert.deepEqual(prefs(dbPath), [])
  assert.deepEqual(columns(dbPath), before)
  assert.throws(() => edit(dbPath,{ expectedRevision:0,weeklyTaskAction:'define_done' }), {code:'revision_conflict'})
  assert.deepEqual(columns(dbPath), before, 'stale write must not migrate')
  const migrated = edit(dbPath,{ expectedRevision:1,weeklyTaskAction:'define_done' })
  assert.equal(migrated.weeklyTaskAction, 'define_done')
  assert.equal(migrated.weeklyTaskActionSource, 'declared')
  assert.equal(migrated.text, 'CONTEUDO LOCAL')
  assert.equal(migrated.rating, 6)
  assert.deepEqual(prefs(dbPath), item(2,'declared','define_done'))
  assert.deepEqual(columns(dbPath), [...before,'weekly_task_action','weekly_task_action_source'])
  assert.deepEqual(view(dbPath).history.map(row=>row.weeklyTaskAction),['define_done',null])
  assert.doesNotMatch(JSON.stringify(prefs(dbPath)), /CONTEUDO|PROVA|evidence|rating|text/)
})

test('a correction or refutation cannot be overwritten by a hypothesis and historic choices are not resurrected', t => {
  const dbPath = init(t)
  assert.deepEqual(columns(dbPath), [])
  assert.deepEqual(prefs(dbPath), [])
  assert.deepEqual(columns(dbPath), [])
  edit(dbPath,{expectedRevision:0,weeklyTaskAction:'define_done'})
  const correction=edit(dbPath,{action:'correct',expectedRevision:1,weeklyTaskAction:'protect_or_reschedule'})
  assert.equal(correction.weeklyTaskActionSource,'corrected')
  assert.deepEqual(prefs(dbPath), item(2,'corrected','protect_or_reschedule'))
  const declined=recordHypothesis({dbPath,now,input:{axis:'decision',expectedRevision:2,text:'Synthetic hypothesis'}})
  assert.equal(declined.applied,false)
  assert.deepEqual(declined.axis,correction)
  const cleared=edit(dbPath,{action:'refute',expectedRevision:2})
  assert.equal(cleared.weeklyTaskAction,null)
  assert.equal(cleared.weeklyTaskActionSource,null)
  assert.equal(cleared.source,'corrected')
  assert.deepEqual(prefs(dbPath),[])
  assert.deepEqual(view(dbPath).history.map(x=>x.weeklyTaskAction),[null,'protect_or_reschedule','define_done'])
  assert.equal(recordHypothesis({dbPath,now,input:{axis:'decision',expectedRevision:3,text:'Must not restore anything'}}).applied,false)
  assert.deepEqual(prefs(dbPath),[])
})

test('omission preserves a choice and its source; null clears only the choice', t => {
  const dbPath=init(t)
  edit(dbPath,{expectedRevision:0,text:'Descrição local',weeklyTaskAction:'define_done'})
  const note=edit(dbPath,{action:'correct',expectedRevision:1,text:'Adjusted local text'})
  assert.equal(note.weeklyTaskAction,'define_done')
  assert.equal(note.weeklyTaskActionSource,'declared')
  assert.deepEqual(prefs(dbPath),item(2,'declared','define_done'))
  const clearing=edit(dbPath,{action:'correct',expectedRevision:2,weeklyTaskAction:null})
  assert.equal(clearing.text,'Adjusted local text')
  assert.equal(clearing.weeklyTaskAction,null)
  assert.deepEqual(prefs(dbPath),[])
  assert.ok(view(dbPath).axes.filter(axis=>axis.id!=='decision').every(axis=>!Object.hasOwn(axis,'weeklyTaskAction')))
})

test('nondecision writes, invalid enum and model-authored field are refused before migration', t => {
  const dbPath=init(t)
  assert.throws(()=>edit(dbPath,{axis:'goals',expectedRevision:0,weeklyTaskAction:'define_done'}),{code:'invalid_weekly_task_action'})
  for (const invalid of ['','drop_tables','DEFINE_DONE',true,{},[]]) {
    assert.throws(()=>edit(dbPath,{expectedRevision:0,weeklyTaskAction:invalid}),{code:'invalid_weekly_task_action'})
  }
  assert.throws(()=>recordHypothesis({dbPath,now,input:{axis:'decision',expectedRevision:0,text:'hypothesis',
    weeklyTaskAction:'define_done'}}),{code:'invalid_field'})
  assert.throws(()=>edit(dbPath,{action:'refute',expectedRevision:0,weeklyTaskAction:null}),{code:'invalid_fields_for_action'})
  assert.deepEqual(columns(dbPath),[])
})

test('HTTP CAS between an edit and a refutation commits only one revision and the winner determines projection', async t => {
  const dbPath=init(t,true)
  const server=http.createServer(createPersonalProfileHttp({dbPath,now}))
  t.after(()=>{server.closeAllConnections();server.close()})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const patch=body=>fetch(origin+apiPath,{
    method:'PATCH',headers:{Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({axis:'decision',...body}),
  })
  edit(dbPath,{expectedRevision:1,weeklyTaskAction:'define_done'})
  const inputs = [
    {action:'correct',expectedRevision:2,weeklyTaskAction:'protect_or_reschedule'},
    {action:'refute',expectedRevision:2},
  ]
  const replies=await Promise.all(inputs.map(patch))
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409])
  const winner=replies.findIndex(r=>r.ok)
  const a=(await replies[winner].json()).axis
  assert.equal(a.revision,3)
  const expected=winner===0?'protect_or_reschedule':null
  assert.equal(a.weeklyTaskAction,expected)
  const rejected=await replies[1-winner].json()
  assert.deepEqual(rejected,{code:'revision_conflict',current:a})
  const state=await (await fetch(origin+apiPath+'?history=decision')).json()
  assert.deepEqual(state.history.map(row=>row.revision),[3,2,1])
  assert.equal(state.history[0].weeklyTaskAction,expected)
  assert.deepEqual(prefs(dbPath),expected?item(3,'corrected',expected):[])
})
