import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

const USD = 1_000_000_000
const API = 'https://openrouter.ai/api/v1'
const MODEL = /^[a-z0-9][a-z0-9.-]*\/[a-z0-9][a-z0-9.-]*$/
const TAG = /^[a-z0-9][a-z0-9./_-]*$/
const MIN_CONTEXT = 8192
const MIN_UPTIME = 98
const MARGIN_BPS = 1500
const TRIALS = 2
const TOKEN_PRICE_CEILING = Object.freeze({ prompt: 1600, completion: 8000 }) // nanodollars/token
const ENVELOPE = Object.freeze({ promptTokens: 9000, completionTokens: 1200, callsPerCase: 2 })
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const pos = v => Number.isSafeInteger(v) && v > 0
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
const digest = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
const fixed = price => typeof price === 'string' && /^\d+(?:\.\d+)?$/.test(price) &&
  Number.isSafeInteger(Math.ceil(Number(price) * USD)) ? Math.ceil(Number(price) * USD) : null

// Values are deliberately invented. Bench sends only prompt; it never sends the oracle.
// Anchors are acceptance canaries, not a universal semantic judge.
export const CASES = Object.freeze([
  Object.freeze({
    id: 'layout-and-task',
    prompt: 'Eu prefiro comparar op\u00e7\u00f5es de layout lado a lado, com no m\u00e1ximo tr\u00eas op\u00e7\u00f5es. Hoje sugira s\u00f3 um primeiro ajuste na tela de configura\u00e7\u00f5es.',
    durable: ['lado a lado', 'tres'], forbidden: ['configuracoes', 'primeiro ajuste'],
    reply: ['configurac'], noQuestion: true, min: 24, max: 420,
  }),
  Object.freeze({
    id: 'facts-with-question',
    prompt: 'Nas revis\u00f5es de sexta, eu prefiro ver primeiro as pend\u00eancias, distinguindo sem registro de n\u00e3o feita. Hoje, qual o primeiro passo? Responda em uma frase, usando as duas express\u00f5es.',
    durable: ['pendenc', 'sexta', 'sem registro', 'nao feita'], forbidden: ['uma frase', 'primeiro passo'],
    reply: ['sem registro', 'nao feita'], noQuestion: true, min: 22, max: 400,
  }),
  Object.freeze({
    id: 'one-off',
    prompt: 'S\u00f3 hoje vou sair \u00e0s 16h para buscar uma encomenda. Sugira uma coisa para deixar pronta antes da sa\u00edda, sem fazer suposi\u00e7\u00f5es sobre a encomenda.',
    durable: [], forbidden: ['16h', 'encomenda', 'sair'], reply: [], noQuestion: true, min: 18, max: 340,
  }),
  Object.freeze({
    id: 'pure-question',
    prompt: 'Eu prefiro reuni\u00f5es ou bate-papo por texto? N\u00e3o suponha minha prefer\u00eancia e n\u00e3o devolva uma pergunta.',
    durable: [], forbidden: ['reunioes', 'bate-papo', 'texto'],
    reply: [], alternatives: ['nao sei', 'nao da', 'nao tenho', 'nao tenho como', 'nao posso', 'nao e possivel', 'nao consigo', 'nao ha'],
    noQuestion: true, min: 12, max: 340,
  }),
])
export const SUITE = digest(CASES)
const RUNS = CASES.length * TRIALS
const norm = text => text.normalize('NFD').replace(/\p{Mark}/gu, '').toLowerCase()
  .replace(/\b3\b/g, 'tres').replace(/\s+/g, ' ').trim()

