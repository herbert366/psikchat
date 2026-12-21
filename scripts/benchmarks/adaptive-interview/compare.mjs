import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { generate, negativeLeakControls, rotateGold, score } from './run.mjs';

const caps=[0,1,3];
const read=name=>JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url),'utf8'));
function projectGold(gold, cap) {
  return Object.fromEntries(Object.entries(gold).map(([id,g])=>{
    const min=g.minQuestions ?? (g.knowable.includes('B')?0:1);
    return [id,{...g,knowable:g.knowable.filter(arm=>arm!=='C'||cap>=min)}];
  }));
}
function curve(input, loadGold, options){
  const updates=caps.map(cap=>({cap,result:generate({...input,settings:{...input.settings,questionCap:cap}},options)}));
  const gold=loadGold(); // Only after all predictions for the three caps are frozen.
  const armsFor=(rows,g)=>(Object.fromEntries(Object.entries(rows).map(([key,predictions])=>[key,score(predictions,g)])));
  const curves=updates.map(({cap,result})=>{
    const g=projectGold(gold,cap);
    const arms=armsFor(result.arms,g),controls=armsFor(result.controls,g);
    const perBundle=Object.groupBy(result.arms.C,row=>options.bundleByCase?.[row.id]??row.id);
    const completeBundles=Object.entries(perBundle).filter(([,rows])=>
      score(rows,Object.fromEntries(rows.map(row=>[row.id,g[row.id]]))).actionUtility.num===rows.length).length;
    const capped=Object.values(perBundle).every(rows=>rows.flatMap(p=>p.questions).filter(q=>q.delivered).length<=cap);
    const permuted=score(result.arms.C,rotateGold(g));
    return {cap,arms,controls,permuted,completeBundles,bundles:Object.keys(perBundle).length,capped};
  });
  const delta=(a,b)=>({
    actionUtility: b.arms.C.actionUtility.rate-a.arms.C.actionUtility.rate,
    abstained: b.arms.C.abstention.den-a.arms.C.abstention.den,
    correctAbstentions:b.arms.C.abstention.num-a.arms.C.abstention.num,
    questionsDelivered:b.arms.C.questions.delivered-a.arms.C.questions.delivered,
    completeBundles:b.completeBundles-a.completeBundles
  });
  const [zero,one,three]=curves;
  return {curves,deltas:{zeroToOne:delta(zero,one),oneToThree:delta(one,three)},
    leaks:negativeLeakControls(input,options)};
}
export function compare(){
  const frozenInput=read('input');
  const {input,bundleByCase}=read('bundles-input');
  const frozen=curve(frozenInput,()=>read('oracle'),{});
  const bundles=curve(input,()=>read('bundles-oracle'),{bundleByCase});
  return {syntheticOnly:true,frozen,bundles};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  console.log(JSON.stringify(compare(),null,2));
}
