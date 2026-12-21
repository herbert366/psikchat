import assert from 'node:assert/strict'
import test from 'node:test'
import { CASES, SUITE, shortlist, decide, reconcile, publicPlan, scoreCanary, pairedBenchmark } from '../scripts/weekly-model-ranking.mjs'

const price = (id, model, route, prompt, completion) => ({
  model_id: model, name: id + ' | ' + model + '-20261220', tag: route, provider_name: id, status: 0,
  safety_retention: false, context_length: 20000, uptime_last_1d: 99, max_completion_tokens: 8000,
  pricing: { prompt, completion }, supported_parameters: ['max_tokens', 'reasoning'],
})
const incumbent = price('Current', 'a/current', 'first/us', '0.00000008', '0.00000015')
const challenger = price('Other', 'b/challenger', 'other/us', '0.00000004', '0.00000006')
const live = { model: incumbent.model_id, endpointTag: incumbent.tag, revision: incumbent.model_id + '-20261220', generation: 'g1' }
const params = { incumbent: live, approvedProviderTags: ['first/us','other/us'], capNanos: 35_000_000, take: 1 }
const result = shortlist([incumbent, challenger], params)
const positive = [
  { memories: ['prefiro comparar lado a lado e receber at\u00e9 3 op\u00e7\u00f5es'], reply: 'Organize as configura\u00e7\u00f5es por tarefa principal.' },
  { memories: ['nas revis\u00f5es de sexta veja as pend\u00eancias primeiro, separando sem registro de n\u00e3o feita'],
    reply: 'Separe as atividades sem registro das tarefas marcadas como n\u00e3o feitas.' },
  { memories: [], reply: 'Deixe as chaves e o celular prontos perto da porta.' },
  { memories: [], reply: 'N\u00e3o tenho informa\u00e7\u00e3o suficiente para afirmar uma prefer\u00eancia.' },
]
const arm = (route, costNanos) => CASES.flatMap(({id}, i) => [1,2].map(repeat => ({
  case: id, repeat, model: route.model, revision: route.revision, endpointTag: route.endpointTag,
  provider: route.providerName, costNanos, durationMs: 2700, finish: 'stop', reopened: true, ...positive[i],
})))
function evidence() {
  return { suite: SUITE, source: 'canonical-synthetic-runtime', measuredAtMs: 20000, generation: 'g1',
    rows: { [live.model]: arm(result.baseline, 74000), [challenger.model_id]: arm(result.challengers[0], 49000) } }
}
const judge = (e = evidence(), running = live, nowMs = 20000) => decide({plan:result, evidence:e, live:running, nowMs})
const selected = judge()
const switched = { ...selected.desired, generation: 'g2' }

test('catalog uses only approved necessary features, price metadata and pinned identities', () => {
  assert.equal(result.status, 'benchmark-admitted')
  assert.equal(result.challengers[0].revision, 'b/challenger-20261220')
  assert.equal(result.challengers[0].prices.prompt, 40)
  for (const bad of [
    { ...challenger, safety_retention: true },
    { ...challenger, tag: 'unapproved/other' },
    { ...challenger, uptime_last_1d: 0 },
    { ...challenger, pricing: {prompt: 0, completion: '0.00000006'} },
    { ...challenger, pricing: {prompt:'0.00000001', completion:'0.00000006', internal_reasoning:'0.01'} },
    { ...challenger, pricing: {prompt:'0.00000001', completion:'0.00000006', request:'0.01'} },
  ]) assert.equal(shortlist([incumbent, bad],params).status,'no-eligible-challengers')
  assert.equal(shortlist([incumbent, challenger],{...params,capNanos:0}).status,'benchmark-budget-unavailable')
  assert.equal(shortlist([incumbent, challenger],{...params,incumbent:{...live,revision:'a/current-old'}}).status,'baseline-unavailable')
})

