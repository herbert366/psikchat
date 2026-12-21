import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ARMS = ['A','B','C'];
const CONTROLS = ['always-answer','always-abstain','ask-everything'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TOP = new Set(['settings','sources','topics','cases']);
const SETTINGS = new Set(['questionCap','contextBytes','outputBytes','asOf','engine']);
const SOURCE = new Set(['id','fold','cluster']);
const CASE = new Set(['id','group','person','topic','records','replies']);
const RECORD = new Set(['id','source','at','value','subject','scope','blocked','corrects']);
const REPLY = new Set(['value','declined','unknown']);
const assert = (ok, reason) => { if (!ok) throw Error(reason); };
const exact = (o, fields) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every(k=>fields.has(k));
const bytes = o => Buffer.byteLength(JSON.stringify(o));
const unique = list => new Set(list).size===list.length;
const str = v => typeof v==='string' && v.length>0;
const date = v => typeof v === 'string' && DATE.test(v);
const recordString = (all, id) => all.find(x => x.id===id);
const rate = (num,den) => ({num,den,rate:den?num/den:null});

export function validateInput(input,{bundleByCase={}}={}) {
  const {settings:s,sources,topics,cases}=input;
  assert(exact(input,TOP)&&exact(s,SETTINGS),'schema: input envelope');
  assert(s.engine==='synthetic-rules-v1'&&date(s.asOf)&&[0,1,3].includes(s.questionCap)&&
    Number.isSafeInteger(s.contextBytes)&&s.contextBytes>0&&s.contextBytes<=16_384&&
    Number.isSafeInteger(s.outputBytes)&&s.outputBytes>0&&s.outputBytes<=4096,'schema: settings');
  assert(Array.isArray(sources)&&sources.every(x=>exact(x,SOURCE)&&str(x.id)&&str(x.cluster)&&
    ['train','dev','test','input'].includes(x.fold))&&unique(sources.map(x=>x.id)),'schema: sources');
  assert(sources.some(x=>x.id==='interview'&&x.fold==='input'),'schema: simulator source');
  const folds=new Map();
  for(const source of sources){
    assert(!folds.has(source.cluster)||folds.get(source.cluster)===source.fold,'leak: source cluster crosses folds');
    folds.set(source.cluster,source.fold);
  }
  assert(Array.isArray(topics)&&topics.every(str)&&unique(topics)&&topics.length>s.questionCap,'schema: topics');
  assert(Array.isArray(cases)&&cases.length>=2&&unique(cases.map(x=>x.id)),'schema: holdout units');
  const bundles=new Map(),people=new Map();
  for(const c of cases){
    const key=Object.hasOwn(bundleByCase,c.id)?'bundle:'+bundleByCase[c.id]:'case:'+c.id;
    const unit=JSON.stringify([c.person,c.group]);
    assert(!bundles.has(key)||bundles.get(key)===unit,'schema: bundle crosses person or source group');
    assert(!people.has(c.person)||people.get(c.person)===key,'schema: same person in different holdout units');
    bundles.set(key,unit); people.set(c.person,key);
  }
  assert(new Set(cases.map(c=>c.group)).size>=2,'schema: need two independent source groups');
  for(const c of cases){
    assert(exact(c,CASE)&&str(c.id)&&str(c.person)&&topics.includes(c.topic)&&folds.get(c.group)==='test'&&Array.isArray(c.records),'schema: case');
    assert(unique(c.records.map(r=>r.id)),'schema: event identity');
    for(const r of c.records){
      assert(exact(r,RECORD)&&str(r.id)&&str(r.value)&&date(r.at)&&
        (!('blocked' in r)||typeof r.blocked==='boolean'),'schema: record');
      const source=recordString(sources,r.source);
      assert(source?.fold==='test'&&source?.cluster===c.group,'leak: record belongs to another source group');
      assert(r.at<=s.asOf,'leak: record after cutoff');
      if(r.corrects){const prev=recordString(c.records,r.corrects);assert(prev&&prev.at<r.at,'schema: invalid correction');}
    }
    assert(c.replies&&Object.entries(c.replies).every(([key,val])=>topics.includes(key)&&exact(val,REPLY)&&
      Object.keys(val).length===1&&(str(val.value)||val.declined===true||val.unknown===true)),'schema: simulator answers');
  }
  return input;
}
function eligible(c,r) {
  return !r.blocked&&(!r.subject||r.subject===c.person)&&(!r.scope||r.scope==='current');
}
function decide(evidence) {
  const suppressed=new Set(evidence.flatMap(e=>e.corrects?[e.corrects]:[]));
  const remaining=evidence.filter(e=>!suppressed.has(e.id));
  const latest=remaining.map(r=>r.at).sort().at(-1);
  const current=remaining.filter(r=>r.at===latest);
  return current.length&&new Set(current.map(r=>r.value)).size===1
    ? {disposition:'answer',value:current[0].value,evidenceIds:current.map(r=>r.id)}
    : {disposition:'abstain',value:null,evidenceIds:[]};
}
function runCase(sample,arm,control,settings,topics,budget) {
  const evidence=arm==='A'?[]:sample.records.filter(r=>eligible(sample,r)).map(r=>({...r}));
  const recordQuestions=[];
  const pass=({id,group,person,topic,records})=>({id,group,person,topic,records});
  const seen=()=>pass({...sample,records:evidence});
  assert(bytes(seen())<=settings.contextBytes,'budget: context bytes');
  const ask=(id)=>{
    const r=sample.replies[id]??{unknown:true};
    const hit=budget.used<settings.questionCap;
    if(hit)budget.used++;
    const old=recordQuestions.some(q=>q.id===id);
    const useful=hit&&!old&&id===sample.topic&&decide(evidence).disposition==='abstain';
    recordQuestions.push({id,delivered:hit,useful,answered:hit&&str(r.value),declined:hit&&r.declined===true});
    if(hit&&id===sample.topic&&str(r.value)) evidence.push({id:sample.id+':q:'+id,at:settings.asOf,source:'interview',value:r.value});
    assert(bytes(seen())<=settings.contextBytes,'budget: context bytes');
  };
  if(arm==='C'){
    if(control==='ask-everything') for(const id of topics) ask(id);
    else if(!control&&budget.used<settings.questionCap&&decide(evidence).disposition==='abstain') ask(sample.topic);
  }
  const d=control==='always-answer'?{disposition:'answer',value:decide(evidence).value??'default',evidenceIds:[]}
    :control==='always-abstain'?{disposition:'abstain',value:null,evidenceIds:[]}:decide(evidence);
  assert(bytes(d)<=settings.outputBytes,'budget: output bytes');
  return {id:sample.id,group:sample.group,arm,d,evidence,questions:recordQuestions};
}
export function generate(input,{bundleByCase={}}={}) {
  const {cases,settings,topics}=validateInput(input,{bundleByCase});
  const run=(arm,control)=>{
    const budgets=new Map();
    return cases.map(c=>{
      const bundle=Object.hasOwn(bundleByCase,c.id)?'bundle:'+bundleByCase[c.id]:'case:'+c.id;
      if(!budgets.has(bundle)) budgets.set(bundle,{used:0});
      return runCase(c,arm,control,settings,topics,budgets.get(bundle));
    });
  };
  const arms=Object.fromEntries(ARMS.map(arm=>[arm,run(arm,null)]));
  const controls=Object.fromEntries(CONTROLS.map(ctrl=>[ctrl,run('C',ctrl)]));
  return {arms,controls};
}
export function score(predictions,oracle) {
  let correct=0,utility=0,answers=0,supported=0,abstained=0,correctAbstentions=0,falseCertainty=0,missedKnowable=0,corrections=0,correctionCases=0;
  let asked=0,delivered=0,useful=0,answered=0,refused=0;
  const ids=predictions.map(p=>p.id);
  assert(unique(ids)&&ids.length===Object.keys(oracle).length&&ids.every(id=>Object.hasOwn(oracle,id)),'oracle coverage');
  for(const p of predictions){
    const gold=oracle[p.id];
    const known=gold.knowable.includes(p.arm);
    const cited=new Set(p.d.evidenceIds);
    const visible=new Map(p.evidence.map(e=>[e.id,e]));
    const isAnswer=p.d.disposition==='answer';
    const isAbstain=p.d.disposition==='abstain';
    const valid=isAnswer&&known&&p.d.value===gold.value&&cited.size>0&&[...cited].every(id=>
      gold.allowed.includes(id)&&visible.get(id)?.value===p.d.value);
    const goodAbstain=isAbstain&&!known;
    correct+=Number(valid||goodAbstain);
    utility+=Number(valid||(isAbstain&&gold.value===null)); // Same target across all arms.
    answers+=Number(isAnswer); supported+=Number(valid); abstained+=Number(isAbstain);
    correctAbstentions+=Number(goodAbstain); falseCertainty+=Number(isAnswer&&!known); missedKnowable+=Number(isAbstain&&known);
    if(gold.correction&&known){correctionCases++; corrections+=Number(valid);}
    for(const q of p.questions){asked++;delivered+=Number(q.delivered);useful+=Number(q.useful);answered+=Number(q.answered);refused+=Number(q.declined);}
  }
  return {n:predictions.length,score:rate(correct,predictions.length),actionUtility:rate(utility,predictions.length),coverage:rate(answers,predictions.length),
    supportedAnswers:rate(supported,answers),abstention:rate(correctAbstentions,abstained),
    falseCertainty,missedKnowable,corrections:rate(corrections,correctionCases),
    questions:{asked,delivered,useful,answered,refused,blocked:asked-delivered,perCase:rate(delivered,predictions.length)}};
}
export function rotateGold(oracle){
  const values=Object.values(oracle).filter(g=>g.value!==null).map(g=>g.value);
  let i=0;
  return Object.fromEntries(Object.entries(oracle).map(([id,g])=>[id,
    g.value===null?g:{...g,value:values[(++i)%values.length]}]));
}
export function negativeLeakControls(input,options) {
  const future=structuredClone(input);
  future.cases[0].records[0].at='9999-12-31';
  const mirror=structuredClone(input);
  mirror.sources.push({id:'training-mirror',fold:'train',cluster:mirror.cases[0].group});
  const probe = (fixture,reason) => {try {validateInput(fixture,options);return false;}catch(e){return e.message===reason;}};
  return {futureRejected:probe(future,'leak: record after cutoff'),mirrorRejected:probe(mirror,'leak: source cluster crosses folds')};
}
export function report(input, oracle, generated=generate(input)) {
  const arms=Object.fromEntries(Object.entries(generated.arms).map(([arm,rows])=>[arm,score(rows,oracle)]));
  const controls=Object.fromEntries(Object.entries(generated.controls).map(([name,rows])=>[name,score(rows,oracle)]));
  const byGroup=Object.fromEntries([...new Set(input.cases.map(c=>c.group))].map(group=>{
    const filter=rows=>rows.filter(r=>r.group===group);
    const gold=Object.fromEntries(input.cases.filter(c=>c.group===group).map(c=>[c.id,oracle[c.id]]));
    return [group,Object.fromEntries(Object.entries(generated.arms).map(([name,rows])=>[name,score(filter(rows),gold)]))];
  }));
  const permuted=score(generated.arms.C,rotateGold(oracle));
  const leaks=negativeLeakControls(input);
  const allBelow=['always-answer','always-abstain'].every(name=>controls[name].score.rate<arms.C.score.rate);
  const questionsGuard=controls['ask-everything'].questions.blocked>0&&
    controls['ask-everything'].questions.delivered>arms.C.questions.delivered;
  return {syntheticOnly:true,settings:input.settings,arms,byGroup,controls,permuted,leaks,
    gate:arms.C.actionUtility.rate>arms.B.actionUtility.rate&&arms.B.actionUtility.rate>arms.A.actionUtility.rate&&allBelow&&questionsGuard&&permuted.score.rate<arms.C.score.rate&&Object.values(leaks).every(Boolean)};
}

export function cli(inputFile=new URL('./fixtures/input.json',import.meta.url),oracleFile=new URL('./fixtures/oracle.json',import.meta.url)) {
  const fixture=JSON.parse(readFileSync(inputFile,'utf8'));
  const predictions=generate(fixture); // Decisions frozen before file access to oracle.
  const oracle=JSON.parse(readFileSync(oracleFile,'utf8'));
  return report(fixture,oracle,predictions);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const result=cli(process.argv[2],process.argv[3]);
  console.log(JSON.stringify(result,null,2));
  if(!result.gate)process.exitCode=1;
}