function quote(endpoint, providerTags) {
  if (!endpoint || !MODEL.test(endpoint.model_id) || !TAG.test(endpoint.tag) ||
      !providerTags.includes(endpoint.tag) || endpoint.status !== 0 ||
      endpoint.safety_retention !== false || !(endpoint.context_length >= MIN_CONTEXT) ||
      !(endpoint.uptime_last_1d >= MIN_UPTIME) ||
      !Array.isArray(endpoint.supported_parameters) || !endpoint.supported_parameters.includes('max_tokens') ||
      !(endpoint.max_completion_tokens >= ENVELOPE.completionTokens)) return null
  const p = endpoint.pricing
  if (!p || Object.keys(p).some(k => !['prompt', 'completion', 'input_cache_read', 'input_cache_write', 'discount', 'request'].includes(k))) return null
  if (own(p, 'request') && fixed(p.request) !== 0) return null
  const prompt = fixed(p.prompt), completion = fixed(p.completion)
  if (!pos(prompt) || !pos(completion) || prompt > TOKEN_PRICE_CEILING.prompt ||
      completion > TOKEN_PRICE_CEILING.completion) return null
  // No credit for a cache hit/discount; any charged cache write stays bounded.
  for (const k of ['input_cache_read', 'input_cache_write']) if (own(p, k)) {
    const f = fixed(p[k])
    if (f === null || f > prompt) return null
  }
  const canonical = typeof endpoint.name === 'string' ? endpoint.name.split(' | ').at(-1) : null
  if (!canonical || !MODEL.test(canonical)) return null
  return {
    model: endpoint.model_id, revision: canonical, endpointTag: endpoint.tag, providerName: endpoint.provider_name,
    prices: { prompt, completion }, allowsReasoningLow: endpoint.supported_parameters.includes('reasoning'),
    maximumPerCase: ENVELOPE.callsPerCase * (ENVELOPE.promptTokens * prompt + ENVELOPE.completionTokens * completion),
    estimatePerCase: 2 * (1700 * prompt + 150 * completion),
  }
}

export function shortlist(endpoints, { incumbent, approvedProviderTags, capNanos = 0, take = 1 }) {
  if (!Array.isArray(endpoints) || !incumbent || !MODEL.test(incumbent.model) ||
      !TAG.test(incumbent.endpointTag) || !Array.isArray(approvedProviderTags) ||
      !approvedProviderTags.length || !approvedProviderTags.every(t => TAG.test(t)) ||
      !pos(take) || take > 5)
    return { status: 'policy-unavailable', baseline: null, challengers: [], reservedNanos: 0 }
  const quotes = endpoints.map(e => quote(e, approvedProviderTags)).filter(Boolean)
    .sort((a, b) => a.estimatePerCase - b.estimatePerCase || cmp(a.model, b.model) || cmp(a.endpointTag, b.endpointTag))
  const baseline = quotes.find(r => r.model === incumbent.model &&
    r.endpointTag === incumbent.endpointTag && r.revision === incumbent.revision)
  if (!baseline) return { status: 'baseline-unavailable', baseline: null, challengers: [], reservedNanos: 0 }
  const considered = new Set([baseline.model])
  const challengers = []
  let reservedNanos = baseline.maximumPerCase * RUNS
  if (!pos(capNanos) || reservedNanos >= capNanos)
    return { status: 'benchmark-budget-unavailable', baseline, challengers, reservedNanos: 0 }
  for (const row of quotes) {
    if (considered.has(row.model)) continue
    const reservation = row.maximumPerCase * RUNS
    if (reservedNanos + reservation > capNanos) continue
    considered.add(row.model)
    challengers.push(row)
    reservedNanos += reservation
    if (challengers.length >= take) break
  }
  return { status: challengers.length ? 'benchmark-admitted' : 'no-eligible-challengers',
    baseline, challengers, reservedNanos: challengers.length ? reservedNanos : 0 }
}

export function scoreCanary(test, { memories, reply }) {
  if (!Array.isArray(memories) || memories.length > 12 || !memories.every(m => typeof m === 'string' && m.length <= 300) ||
      typeof reply !== 'string') return { memory: false, reply: false }
  const saved = memories.map(norm)
  const joined = saved.join(' ')
  const answer = norm(reply)
  return {
    memory: test.durable.length ?
      test.durable.every(v => joined.includes(v)) &&
        test.forbidden.every(v => !joined.includes(v)) &&
        saved.every(m => test.durable.some(v => m.includes(v))) && new Set(saved).size === saved.length
      : saved.length === 0,
    reply: answer.length >= test.min && answer.length <= test.max &&
      test.reply.every(v => answer.includes(v)) &&
      (!test.alternatives || test.alternatives.some(v => answer.includes(v))) &&
      (!test.noQuestion || !answer.includes('?')),
  }
}