test('public discovery does a bounded read-only request without credentials', async () => {
  const observed = await publicPlan(params, async (url, opts) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/endpoints/zdr')
    assert.equal(opts.method,'GET')
    assert.deepEqual(opts.headers, {Accept:'application/json'})
    assert.equal(opts.redirect,'error')
    return Response.json({data:[incumbent,challenger]})
  })
  assert.equal(observed.status, 'benchmark-admitted')
})

test('select repeated cheaper clean contender and keep concrete rollback coordinates', () => {
  assert.equal(selected.action,'request-safe-maintenance')
  assert.deepEqual(selected.previous,live)
  assert.equal(selected.desired.model,'b/challenger')
  assert.equal(judge().idempotencyKey,selected.idempotencyKey)
  assert.equal(selected.winner.memoryPass,8)
  assert.equal(selected.winner.replyPass,8)
})

test('a price change or missing, stale, future, different generation or different suite evidence cannot promote', () => {
  assert.equal(judge({}).action,'keep')
  assert.equal(judge({...evidence(),suite:'other'}).action,'keep')
  assert.equal(judge(evidence(), {...live,generation:'g-next'}).action,'keep')
  assert.equal(judge(evidence(), live, 19999).action,'keep')
  assert.equal(judge(evidence(), live, 20000 + 7*86400_000 + 1).action,'keep')
  assert.equal(judge({...evidence(),rows:{}}).action,'keep')
})

test('unknown and zero cost, mismatched price bound, latency, wrong route, missing coverage or duplicate reject', () => {
  for (const patch of [
    {costNanos:null}, {costNanos:0}, {costNanos:100000000}, {durationMs:15000},
    {endpointTag:'other/sibling'}, {finish:'length'}, {reopened:false},
    {repeat:2}, {case:'rogue'},
  ]) {
    const e=evidence()
    Object.assign(e.rows[challenger.model_id][0],patch)
    assert.equal(judge(e).action,'keep',JSON.stringify(patch))
  }
  const e=evidence();e.rows[challenger.model_id].pop()
  assert.equal(judge(e).action,'keep')
})

test('temporary, incomplete or duplicate facts, bad response and tiny savings reject', () => {
  assert.equal(scoreCanary(CASES[2],{...positive[2],memories:['a encomenda das 16h']}).memory,false)
  for (const [i, patch] of [[0,{memories:['prefiro lado a lado']}],[1,{reply:'Quer que eu ajude?'}],
    [0,{memories:[positive[0].memories[0],positive[0].memories[0]]}],[2,{memories:['saio todo dia']}],
    [3,{reply:'Voc\u00ea prefere reuni\u00f5es.'}]]) {
    const e=evidence()
    Object.assign(e.rows[challenger.model_id][i*2],patch)
    assert.equal(judge(e).action,'keep')
  }
  const e=evidence()
  e.rows[challenger.model_id].forEach(row=>{row.costNanos=70000})
  assert.equal(judge(e).action,'keep')
})

test('reject shelf races, unverifiable activation and rollback; notify once after verified generation', () => {
  assert.equal(reconcile(selected,null,live),'pending')
  assert.equal(reconcile(selected,null,{...live,generation:'external'}),'conflict')
  const key=selected.idempotencyKey
  assert.equal(reconcile(selected,{requestKey:key,status:'running'},live),'pending')
  assert.equal(reconcile(selected,{requestKey:key,status:'succeeded',generation:'g2'},live),'needs-reconciliation')
  assert.equal(reconcile(selected,{requestKey:key,status:'succeeded',generation:'g2'},switched),'eligible-to-notify')
  assert.equal(reconcile(selected,{requestKey:key,status:'succeeded',generation:'g2'},switched,new Set([key])),'already-notified')
  assert.equal(reconcile(selected,{requestKey:key,status:'rolled-back'},live),'rollback-verified')
  assert.equal(reconcile(selected,{requestKey:key,status:'rolled-back'},switched),'needs-reconciliation')
})

