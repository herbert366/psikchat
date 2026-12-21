import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {deferMentorQuestion, planExplicitMentorCorrection, selectMentorQuestion, summarizeMentorEvidence}
  from '../server/mentorQuestionTriage.mjs'
const fixtures = JSON.parse(readFileSync(new URL('./mentor-question-triage.fixtures.json', import.meta.url)))
const cases = Object.fromEntries(fixtures.cases.map(c => [c.id,c]))
const options = (scope, extra={}) => ({scope,field:'horario',materialRevision:'change:1',
  priority:1,usefulWithoutAnswer:'none',changesNextStep:true,...extra})
const toEvidence = c => c.evidence.map(e => ({field:'horario',revision:1,...e}))
const advice = (candidate, evidence=[], deferred=[]) =>
  selectMentorQuestion({purpose:'advice',candidates:[candidate],evidence,deferred})

test('scoped correction supersedes exactly the previous claim with explicit provenance', () => {
  const c=cases['correcao-escopada']
  const evidence=toEvidence(c)
  evidence.push({id:'same-axis-other-field',scope:'treino',field:'duracao',claim:'20 minutos',kind:'declared',revision:1})
  const correction={kind:'corrected',id:'c',sourceKey:'user:explicit:1',scope:'treino',field:'horario',
    claim:c.input,targetId:'a',expectedRevision:1}
  const out=planExplicitMentorCorrection({evidence,correction})
  assert.equal(out.decision,c.expected.decision)
  assert.deepEqual(out.entry.supersedes,c.expected.supersedes)
  assert.equal(out.entry.claim,c.input)
  assert.equal(out.entry.sourceKey,correction.sourceKey)
  assert.equal(out.writesFact,c.expected.writesFact)
  assert.equal(out.asks,c.expected.asks)
  const snapshot=[...evidence,out.entry]
  assert.deepEqual(summarizeMentorEvidence(snapshot,{scope:'treino',field:'horario'}),
    {status:'confirmed',originCount:1,observedIds:[]})
  for (const field of [{scope:'estudo',field:'horario'},{scope:'treino',field:'duracao'}]) {
    assert.equal(summarizeMentorEvidence(snapshot,field).status,'confirmed')
  }
  for (const bad of [{scope:'estudo'},{field:'duracao'},{expectedRevision:0},{kind:'inferred'},{expectedRevision:2}]) {
    assert.equal(planExplicitMentorCorrection({evidence,correction:{...correction,...bad}}).writesFact,false)
  }
  assert.equal(planExplicitMentorCorrection({evidence:snapshot,correction:{...correction,id:'new'}}).writesFact,false)
})

test('duplicated sources count once and observations never confirm a preference', () => {
  const c=cases['fonte-duplicada'], evidence=toEvidence(c)
  const field=options('treino')
  const summary=summarizeMentorEvidence(evidence,field)
  assert.equal(summary.originCount,c.expected.uniqueEvidence)
  assert.equal(summary.status,'unconfirmed')
  assert.equal(advice(field,evidence).decision,c.expected.decision)
  assert.equal(advice(field,evidence).writesFact,c.expected.writesFact)
  const observed=cases['comportamento-sem-preferencia']
  const observations=toEvidence(observed)
  const out=selectMentorQuestion({purpose:'observation',evidence:observations,candidates:[field]})
  assert.equal(out.asks,observed.expected.asks)
  assert.equal(out.writesFact,observed.expected.writesFact)
  assert.deepEqual(summarizeMentorEvidence(observations,field).observedIds,['a'])
  assert.equal(summarizeMentorEvidence(observations,field).status,'unconfirmed')
  assert.equal(planExplicitMentorCorrection({evidence:observations,correction:{
    id:'d',targetId:'a',kind:'corrected',scope:'treino',field:'horario',
    claim:'Outro horario',sourceKey:'explicit:1',expectedRevision:1,
  }}).writesFact,false)
})

test('irrelevant gaps and factual abstentions do not ask, and conditional is useful', () => {
  const irrelevant=cases['lacuna-irrelevante']
  assert.equal(advice(options('treino',{changesNextStep:false}),toEvidence(irrelevant)).asks,irrelevant.expected.asks)
  const absent=cases['abstencao']
  const candidate=options('sono')
  assert.equal(summarizeMentorEvidence(toEvidence(absent),candidate).status,'unconfirmed')
  assert.deepEqual(selectMentorQuestion({purpose:'recall',candidates:[candidate],evidence:toEvidence(absent)}),
    {decision:'no_question',asks:absent.expected.asks,question:null,writesFact:absent.expected.writesFact})
  const useful=cases['condicional-util']
  assert.deepEqual(advice(options('estudo',{usefulWithoutAnswer:'conditional'}),toEvidence(useful)),
    {decision:'conditional',asks:useful.expected.asks,question:null,writesFact:useful.expected.writesFact})
  assert.equal(advice(options('estudo',{usefulWithoutAnswer:'direct'})).decision,'no_question')
})

test('skip neither guesses nor reasks; a material change can reopen once', () => {
  const c=cases['pular'], evidence=toEvidence(c)
  const candidate=options('agenda')
  const out=advice(candidate,evidence)
  assert.equal(out.asks,c.expected.asks)
  assert.equal(out.question.reason,'conflict')
  assert.equal(out.question.canSkip,c.expected.canSkip)
  const deferred=deferMentorQuestion(out.question)
  const skipped=advice(candidate,[...evidence,...evidence],[deferred])
  assert.equal(skipped.decision,'skipped')
  assert.equal(skipped.asks,c.expected.onSkip.asks)
  assert.equal(skipped.writesFact,c.expected.onSkip.writesFact)
  assert.equal(skipped.question,null)
  assert.equal(advice({...candidate,materialRevision:'change:2'},evidence,[deferred]).asks,1)
})

test('at most one question, stable selection; confirmed or conditional cases never nudge', () => {
  const a=options('treino'), b=options('agenda',{priority:2}), c=options('estudo')
  const forward=selectMentorQuestion({purpose:'advice',candidates:[a,b,c]})
  const inverted=selectMentorQuestion({purpose:'advice',candidates:[c,b,a]})
  assert.deepEqual(forward,inverted)
  assert.equal(forward.asks,1)
  assert.equal(forward.question.scope,'agenda')
  assert.equal(advice(b,[{id:'x',scope:'agenda',field:'horario',kind:'declared',claim:'segunda'}]).asks,0)
  assert.equal(selectMentorQuestion({purpose:'advice',candidates:[a,{...b,usefulWithoutAnswer:'conditional'}]}).asks,0)
  // A caller cannot cause an implicit question by omitting the materiality flag.
  assert.throws(()=>advice({...b,changesNextStep:undefined}),{message:'invalid_mentor_question_inputs'})
})
