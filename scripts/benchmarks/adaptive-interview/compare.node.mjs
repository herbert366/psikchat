import test from 'node:test';
import assert from 'node:assert/strict';
import {cli} from './run.mjs';
import {compare} from './compare.mjs';

const results=compare();
test('original eight-case inputs and benchmark result still reproduce',()=>{
  const {curves,deltas}=results.frozen;
  assert.deepEqual(curves.map(x=>x.arms.C.actionUtility.num),[4,8,8]);
  assert.deepEqual(curves.map(x=>x.arms.C.questions.delivered),[0,6,6]);
  assert.equal(deltas.oneToThree.actionUtility,0);
  assert.equal(deltas.oneToThree.questionsDelivered,0);
  assert.deepEqual(curves[2].arms,cli().arms);
});
test('separate bundles distinguish one question from three on the same data',()=>{
  const {curves,deltas}=results.bundles;
  assert.deepEqual(curves.map(x=>x.arms.C.actionUtility.num),[2,4,7]);
  assert.deepEqual(curves.map(x=>x.completeBundles),[0,0,2]);
  assert.deepEqual(curves.map(x=>x.arms.C.questions.delivered),[0,2,6]);
  assert.equal(deltas.oneToThree.completeBundles,2);
  assert.deepEqual(curves.map(x=>x.arms.C.abstention.den),[6,4,1]);
});
test('all controls evaluated at every cap; no answer credit for indiscriminate questions',()=>{
  for(const dataset of [results.frozen,results.bundles]) {
    assert.deepEqual(dataset.leaks,{futureRejected:true,mirrorRejected:true});
    for(const run of dataset.curves) {
      assert.equal(run.capped,true);
      assert.equal(run.arms.C.questions.blocked,0);
      assert.ok(run.controls['ask-everything'].questions.asked>run.arms.C.questions.asked);
      assert.ok(run.controls['ask-everything'].questions.blocked>0);
      assert.ok(run.controls['ask-everything'].actionUtility.num<=run.arms.C.actionUtility.num);
      assert.equal(run.controls['always-answer'].supportedAnswers.num,0);
      assert.ok(run.controls['always-abstain'].actionUtility.num<=run.arms.C.actionUtility.num);
      assert.ok(run.permuted.actionUtility.num<run.arms.C.actionUtility.num);
    }
  }
});