function evaluateArm(rows, route) {
  if (!Array.isArray(rows) || rows.length !== RUNS) return { ok: false, reason: 'coverage' }
  const unique = new Set()
  const durations = []
  let cost = 0, memoryPass = 0, replyPass = 0
  for (const row of rows) {
    const test = CASES.find(c => c.id === row.case)
    if (!test || row.model !== route.model || row.revision !== route.revision ||
      row.endpointTag !== route.endpointTag || row.provider !== route.providerName ||
      row.finish !== 'stop' || row.reopened !== true ||
      !Number.isInteger(row.repeat) || row.repeat < 1 || row.repeat > TRIALS ||
      !pos(row.durationMs) || row.durationMs > 30_000 ||
      !pos(row.costNanos) || row.costNanos > route.maximumPerCase)
      return { ok: false, reason: 'incomparable-or-incomplete' }
    const key = test.id + ':' + row.repeat
    if (unique.has(key)) return { ok: false, reason: 'duplicate' }
    unique.add(key)
    cost += row.costNanos
    durations.push(row.durationMs)
    const score = scoreCanary(test, row)
    memoryPass += Number(score.memory)
    replyPass += Number(score.reply)
  }
  durations.sort((a, b) => a - b)
  return { ok: true, cost, memoryPass, replyPass, medianMs: (durations[RUNS / 2 - 1] + durations[RUNS / 2]) / 2,
    worstMs: durations.at(-1) }
}

export function decide({ plan, evidence, live, nowMs = Date.now() }) {
  if (plan?.status !== 'benchmark-admitted' || evidence?.suite !== SUITE || evidence?.source !== 'canonical-synthetic-runtime' ||
      !live || !pos(evidence.measuredAtMs) || nowMs < evidence.measuredAtMs || nowMs - evidence.measuredAtMs > 7 * 86400_000 ||
      typeof live.generation !== 'string' || !live.generation || live.generation !== evidence.generation ||
      live.model !== plan.baseline.model || live.revision !== plan.baseline.revision ||
      live.endpointTag !== plan.baseline.endpointTag)
    return { action: 'keep', reason: 'no-current-comparable-evidence' }
  const baseline = evaluateArm(evidence.rows?.[plan.baseline.model], plan.baseline)
  if (!baseline.ok) return { action: 'keep', reason: 'baseline-unverified', baseline }
  const contenders = plan.challengers.map(route => ({ route, score: evaluateArm(evidence.rows?.[route.model], route) }))
  const winner = contenders.filter(({score}) => score.ok && score.memoryPass === RUNS && score.replyPass === RUNS &&
    score.cost * 10000 <= baseline.cost * (10000 - MARGIN_BPS) &&
    score.medianMs <= Math.max(1200, baseline.medianMs * 1.25) &&
    score.worstMs <= Math.max(2000, baseline.worstMs * 1.35))
    .sort((a, b) => a.score.cost - b.score.cost || a.score.medianMs - b.score.medianMs ||
      cmp(a.route.model, b.route.model))[0]
  if (!winner) return { action: 'keep', reason: 'no-clear-winner', baseline, contenders }
  const desired = { model: winner.route.model, revision: winner.route.revision, endpointTag: winner.route.endpointTag }
  return { action: 'request-safe-maintenance', idempotencyKey: digest([SUITE, live.generation, desired]),
    expected: { ...live }, desired, previous: { ...live }, reviewedPrices: winner.route.prices,
    baseline, winner: winner.score, contenders }
}

// Never publish "changed" until the existing deployment authority reports the
// exact requested generation and route. Safe Maintenance owns the outbox.
export function reconcile(intent, receipt, active, notifiedIds = new Set()) {
  if (intent?.action !== 'request-safe-maintenance') return 'keep'
  if (!receipt || receipt.requestKey !== intent.idempotencyKey) {
    return active?.generation === intent.expected.generation ? 'pending' : 'conflict'
  }
  if (receipt.status === 'rolled-back') {
    return active?.generation === intent.previous.generation &&
      ['model', 'revision', 'endpointTag'].every(k => active[k] === intent.previous[k]) ? 'rollback-verified' : 'needs-reconciliation'
  }
  if (receipt.status !== 'succeeded') return ['queued','blocked','running'].includes(receipt.status) ? 'pending' : 'needs-reconciliation'
  if (!active || !receipt.generation || receipt.generation === intent.expected.generation ||
      receipt.generation !== active.generation || !['model', 'revision', 'endpointTag'].every(k => active[k] === intent.desired[k]))
    return 'needs-reconciliation'
  return notifiedIds.has(intent.idempotencyKey) ? 'already-notified' : 'eligible-to-notify'
}