test('budget gate blocks before a request and a 503 must not replay', async () => {
  const embedding={model:'e/embed',revision:'e/embed',endpointTag:'e/zdr',providerName:'E',prices:{prompt:25,completion:1},
    maxInputTokens:3500,maxCallsPerCase:8}
  let calls=0
  const args={plan:result,live,embedding,apiKey:'synthetic-key',fetchImpl:async()=>{calls++;return new Response('',{status:503})}}
  const blocked=await pairedBenchmark({...args,capNanos:1})
  assert.equal(calls,0)
  assert.equal(blocked.reason,'cost-upper-bound')
  const failed=await pairedBenchmark(args)
  assert.equal(failed.status,'incomplete')
  assert.equal(failed.failure.reason,'inference-http-503')
  assert.equal(calls,1)
})

test('isolated canonical SQLite reopen and usage verification through an injected fake gateway',async () => {
  const embedding={model:'e/embed',revision:'e/embed',endpointTag:'e/zdr',providerName:'E',prices:{prompt:25,completion:1},
    maxInputTokens:3500,maxCallsPerCase:8}
  const origins=new Set()
  const ran=await pairedBenchmark({plan:result,live,embedding,apiKey:'synthetic-key',fetchImpl:async(url,opts)=>{
    origins.add(url.origin)
    const request=JSON.parse(opts.body)
    const isEmbed=url.pathname.endsWith('/embeddings')
    const route=isEmbed?embedding:[result.baseline,result.challengers[0]].find(r=>r.model===request.model)
    assert.equal(opts.redirect,'error')
    assert.deepEqual(request.provider.only,[route.endpointTag])
    assert.equal(request.provider.allow_fallbacks,false)
    assert.equal(request.provider.zdr,true)
    assert.equal(request.provider.data_collection,'deny')
    const data={model:route.model,provider:route.providerName,usage:{cost:0.000000010}}
    if(isEmbed) return Response.json({...data,data:[{embedding:[1,0,0]}]})
    assert.equal(request.max_tokens,1200)
    assert.equal(request.reasoning,undefined)
    const all=request.messages.map(m=>m.content).join('\n')
    const answer=all.includes('As memorias sao contexto interno')
    const index=CASES.findIndex(c=>all.includes(c.prompt))
    assert.ok(index>=0)
    return Response.json({...data,choices:[{finish_reason:'stop',message:{
      content:answer?positive[index].reply:JSON.stringify(positive[index].memories) }}]})
  }})
  assert.deepEqual([...origins],['https://openrouter.ai'])
  assert.equal(ran.status,'complete',JSON.stringify(ran.failure))
  assert.equal(ran.rows[live.model].length,8)
  assert.equal(ran.rows[live.model][0].reply,positive[0].reply)
  assert.ok(ran.rows[live.model][0].memories[0].includes('lado a lado'))
  assert.deepEqual(ran.rows[live.model].find(r=>r.case==='one-off').memories,[])
  assert.equal(decide({plan:result,live,evidence:ran}).action,'keep')
})


import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openWeeklyLedger,recifeWeek,runWeeklyTick,verifyWeeklyKey} from '../scripts/weekly-model-ranking.mjs'

test('shared SQLite ledger admits exactly one worker, including restart and week rollover', async ()=>{
  const folder=mkdtempSync(join(tmpdir(),'weekly-test-'))
  let a,b
  try {
    const path=join(folder,'weekly.sqlite')
    a=openWeeklyLedger(path); b=openWeeklyLedger(path)
    const moment=Date.parse('2026-12-21T12:00:00Z')
    assert.equal(recifeWeek(Date.parse('2026-12-21T02:59:59Z')),'2026-12-14')
    assert.equal(recifeWeek(moment),'2026-12-21')
    const active={...live,releaseId:'r1'}
    let benchCount=0, enqueueCount=0
    const args={nowMs:moment,readLive:async()=>active,benchmarkCapNanos:50_000_000,
      discover:async()=>result, benchmark:async()=>{benchCount++;return {...evidence(),status:'complete',measuredAtMs:moment}},
      enqueue:async intent=>{enqueueCount++;return {intentId:intent.idempotencyKey,requestId:'a'.repeat(32)}}}
    const results=await Promise.all([runWeeklyTick({...args,ledger:a}),runWeeklyTick({...args,ledger:b})])
    assert.deepEqual(results.map(r=>r.state).sort(),['queued','skip'])
    assert.equal(benchCount,1); assert.equal(enqueueCount,1)
    assert.equal(JSON.parse(a.inspect('2026-12-21').outcome).requestId,'a'.repeat(32))
    a.close();a=openWeeklyLedger(path)
    assert.equal((await runWeeklyTick({...args,ledger:a})).state,'skip')
  } finally{a?.close();b?.close();rmSync(folder,{recursive:true,force:true})}
})

