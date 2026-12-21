import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {readPersonalProfile,readWeeklyMentorPreferences,updatePersonalProfile} from '../server/personalProfile.mjs'
import {offerWeeklyMentorPreference,answerWeeklyMentorPreference} from '../server/weeklyMentorInterview.mjs'

const makeDB=t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'psyk-interview-profile-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const dbPath=path.join(dir,'fixture.sqlite')
  new DatabaseSync(dbPath).close()
  return dbPath
}
const context=(fields={})=>({intent:'choose_weekly_action',turnId:'turn-1',materialRevision:'action:1',
  changesNextStep:true,usefulWithoutAnswer:'none',eligibleActions:['define_done','protect_or_reschedule'],...fields})
const profile=dbPath=>readPersonalProfile({dbPath,historyAxis:'decision'})
const axis=dbPath=>profile(dbPath).axes.find(a=>a.id==='decision')
const getOffer=(dbPath,c,deferred)=>offerWeeklyMentorPreference({dbPath,context:c,deferred}).offer
const reply=(dbPath,c,offer,action,choice,extra={})=>answerWeeklyMentorPreference({
  dbPath,context:c,activeOffer:offer,answer:{offerId:offer?.id,action,...(choice===undefined?{}:{choice})},...extra,
})
const tablePresent=dbPath=>{
  const db=new DatabaseSync(dbPath,{readOnly:true})
  try {return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='personal_profile_revisions'").get()}
  finally {db.close()}
}

test('fresh preference absence is normal; an ordinary week, safe fallback or incomplete pair never asks',t=>{
  const dbPath=makeDB(t)
  for(const c of [undefined,context({intent:'review_my_week'}),context({changesNextStep:false}),
    context({eligibleActions:['define_done']}),context({eligibleActions:['define_done','define_done']}),
    context({usefulWithoutAnswer:'direct'}),context({turnId:'not/safe'})]) {
    assert.deepEqual(offerWeeklyMentorPreference({dbPath,context:c}),{decision:'no_question',offer:null})
  }
  assert.deepEqual(offerWeeklyMentorPreference({dbPath,context:context({usefulWithoutAnswer:'conditional'})}),
    {decision:'conditional',offer:null})
  const out=getOffer(dbPath,context())
  assert.equal(out.expectedRevision,0)
  assert.equal(out.canSkip,true)
  assert.deepEqual(out.options.map(x=>x.value),['define_done','protect_or_reschedule'])
  assert.equal(tablePresent(dbPath),false)
  // Missing data and a broken storage layer are not interchangeable.
  assert.deepEqual(offerWeeklyMentorPreference({dbPath:dbPath+'.missing',context:context()}),
    {decision:'no_question',offer:null,reason:'profile_unavailable'})
})

test('two contrary turns apply a scoped preference then explicit correction while preserving entire broader axis',t=>{
  const dbPath=makeDB(t)
  const wide='Descrição ampla — revisão\u0301'
  updatePersonalProfile({dbPath,input:{axis:'decision',action:'declare',expectedRevision:0,
    text:wide,rating:6,evidence:['LOCAL_SOURCE_ONLY']}})
  const first=context()
  const firstOffer=getOffer(dbPath,first)
  assert.equal(firstOffer.expectedRevision,1)
  assert(!JSON.stringify(firstOffer).includes(wide))
  assert(!JSON.stringify(firstOffer).includes('LOCAL_SOURCE_ONLY'))
  const denied=reply(dbPath,first,firstOffer,'choose_for_today','define_done')
  assert.equal(denied.status,'invalid_answer')
  assert.equal(axis(dbPath).revision,1)
  assert.deepEqual(reply(dbPath,first,firstOffer,'remember','define_done'),
    {status:'saved',profileChanged:true,revision:2,choice:'define_done'})
  assert.equal(getOffer(dbPath,context({turnId:'turn-2'})),null)
  const correction=context({intent:'revise_weekly_action',turnId:'turn-2'})
  const secondOffer=getOffer(dbPath,correction)
  assert.equal(secondOffer.expectedRevision,2)
  assert.deepEqual(reply(dbPath,correction,firstOffer,'remember','protect_or_reschedule'),
    {status:'stale_offer',profileChanged:false})
  const unchanged=reply(dbPath,correction,secondOffer,'remember','define_done')
  assert.equal(unchanged.status,'unchanged')
  assert.equal(axis(dbPath).revision,2)
  assert.deepEqual(reply(dbPath,correction,secondOffer,'remember','protect_or_reschedule'),
    {status:'saved',profileChanged:true,revision:3,choice:'protect_or_reschedule'})
  const after=axis(dbPath)
  assert.deepEqual([after.text,after.textSource,after.rating,after.evidence,after.weeklyTaskActionSource],
    [wide,'declared',6,['LOCAL_SOURCE_ONLY'],'corrected'])
  assert.equal(readWeeklyMentorPreferences({dbPath})[0].value,'protect_or_reschedule')
  assert.equal(reply(dbPath,correction,secondOffer,'remember','define_done').status,'stale_offer')
  assert.deepEqual(profile(dbPath).history.map(r=>r.weeklyTaskAction),['protect_or_reschedule','define_done',null])
})

test('skip survives revisits with the same material marker; a different relevant version may ask',t=>{
  const dbPath=makeDB(t)
  const first=context(), offer=getOffer(dbPath,first)
  const skipped=reply(dbPath,first,offer,'skip')
  assert.equal(skipped.status,'skipped')
  assert.equal(skipped.profileChanged,false)
  assert.equal(tablePresent(dbPath),false)
  assert.deepEqual(readWeeklyMentorPreferences({dbPath}),[])
  // This is a turn-history serialization fixture, not a second DB.
  const deferred=JSON.parse(JSON.stringify([skipped.deferred]))
  const revisit=context({turnId:'turn-2'})
  assert.deepEqual(offerWeeklyMentorPreference({dbPath,context:revisit,deferred}),{decision:'skipped',offer:null})
  assert.equal(reply(dbPath,first,offer,'remember','define_done',{deferred}).status,'stale_offer')
  assert.equal(getOffer(dbPath,context({materialRevision:'action:2'}),deferred).canSkip,true)
  assert.equal(tablePresent(dbPath),false)
})

test('stale scope, stale epoch, missing offer, and a competing profile edit write nothing',t=>{
  const dbPath=makeDB(t)
  const c=context(), offer=getOffer(dbPath,c)
  assert.equal(reply(dbPath,context({turnId:'wrong-turn'}),offer,'remember','define_done').status,'stale_offer')
  assert.equal(reply(dbPath,context({materialRevision:'action:2'}),offer,'remember','define_done').status,'stale_offer')
  assert.equal(reply(dbPath,c,null,'remember','define_done').status,'invalid_answer')
  assert.equal(reply(dbPath,c,offer,'skip','define_done').status,'invalid_answer')
  assert.equal(tablePresent(dbPath),false)
  updatePersonalProfile({dbPath,input:{axis:'decision',expectedRevision:0,action:'declare',text:'Editada'} })
  assert.equal(reply(dbPath,c,offer,'remember','define_done').status,'stale_offer')
  assert.deepEqual(readWeeklyMentorPreferences({dbPath}),[])
  assert.equal(axis(dbPath).revision,1)
})