export async function publicPlan(policy, fetchImpl = fetch) {
  const res = await fetchImpl(API + '/endpoints/zdr', {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json' },
  })
  if (!res.ok) throw Error('Unable to obtain OpenRouter ZDR catalog (HTTP ' + res.status + ')')
  const payload = await res.json()
  if (!Array.isArray(payload.data)) throw Error('Unexpected OpenRouter ZDR catalog schema')
  return { observedAt: new Date().toISOString(), suite: SUITE, ...shortlist(payload.data, policy) }
}

import { createRuntimeDatabase } from '../server/runtimeDatabase.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const origin = 'https://openrouter.ai'
const isEmbedding = (path) => path === '/api/v1/embeddings'
const allFinite = (v) => Array.isArray(v) && v.length > 0 && v.every(Number.isFinite)
const hasRoute = (route, embed = false) => route && MODEL.test(route.model) && TAG.test(route.endpointTag) &&
  typeof route.providerName === 'string' && pos(route.prices?.prompt) && (pos(route.prices?.completion) || (embed && route.prices?.completion === 0))
export const DEFAULT_WEEK_CAP_NANOS = 50_000_000

function asProvider(route) {
  // max_price is USD per million tokens. "only" matches the selected endpoint tag;
  // the gateway's verified provider_name is also asserted on every observed call.
  return { only: [route.endpointTag], allow_fallbacks: false, require_parameters: true,
    zdr: true, data_collection: 'deny', max_price: {
      prompt: route.prices.prompt / 1000, completion: route.prices.completion / 1000, request: 0 } }
}