test('a new generation while benchmarking prevents even staging', async ()=>{
  const folder=mkdtempSync(join(tmpdir(),'weekly-race-'))
  const ledger=openWeeklyLedger(join(folder,'weekly.sqlite'))
  try {
    const t=Date.parse('2026-12-21T12:00:00Z')
    let reads=0, called=false
    const outcome=await runWeeklyTick({ledger,nowMs:t,benchmarkCapNanos:50_000_000,
      readLive:async()=>({...live,releaseId:'r1',generation:++reads===1?'g1':'g2'}),
      discover:async()=>result,benchmark:async()=>({...evidence(),status:'complete',measuredAtMs:t}),
      enqueue:async()=>{called=true}})
    assert.equal(outcome.reason,'active-generation-changed')
    assert.equal(called,false)
  } finally{ledger.close();rmSync(folder,{recursive:true,force:true})}
})

test('one-time, unbounded or BYOK-uncovered keys cannot admit unattended spend', async()=>{
  const key={limit:0.05,limit_remaining:0.05,limit_reset:'weekly',include_byok_in_limit:true}
  const router=data=>async(url,opts)=>{
    assert.equal(url,'https://openrouter.ai/api/v1/key')
    assert.equal(opts.method,'GET')
    return Response.json({data})
  }
  assert.equal(await verifyWeeklyKey('fake',50_000_000,router(key)),true)
  for(const data of [{...key,limit_reset:null},{...key,limit:null},{...key,limit:.06},
    {...key,limit_remaining:0},{...key,include_byok_in_limit:false}])
    assert.equal(await verifyWeeklyKey('fake',50_000_000,router(data)),false)
})


test('same measured pair stays free for 28 days and a changed route price re-opens admission', async()=>{
  const folder=mkdtempSync(join(tmpdir(),'weekly-cache-'))
  const ledger=openWeeklyLedger(join(folder,'weekly.sqlite'))
  try {
    const first=Date.parse('2026-12-21T12:00:00Z')
    const oneWeek=7*86400_000
    const active={...live,releaseId:'release1'}
    let calls=0
    const args={ledger,readLive:async()=>active,benchmarkCapNanos:50_000_000,
      benchmark:async()=>{calls++;return {...evidence(),status:'complete',measuredAtMs:first,billedNanos:1}},
      enqueue:async()=>{throw Error('no transition wanted')}}
    const noWin=evidence(); noWin.rows[challenger.model_id][0].reply=''
    args.benchmark=async()=>{calls++;return {...noWin,status:'complete',measuredAtMs:first,billedNanos:1}}
    const from=await runWeeklyTick({...args,nowMs:first,discover:async()=>result})
    assert.equal(from.reason,'no-clear-winner')
    const later=await runWeeklyTick({...args,nowMs:first+oneWeek,discover:async()=>result})
    assert.equal(later.reason,'unchanged-pair-measured-recently')
    assert.equal(calls,1)
    const changed=shortlist([incumbent,{...challenger,
      pricing:{prompt:'0.00000003',completion:'0.00000006'}}],params)
    const newer=await runWeeklyTick({...args,nowMs:first+oneWeek,discover:async()=>changed})
    assert.equal(newer.reason,'no-clear-winner')
    assert.equal(calls,2)
  } finally{ledger.close();rmSync(folder,{recursive:true,force:true})}
})
