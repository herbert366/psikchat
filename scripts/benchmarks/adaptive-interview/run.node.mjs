import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cli, generate, report, score, rotateGold, validateInput } from './run.mjs';

const load = name => JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url)));
const input=load('input');
const gold=load('oracle');
const result=cli();
test('same synthetic workload and per-case budgets across all three arms, with separate source groups',()=>{
  assert.deepEqual(Object.keys(result.byGroup),['text-notebook','voice-journal']);
  assert.deepEqual(Object.values(result.arms).map(x=>x.n),[8,8,8]);
  assert.deepEqual(Object.values(result.byGroup).map(group=>Object.values(group).map(x=>x.n)),[[4,4,4],[4,4,4]]);
  assert.equal(result.arms.A.coverage.num,0);
  assert.equal(result.arms.B.coverage.num,2);
  assert.equal(result.arms.C.coverage.num,6);
  assert.deepEqual(Object.values(result.arms).map(x=>x.actionUtility.num),[2,4,8]);
  assert.deepEqual(Object.values(result.arms).map(x=>x.score.num),[8,8,8]);
  assert.equal(result.arms.C.questions.blocked,0);
});
test('questions improve informative coverage, rather than reward abstention or repeat known facts',()=>{
  assert.equal(result.arms.C.score.rate,1);
  assert.deepEqual(result.arms.C.questions.perCase,{num:6,den:8,rate:0.75});
  assert.equal(result.arms.C.questions.answered,4);
  assert.equal(result.arms.C.questions.refused,1);
  assert.equal(result.arms.C.abstention.num,2);
  assert.equal(result.controls['always-abstain'].missedKnowable,6);
  assert.equal(result.controls['always-answer'].supportedAnswers.num,0);
  assert.equal(result.controls['ask-everything'].questions.blocked,16);
  assert.equal(result.gate,true);
});
test('correction supersedes old records, never consulting third-party or blocked evidence',()=>{
  const {arms}=generate(input);
  assert.equal(result.arms.B.corrections.num,1);
  assert.equal(result.arms.C.corrections.num,1);
  assert.equal(arms.C[0].d.value,'evening');
  assert.deepEqual(arms.C[0].d.evidenceIds,['N1-b']);
  assert.equal(arms.C.find(p=>p.id==='N2').evidence.some(r=>r.id==='N2-a'),false);
  assert.equal(arms.C.find(p=>p.id==='V2').evidence.some(r=>r.id==='V2-a'),false);
});
test('gold is scored after prediction; wrong mapping and unavailable citations cannot pass',()=>{
  const {arms}=generate(input);
  assert.ok(score(arms.C,rotateGold(gold)).score.rate<1);
  const spoof=structuredClone(arms.C);
  spoof[0].d.evidenceIds=['V1-a'];
  assert.equal(score(spoof,gold).score.num,7);
  assert.equal(score(spoof,gold).corrections.num,0);
  const wrong=structuredClone(gold);
  delete wrong.N1;
  assert.throws(()=>report(input,wrong),/oracle coverage/);
  assert.throws(()=>validateInput({...input,oracle:gold}),/schema: input envelope/);
});
test('leak probes reject future records and train/test source clones; tight budgets fail closed',()=>{
  assert.deepEqual(result.leaks,{futureRejected:true,mirrorRejected:true});
  const tight=structuredClone(input);
  tight.settings.contextBytes=5;
  assert.throws(()=>generate(tight),/budget: context bytes/);
  const origin=structuredClone(input);
  origin.cases[0].records[0].source='recordings';
  assert.throws(()=>generate(origin),/leak: record belongs to another source group/);
});