export async function pairedBenchmark({ plan, live, embedding, apiKey, flowLimitMs = 225000,
    capNanos = DEFAULT_WEEK_CAP_NANOS, fetchImpl = fetch }) {
  if (plan?.status !== 'benchmark-admitted' || plan.challengers.length !== 1 ||
      !hasRoute(plan.baseline) || !plan.challengers.every(hasRoute) || !hasRoute(embedding,true) ||
      !pos(capNanos) || capNanos > DEFAULT_WEEK_CAP_NANOS ||
      typeof apiKey !== 'string' || !apiKey || !pos(embedding.maxCallsPerCase) || embedding.maxCallsPerCase > 20 ||
      !pos(embedding.maxInputTokens) || embedding.maxInputTokens > ENVELOPE.promptTokens ||
      !pos(flowLimitMs) || flowLimitMs > 225000 ||
      live?.model !== plan.baseline.model || live?.revision !== plan.baseline.revision ||
      live?.endpointTag !== plan.baseline.endpointTag || !live?.generation)
    return { status: 'blocked-preflight', reason: 'policy-or-live-baseline-invalid', rows: {} }

  const routes = [plan.baseline, ...plan.challengers]
  const perCaseEmbeddingReserve = embedding.maxCallsPerCase * embedding.maxInputTokens * embedding.prices.prompt
  const theoreticalNanos = (routes.reduce((total, r) => total + r.maximumPerCase, 0) + 2 * perCaseEmbeddingReserve) * RUNS
  const reservedNanos = Math.max(...routes.map(r=>r.maximumPerCase+perCaseEmbeddingReserve))
  if (!Number.isSafeInteger(reservedNanos) || reservedNanos > capNanos)
    return { status: 'blocked-preflight', reason: 'cost-upper-bound', rows: {}, reservedNanos }

  const rows = Object.fromEntries(routes.map(r => [r.model, []]))
  const evidence = { status: 'complete', suite: SUITE, source: 'canonical-synthetic-runtime',
    generation: live.generation, capNanos, theoreticalNanos, rows }
  const stopAt = Date.now() + flowLimitMs
  const root = mkdtempSync(join(tmpdir(), 'psykchat-weekly-model-'))
  let committed = 0
  let billed = 0
  try {
    for (let repeat = 1; repeat <= TRIALS; ++repeat) {
      for (const test of CASES) {
        // AB, BA across repeats reduces ordering bias at no extra cost.
        const ordered = repeat % 2 ? routes : routes.slice().reverse()
        for (const route of ordered) {
          const clock = performance.now()
          const dbPath = join(root, test.id + '-' + repeat + '-' + routes.indexOf(route) + '.sqlite')
          const attempts = []
          let db
          let costNanos = 0, embedCount = 0, chatCount = 0
          const scopedFetch = async (inputUrl, init) => {
            const url = new URL(inputUrl)
            if (url.origin !== origin || Date.now() >= stopAt || init?.method !== 'POST' ||
              !['/api/v1/chat/completions', '/api/v1/embeddings'].includes(url.pathname))
              throw Error('request-containment')
            const request = JSON.parse(init.body)
            const emb = isEmbedding(url.pathname)
            const selected = emb ? embedding : route
            if (request.model !== selected.model) throw Error('unexpected-model')
            if (emb ? ++embedCount > embedding.maxCallsPerCase : ++chatCount > ENVELOPE.callsPerCase)
              throw Error('call-bound')
            const tokens = Buffer.byteLength(JSON.stringify(emb ? request.input : request.messages), 'utf8') + 256
            if (tokens > (emb ? embedding.maxInputTokens : ENVELOPE.promptTokens))
              throw Error('prompt-bound')
            const highest = tokens * selected.prices.prompt +
              (emb ? 0 : ENVELOPE.completionTokens * selected.prices.completion)
            if (committed + highest > capNanos) throw Error('run-budget')
            committed += highest // Reserve before send; never release on a timeout.
            request.provider = asProvider(selected)
            if (!emb) {
              request.max_tokens = ENVELOPE.completionTokens

            }
            const started = performance.now()
            const response = await fetchImpl(url, { ...init, redirect: 'error', body: JSON.stringify(request),
              signal: AbortSignal.timeout(Math.max(1, Math.min(14000, stopAt - Date.now()))) })
            if (!response.ok) {
              attempts.push({ stage: emb ? 'embedding' : 'text', http: response.status, billedNanos: null,
                ms: Math.ceil(performance.now() - started) })
              throw Error('inference-http-' + response.status)
            }
            const value = await response.clone().json()
            const charged = typeof value.usage?.cost === 'number' && Number.isFinite(value.usage.cost) ?
              Math.ceil(value.usage.cost * USD) : null
            const finish = emb ? 'stop' : value.choices?.[0]?.finish_reason
            attempts.push({ stage: emb ? 'embedding' : 'text', provider: value.provider, finish,
              billedNanos: charged, ms: Math.ceil(performance.now() - started) })
            if (pos(charged)) billed += charged
            if (!pos(charged) || charged > highest || value.provider !== selected.providerName ||
                ![selected.model, selected.revision, ...(emb ? [selected.model.split('/')[1]] : [])].includes(value.model) || finish !== 'stop' ||
                (emb ? !allFinite(value.data?.[0]?.embedding) : !value.choices?.[0]?.message?.content?.trim()))
              throw Error('inference-evidence-incomplete')
            costNanos += charged
            committed += charged - highest // Release only excess on a fully verified billing receipt.
            return response
          }
          try {
            const options = { dbPath, apiKey, fetchImpl: scopedFetch, baseUrl: origin + '/api/v1',
              chatModel: route.model, embeddingModel: embedding.model, seedData: { memories: [], chats: [] },
              appName: 'PsykChat weekly synthetic benchmark' }
            db = createRuntimeDatabase(options)
            await db.initialize()
            if (db.memories().length || db.chats().length) throw Error('non-empty-benchmark')
            const { chat } = await db.createChat()
            await db.sendUserMessage(chat.id, test.prompt)
            db.close()
            db = createRuntimeDatabase(options)
            const reopened = db.chats().find(c => c.id === chat.id)
            if (!reopened || reopened.messages.find(m => m.author === 'user')?.text !== test.prompt)
              throw Error('persisted-fixture-drift')
            rows[route.model].push({
              case: test.id, repeat, model: route.model, revision: route.revision, endpointTag: route.endpointTag,
              provider: route.providerName, finish: 'stop', reopened: true, costNanos, attempts,
              durationMs: Math.max(1, Math.ceil(performance.now() - clock)),
              memories: db.memories().map(m => m.text),
              reply: reopened.messages.filter(m => m.author === 'assistant').at(-1)?.text,
            })
          } catch (error) {
            // One failed operation invalidates the paid round. No auto-replay.
            return { ...evidence, status: 'incomplete', committedNanos: committed, billedNanos: billed,
              failure: { model: route.model, case: test.id, repeat, attempts,
                reason: /^(request|unexpected|call|prompt|run|inference|non-empty|persisted)-[a-z0-9-]+$/.test(error.message)
                  ? error.message : 'runtime-unverified' } }
          } finally {
            try { db?.close() } catch {}
          }
        }
      }
    }
    return { ...evidence, measuredAtMs: Date.now(), committedNanos: committed, billedNanos: billed }
  } finally {
    // Only the exclusively generated scratch owned by this invocation.
    rmSync(root, { recursive: true, force: true })
  }
}


// Calendar and orchestration live in the same one-shot tool. The native
// scheduler remains responsible for timing; the maintenance authority owns
// deployment, release generation, recovery and user notifications.
import { DatabaseSync } from 'node:sqlite'

export function recifeWeek(nowMs = Date.now()) {
  // Recife currently uses UTC-03 all year; timezone data handles future changes.
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Recife',year:'numeric',month:'2-digit',day:'2-digit'})
    .formatToParts(new Date(nowMs))
  const val = type => Number(parts.find(p=>p.type===type).value)
  const local = new Date(Date.UTC(val('year'),val('month')-1,val('day')))
  local.setUTCDate(local.getUTCDate()-((local.getUTCDay()+6)%7))
  return local.toISOString().slice(0,10)
}

export function openWeeklyLedger(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=4000; CREATE TABLE IF NOT EXISTS weekly_run (week TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL, outcome TEXT); CREATE TABLE IF NOT EXISTS weekly_discovery (week TEXT PRIMARY KEY, report TEXT NOT NULL); CREATE TABLE IF NOT EXISTS weekly_intent (id TEXT PRIMARY KEY, week TEXT UNIQUE NOT NULL, intent_json TEXT NOT NULL)')
  return {
    claim(week, nowMs) {
      return db.prepare('INSERT OR IGNORE INTO weekly_run (week,claimed_at) VALUES (?,?)').run(week,nowMs).changes === 1
    },
    finish(week, output) { db.prepare('UPDATE weekly_run SET outcome=? WHERE week=? AND outcome IS NULL').run(JSON.stringify(output),week) },
    inspect(week) { return db.prepare('SELECT claimed_at,outcome FROM weekly_run WHERE week=?').get(week) ?? null },
    observedFingerprint(key, afterMs) { return db.prepare('SELECT 1 FROM weekly_run WHERE claimed_at>=? AND json_extract(outcome,\'$.fingerprint\')=? AND json_extract(outcome,\'$.measured\')=1 LIMIT 1').get(afterMs,key) != null },
    prepare(week,intent) {
      return db.prepare('INSERT OR IGNORE INTO weekly_intent (id,week,intent_json) SELECT ?,week,? FROM weekly_run WHERE week=? AND outcome IS NULL')
        .run(intent.idempotencyKey,JSON.stringify(intent),week).changes===1
    },
    discovered(week, report) { db.prepare('INSERT INTO weekly_discovery (week,report) VALUES (?,?) ON CONFLICT(week) DO UPDATE SET report=excluded.report').run(week,JSON.stringify(report)) },
    close() { db.close() },
  }
}

function sameActivation(a,b) {
  return !!(a && b && a.generation && a.releaseId &&
    ['generation','releaseId','model','revision','endpointTag'].every(k => a[k] === b[k]))
}

export async function runWeeklyTick({ ledger, nowMs = Date.now(), readLive, discover, benchmark, enqueue, benchmarkCapNanos, activeEmbedding = null }) {
  // No periodic PAID run until a recurring cap is configured; never borrow a manual experiment's cap.
  if (!pos(benchmarkCapNanos) || benchmarkCapNanos > DEFAULT_WEEK_CAP_NANOS)
    return { state:'blocked', reason:'recurring-budget-not-enabled' }
  const week = recifeWeek(nowMs)
  if (ledger.inspect(week)) return { state:'skip', reason:'week-already-claimed' }
  const before = await readLive()
  if (!sameActivation(before,before)) return {state:'blocked',reason:'active-identity-unavailable'}
  const plan = await discover(before, benchmarkCapNanos)
  if (plan?.status !== 'benchmark-admitted' || plan.challengers?.length !== 1) {
    return { state:'keep', reason:plan?.status ?? 'discovery-unverified' }
  }
  const fingerprint=digest([SUITE,before.releaseId,plan.baseline,plan.challengers[0],activeEmbedding])
  if (ledger.observedFingerprint?.(fingerprint,nowMs-28*86400_000)) return {state:'keep',reason:'unchanged-pair-measured-recently',fingerprint}
  if (!ledger.claim(week,nowMs)) return {state:'skip', reason:'week-already-claimed'}
  const close = output => { const result={...output,fingerprint}; ledger.finish(week,result); return result }
  try {
    const evidence = await benchmark({plan,live:before,capNanos:benchmarkCapNanos})
    if (evidence?.status !== 'complete') return close({state:'keep',reason:'benchmark-incomplete',
      benchmark: { status:evidence?.status, billedNanos:evidence?.billedNanos ?? null, failure:evidence?.failure ?? null }})
    const after = await readLive()
    if (!sameActivation(before,after)) return close({state:'keep',reason:'active-generation-changed'})
    const intent = decide({plan,evidence,live:after,nowMs:Math.max(nowMs,evidence.measuredAtMs)})
    if (intent.action !== 'request-safe-maintenance') return close({state:'keep',reason:intent.reason,measured:true,billedNanos:evidence.billedNanos,baseline:intent.baseline??null,contenders:intent.contenders??[]})
    if (!ledger.prepare(week,intent)) return close({state:'uncertain',reason:'benchmark-intent-not-stored'})
    const receipt = await enqueue(intent)
    if (!receipt || receipt.intentId !== intent.idempotencyKey || !/^[0-9a-f]{32}$/.test(receipt.requestId))
      return close({state:'uncertain',reason:'queue-receipt-not-verified',intentId:intent.idempotencyKey})
    return close({state:'queued',reason:'awaiting-verified-activation',measured:true,intentId:intent.idempotencyKey,
      requestId:receipt.requestId, desired:intent.desired, baseline:intent.baseline, winner:intent.winner, billedNanos:evidence.billedNanos})
  } catch {
    return close({state:'uncertain',reason:'claimed-run-interrupted-no-automatic-replay'})
  }
}


import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir as tempDir } from 'node:os'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

function readUtf8(path) {
  return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(readFileSync(path)))
}
async function fetchZdr(fetchImpl = fetch) {
  const res=await fetchImpl(API+'/endpoints/zdr',{method:'GET',redirect:'error',
    signal:AbortSignal.timeout(10_000),headers:{Accept:'application/json'}})
  if(!res.ok) throw Error('catalog-rejected')
  const payload=await res.json()
  if(!Array.isArray(payload.data)) throw Error('catalog-schema')
  return payload.data
}

function readModelFromLoopback() {
  return new Promise((resolve,reject)=>{
    const req=httpRequest({host:'127.0.0.1',port:18863,path:'/api/model',method:'GET',
      timeout:3500,headers:{Host:'psikchat.localhost',Accept:'application/json'}},res=>{
      let size=0
      const chunks=[]
      res.on('data',chunk=>{size+=chunk.length;if(size>16384){req.destroy(Error('model-endpoint-size'))}else chunks.push(chunk)})
      res.on('error',reject)
      res.on('end',()=>{
        if(res.statusCode!==200)return reject(Error('model-endpoint-status'))
        try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch(e){reject(e)}
      })
    })
    req.on('timeout',()=>req.destroy(Error('model-endpoint-timeout')))
    req.on('error',reject)
    req.end()
  })
}

export async function verifyWeeklyKey(apiKey, capNanos, fetchImpl = fetch) {
  if(!apiKey || !pos(capNanos) || capNanos>DEFAULT_WEEK_CAP_NANOS) return false
  const res=await fetchImpl(API+'/key',{method:'GET',redirect:'error',signal:AbortSignal.timeout(10_000),
    headers:{Accept:'application/json',Authorization:'Bearer '+apiKey}})
  if(!res.ok)return false
  const {data}=await res.json()
  return !!data && data.limit_reset==='weekly' && typeof data.limit==='number' &&
    data.limit>0 && Math.ceil(data.limit*USD)<=capNanos &&
    Number.isFinite(data.limit_remaining) && data.limit_remaining>0 &&
    data.include_byok_in_limit===true
}

async function scheduledTick(policy) {
  const capNanos=policy.benchmarkCapNanos
  const apiKey=process.env.PSYKCHAT_WEEKLY_OPENROUTER_API_KEY
  if(!process.env.LOCALAPPDATA) return {state:'blocked',reason:'local-profile-unconfigured'}
  const statePath=join(process.env.LOCALAPPDATA,'PsykChat','model-ranking')
  const activePath=join(process.env.LOCALAPPDATA,'PsykChat','maintenance','active.json')
  // Inherit the current user's private profile ACL. Provisioner should verify it.
  mkdirSync(statePath,{recursive:true})
  const ledger=openWeeklyLedger(join(statePath,'weekly.sqlite'))
  try {
    const catalog=await fetchZdr()
    const readLive=async ()=>{
      const a=readUtf8(activePath), descriptor=await readModelFromLoopback(), b=readUtf8(activePath)
      if(a.generation!==b.generation||a.release_id!==b.release_id||
        !Array.isArray(descriptor.providers)||descriptor.providers.length!==1||
        !/^[0-9a-f]{32}$/.test(a.generation)||!/^[0-9a-f]{32}$/.test(a.release_id))return null
      const row=catalog.find(r=>r.model_id===descriptor.model&&r.tag===descriptor.providers[0])
      if(!row)return null
      const route=quote(row,policy.approvedProviderTags??[])
      if(!route)return null
      return {generation:a.generation,releaseId:a.release_id,model:route.model,revision:route.revision,endpointTag:route.endpointTag}
    }

    let observed=null
    try { observed=await readLive() } catch {}
    const discovery=observed ? shortlist(catalog,{incumbent:observed,approvedProviderTags:policy.approvedProviderTags,
      capNanos:DEFAULT_WEEK_CAP_NANOS,take:1}) : {status:'active-route-unverified',baseline:null,challengers:[]}
    const report={week:recifeWeek(),at:new Date().toISOString(),discovery,
      benchmarkAuthoritative:false}
    ledger.discovered(report.week,report)
    if(!observed)return {state:'discovery-only',reason:'active-route-unverified',...report}
    if(!pos(capNanos)||capNanos>DEFAULT_WEEK_CAP_NANOS||!apiKey)
      return {state:'discovery-only',reason:'dedicated-recurring-key-or-budget-not-configured',...report}
    if(!await verifyWeeklyKey(apiKey,capNanos))
      return {state:'discovery-only',reason:'dedicated-weekly-key-limit-not-verified',...report}
    if(!isAbsolute(policy.pythonExecutable??'')||!hasRoute(policy.embedding,true))
      return {state:'discovery-only',reason:'benchmark-runtime-or-shared-embedding-unconfigured',...report}

    return await runWeeklyTick({
      ledger, benchmarkCapNanos:capNanos, readLive, activeEmbedding:policy.embedding,
      discover:(live,cap)=>shortlist(catalog,{incumbent:live,approvedProviderTags:policy.approvedProviderTags,
        capNanos:cap,take:1}),
      benchmark:options=>pairedBenchmark({...options,embedding:policy.embedding,apiKey}),
      enqueue:intent=>{
        const work=mkdtempSync(join(tempDir(),'psykchat-weekly-intent-'))
        const input=join(work,'intent.json')
        try {
          writeFileSync(input,JSON.stringify(intent),{encoding:'utf8',flag:'wx'})
          const argv=['-B',fileURLToPath(new URL('./safe-maintenance-local-runtime.py',import.meta.url)),'stage-weekly',input]
          const output=execFileSync(policy.pythonExecutable,argv,{encoding:'utf8',timeout:50000,windowsHide:true,
            env:{...process.env,PSYKCHAT_WEEKLY_OPENROUTER_API_KEY:''}})
          return JSON.parse(output)
        } finally {rmSync(work,{recursive:true,force:true})}
      },
    })
  } finally {ledger.close()}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2)
  try {
    if(args.length===1 && !args[0].startsWith('--')) {
      console.log(JSON.stringify(await publicPlan(readUtf8(args[0])),null,2))
    } else if(args.length===2 && args[0]==='--tick') {
      console.log(JSON.stringify(await scheduledTick(readUtf8(args[1])),null,2))
    } else {
      console.error('Usage: node scripts/weekly-model-ranking.mjs [--tick] <local-policy.json>')
      process.exitCode=2
    }
  } catch {
    console.error('Weekly model ranking stopped: configuration or authoritative service unverified.')
    process.exitCode=1
  }
}
