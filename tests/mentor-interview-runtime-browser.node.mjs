import assert from 'node:assert/strict'
import { createReadStream, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'
import { readPersonalProfile, readWeeklyMentorPreferences } from '../server/personalProfile.mjs'

const bind = server => new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', () => resolve(server.address().port))
})
const close = server => server?.listening ? new Promise(resolve => server.close(resolve)) : Promise.resolve()
const profileAxis = dbPath => readPersonalProfile({ dbPath, historyAxis: 'decision' }).axes.find(axis => axis.id === 'decision')
const fixtureContext = materialRevision => ({
  intent: 'choose_weekly_action', materialRevision, changesNextStep: true,
  usefulWithoutAnswer: 'none', eligibleActions: ['define_done', 'protect_or_reschedule'],
})
const factual = 'Como foi esta semana?'
const advice = 'Que tarefa devo fazer primeiro nesta semana?'
const fixtureTask = { task_id:1, due_date:'2026-12-15', title:'Tarefa sintética de teste', importance:8 }
const audit = () => ({
  version: 1,
  window: { from_inclusive: '2026-12-13T00:00:00-03:00', to_exclusive: '2026-12-20T00:00:00-03:00', zone: 'America/Recife' },
  observation: { mode: 'scheduled', checked_at: '2026-12-20T10:42:42-03:00' },
  sources: {
    focus: { status: 'observed', history_totals_ms: { earn: 3600000, neutral: 60000, spend: 60000 } },
    work_timer: { status: 'observed', confirmed_seconds: 60, closed_interval_count: 1 },
    pyxis: { status: 'observed', completed_tasks_in_window: { count: 0, references: [] },
      currently_open_overdue_tasks_due_in_window: { count: 1, invalid_records:0, as_of_recife_date:'2026-12-20',
        references: [{task_id:fixtureTask.task_id,due_date:fixtureTask.due_date,url:'http://pyxis.localhost/?tarefa=1'}] }, current_goals: { count: 1 } },
  },
})
const readRoute = chatId => '/api/chats/'+chatId+'/mentor-interview'
const decisionRoute = ({ chatId, turnId }) => '/api/chats/'+chatId+'/messages/'+turnId+'/mentor-interview'
const surface = { 'X-PsykChat-Surface': 'mentor-interview' }
const mime = { '.html': 'text/html;charset=UTF-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }

function proxyFor(apiPort, dist) {
  return createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname.startsWith('/api/')) {
      const upstream = request({ hostname: '127.0.0.1', port: apiPort, path: req.url, method: req.method, headers: req.headers }, reply => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.pipe(res)
      })
      upstream.on('error', () => res.writeHead(502).end())
      return req.pipe(upstream)
    }
    const relative = /^\/conversa(?:\/[^/]+)?\/?$/.test(pathname) || pathname === '/' ? 'index.html' : '.'+pathname
    const file = path.resolve(dist, relative)
    if (!file.startsWith(dist+path.sep) || !existsSync(file)) return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] ?? 'application/octet-stream' })
    createReadStream(file).pipe(res)
  })
}

test('browser interview decisions use persisted review identity and an explicit choice', { timeout: 45000 }, async t => {
  const root = process.cwd()
  const dist = path.join(root,'dist')
  assert(existsSync(path.join(dist,'index.html')), 'Build same-origin Vite first: VITE_API_BASE_URL=/ npm run build')
  const data = path.join(root,'data')
  mkdirSync(data,{recursive:true})
  const dir = mkdtempSync(path.join(data,'interview-'))
  const dbPath = path.join(dir,'disposable.sqlite')
  const require = createRequire(import.meta.url)
  const { chromium } = (() => {
    try { return require('playwright') }
    catch { return require(path.join(process.env.APPDATA,'npm','node_modules','playwright')) }
  })()
  const inference = { embed: 0, syntheticJudgment: 0 }
  let failSyntheticJudgment=false
  const rt = await createPsykChatRuntime({
    dbPath, collectAudit: async () => audit(), taskContext: async () => [fixtureTask],
    llmClient: {
      async embed() { inference.embed++; throw Error('No inference permitted in this browser test') },
      async generateText(_messages, options) {
        assert.equal(options?.task,'weekly_judgment')
        inference.syntheticJudgment++
        if(failSyntheticJudgment)throw Error('Synthetic offline')
        return JSON.stringify({assessment:'',action:'define_done',pick:1})
      },
    },
  })
  let browser, proxy
  try {
    proxy = proxyFor(await bind(rt.server),dist)
    const origin = 'http://127.0.0.1:'+await bind(proxy)
    const api = async (route, method = 'GET', body, headers = {}) => {
      const response = await fetch(origin+route, {
        method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      })
      return { status: response.status, headers: response.headers, body: await response.json() }
    }
    const ok = async (...args) => {
      const result = await api(...args)
      assert.equal(result.status,200,JSON.stringify(result.body))
      return result.body
    }
    const createReview = async (title, chatId, text=factual) => {
      const id = chatId ?? (await ok('/api/chats','POST',{title})).chat.id
      const turn = (await ok('/api/chats/'+id+'/messages','POST',{text})).assistantMessage
      assert.equal(turn.author,'assistant')
      assert(turn.weeklyAudit)
      return {chatId:id,turnId:turn.id}
    }
    browser = await chromium.launch({headless:true})
    const bc = await browser.newContext({viewport:{width:1366,height:808}})
    const blockedExternal=[]
    const onlyFixture=async route=>{
      const url=route.request().url()
      if(url.startsWith(origin+'/'))return route.continue()
      blockedExternal.push(new URL(url).origin)
      return route.abort()
    }
    await bc.route('**/*',onlyFixture)
    const makePage = async () => {
      const page = await bc.newPage()
      page.on('pageerror', error => errors.push(String(error)))
      return page
    }
    const errors = []
    const a = await makePage()
    const b = await makePage()
    const aFixture = await createReview('Revisao A',null,advice)
    const bFactual = await createReview('Revisao B')
    const heading = page => page.getByRole('heading',{name:'Pergunta opcional do Mentor'})
    const question = page => page.getByRole('radio',{name:'Decidir o menor resultado para fechar'})
    const save = page => page.getByRole('button',{name:'Guardar preferência'})
    const goto = (page, fixture) => page.goto(origin+'/conversa/'+fixture.chatId)
    const readInterview = fixture => a.evaluate(async ({ route, headers }) => {
      const response = await fetch(route,{headers})
      return {status:response.status,cache:response.headers.get('cache-control'),body:await response.json()}
    },{route:readRoute(fixture.chatId),headers:surface})
    const readState = async fixture => {
      const result = await readInterview(fixture)
      assert.equal(result.status,200,JSON.stringify(result.body))
      return result.body
    }
    const waitRead = (page, fixture) => page.waitForResponse(x =>
      x.url()===origin+readRoute(fixture.chatId)&&x.request().method()==='GET')
    const waitDecision = (page, fixture) => page.waitForResponse(x =>
      x.url()===origin+decisionRoute(fixture)&&x.request().method()==='POST')
    await goto(a,aFixture)
    await a.getByRole('heading',{name:advice,exact:true}).waitFor()
    assert.equal(await heading(a).count(),0)
    if (typeof rt.runtimeDb.issueMentorInterview !== 'function') {
      assert.deepEqual(inference,{embed:0,syntheticJudgment:1})
      assert.deepEqual(errors,[])
      if (process.env.PSYKCHAT_INTERVIEW_REQUIRE_BACKEND === '1') assert.fail('Missing candidate server interview entry point')
      t.skip('Harness, Chromium and real SQLite/HTTP verified; candidate interview backend not yet integrated')
      return
    }
    const issue = async (fixture, revision) => {
      return rt.runtimeDb.issueMentorInterview(fixture.chatId,fixture.turnId,{
        ...fixtureContext(revision), turnId:fixture.turnId,
      })
    }
    const before = profileAxis(dbPath)
    assert.equal((await issue(bFactual,'action:factual-control')).status,'not_eligible')
    assert.deepEqual(inference,{embed:0,syntheticJudgment:1})
    await issue(aFixture,'action:fixture-a')
    const aOpen = await readState(aFixture)
    assert.equal(aOpen.status,'open',JSON.stringify(aOpen))
    assert.equal(aOpen.offer.turnId,aFixture.turnId)
    assert.notEqual((await readState(bFactual)).status,'open')
    const privacy = await readInterview(aFixture)
    assert.match(privacy.cache ?? '',/no-store/i)
    const state = await ok('/api/state')
    assert(!JSON.stringify(state).includes(aOpen.offer.id))
    assert(!JSON.stringify(state).includes('action:fixture-a'))
    await Promise.all([waitRead(a,aFixture),a.reload()])
    await heading(a).waitFor()
    await goto(b,bFactual)
    await b.getByRole('heading',{name:factual,exact:true}).waitFor()
    assert.equal(await heading(b).count(),0)
    assert.equal(await save(a).isDisabled(),true)
    const skip = a.getByRole('button',{name:'Pular',exact:true})
    const geometry = await a.locator('[data-mentor-interview-entry]').evaluate(card => {
      const viewport = card.closest('.messages').getBoundingClientRect()
      const buttons = [...card.querySelectorAll('button')].map(button => button.getBoundingClientRect())
      return { count:buttons.length, inView:buttons.every(({top,bottom,left,right}) =>
        top >= Math.max(0,viewport.top)-1 && bottom <= Math.min(innerHeight,viewport.bottom)+1 &&
        left >= 0 && right <= innerWidth) }
    })
    assert.deepEqual(geometry,{count:2,inView:true})
    await a.screenshot({path:path.join(dir,'pergunta-mentor-orientacao-sintetica.png'),animations:'disabled'})
    const beforeSkipCalls = inference.syntheticJudgment
    await question(a).check()
    assert.deepEqual(profileAxis(dbPath),before)
    const [skipped] = await Promise.all([waitDecision(a,aFixture),skip.click()])
    assert.equal(skipped.status(),200)
    assert.equal(skipped.request().headers()['x-psykchat-surface'],'mentor-interview')
    assert.deepEqual(skipped.request().postDataJSON(),{action:'skip',offerId:aOpen.offer.id})
    await a.getByRole('status').filter({hasText:'Pergunta pulada.'}).waitFor()
    const retry = await a.evaluate(async ({route,headers,body}) => {
      const response = await fetch(route,{method:'POST',headers:{...headers,'Content-Type':'application/json'},
        body:JSON.stringify(body)})
      return {status:response.status,body:await response.json()}
    },{route:decisionRoute(aFixture),headers:surface,body:skipped.request().postDataJSON()})
    assert.equal(retry.status,200)
    assert.equal(retry.body.status,'skipped')
    assert.equal(retry.body.duplicate,true)
    assert.deepEqual(profileAxis(dbPath),before)
    assert.deepEqual(readWeeklyMentorPreferences({dbPath}),[])
    await Promise.all([waitRead(a,aFixture),a.reload()])
    await heading(a).waitFor({state:'hidden'})
    assert.notEqual((await readState(aFixture)).status,'open')
    assert.equal(inference.syntheticJudgment,beforeSkipCalls)
    const nextA = await createReview(null,aFixture.chatId,advice)
    await issue(nextA,'action:fixture-a')
    assert.notEqual((await readState(nextA)).status,'open')

    const bFixture = await createReview(null,bFactual.chatId,advice)
    await issue(bFixture,'action:fixture-b')
    const bOpen = await readState(bFixture)
    assert.equal(bOpen.status,'open',JSON.stringify(bOpen))
    assert.equal(bOpen.offer.turnId,bFixture.turnId)
    await Promise.all([waitRead(b,bFixture),b.reload()])
    await heading(b).waitFor()
    await goto(a,bFixture)
    await heading(a).waitFor()
    await question(a).check()
    await b.getByRole('radio',{name:'Proteger ou remarcar a entrega'}).check()
    const beforeSaveCalls = inference.syntheticJudgment
    assert.deepEqual(profileAxis(dbPath),before)
    const [saved] = await Promise.all([waitDecision(a,bFixture),save(a).click()])
    assert.equal(saved.status(),200)
    assert.deepEqual(saved.request().postDataJSON(),{action:'remember',offerId:bOpen.offer.id,choice:'define_done'})
    await a.getByRole('status').filter({hasText:'Preferência guardada.'}).waitFor()
    const after = profileAxis(dbPath)
    assert.equal(after.revision,before.revision+1)
    assert.equal(readWeeklyMentorPreferences({dbPath})[0]?.value,'define_done')
    const [stale] = await Promise.all([waitDecision(b,bFixture),save(b).click()])
    assert.equal(stale.status(),409)
    assert.deepEqual(profileAxis(dbPath),after)
    await Promise.all([waitRead(b,bFixture),b.reload()])
    await heading(b).waitFor({state:'hidden'})
    assert.notEqual((await readState(bFactual)).status,'open')
    assert.deepEqual((await ok('/api/state')).memories,[])
    assert.equal(inference.syntheticJudgment,beforeSaveCalls)
    assert.deepEqual(inference,{embed:0,syntheticJudgment:3})

    const set=await ok('/api/personal-profile','PATCH',{axis:'decision',action:'correct',expectedRevision:after.revision,
      weeklyTaskAction:'protect_or_reschedule'},{Origin:origin,'Sec-Fetch-Site':'same-origin'})
    const mobile=await browser.newContext({viewport:{width:390,height:844},colorScheme:'dark'})
    await mobile.route('**/*',onlyFixture)
    const c=await mobile.newPage()
    c.on('pageerror',error=>errors.push(String(error)))
    const correctionButton=()=>c.getByRole('button',{name:'Ajustar preferência',exact:true})
    const correctionHeading=()=>c.getByRole('heading',{name:'Ajustar preferência da revisão',exact:true})
    const recap=await createReview('Resumo sem controle',null,factual)
    await Promise.all([waitRead(c,recap),goto(c,recap)])
    assert.deepEqual(await readState(recap),{status:'none'})
    assert.equal(await correctionButton().count(),0)
    failSyntheticJudgment=true
    const fallback=await createReview('Contingência sem controle',null,advice)
    failSyntheticJudgment=false
    await Promise.all([waitRead(c,fallback),goto(c,fallback)])
    assert.deepEqual(await readState(fallback),{status:'none'})
    assert.equal(await correctionButton().count(),0)

    const adjust=await createReview('Decisão que usou a preferência',null,advice)
    const correctionPosts=[]
    c.on('request',request=>{
      if(request.url()===origin+decisionRoute(adjust)&&request.method()==='POST')
        correctionPosts.push(request.postDataJSON())
    })
    await Promise.all([waitRead(c,adjust),goto(c,adjust)])
    await correctionButton().waitFor()
    assert.equal(await correctionHeading().count(),0)
    assert.equal(await heading(c).count(),0)
    assert.deepEqual(correctionPosts,[])
    const countsBeforeCorrection=inference.syntheticJudgment
    await correctionButton().focus()
    const [openCorrection]=await Promise.all([waitDecision(c,adjust),correctionButton().press('Enter')])
    assert.equal(openCorrection.status(),200)
    const opened=(await openCorrection.json()).offer
    assert.equal(opened.presentation,'correction')
    await correctionHeading().waitFor()
    assert.equal(await correctionHeading().evaluate(node=>document.activeElement===node),true)
    assert.equal(profileAxis(dbPath).revision,set.axis.revision)
    await Promise.all([waitRead(c,adjust),c.reload()])
    await correctionHeading().waitFor()
    assert.equal(await save(c).isDisabled(),true)
    const otherTab=await mobile.newPage()
    otherTab.on('pageerror',error=>errors.push(String(error)))
    await Promise.all([waitRead(otherTab,adjust),goto(otherTab,adjust)])
    const otherHeading=otherTab.getByRole('heading',{name:'Ajustar preferência da revisão',exact:true})
    const expired=page=>page.getByRole('status').filter({hasText:'Esta opção não está mais disponível nesta revisão.'})
    await otherHeading.waitFor()
    await otherTab.getByRole('radio',{name:'Proteger ou remarcar a entrega'}).check()
    const draft=otherTab.getByRole('textbox',{name:'Mensagem',exact:true})
    const typed='Rascunho sintético não enviado'
    await draft.fill(typed)
    assert.equal(await c.locator('[data-mentor-interview-entry]').evaluate(card=>{
      const rect=card.getBoundingClientRect()
      return rect.left>=0&&rect.right<=innerWidth+1
    }),true)
    await c.screenshot({path:path.join(dir,'ajustar-preferencia-mobile-sintetica.png'),animations:'disabled'})
    await question(c).check()
    const [approved]=await Promise.all([waitDecision(c,adjust),save(c).click()])
    assert.equal(approved.status(),200)
    assert.deepEqual(correctionPosts,[{action:'open_correction'},{action:'remember',offerId:opened.id,choice:'define_done'}])
    await c.getByRole('status').filter({hasText:'Preferência guardada.'}).waitFor()
    assert.equal(readWeeklyMentorPreferences({dbPath})[0]?.value,'define_done')
    assert.equal(readWeeklyMentorPreferences({dbPath})[0]?.source,'corrected')
    const savedRevision=profileAxis(dbPath)
    const [outdated]=await Promise.all([waitDecision(otherTab,adjust),save(otherTab).click()])
    assert.equal(outdated.status(),409)
    await expired(otherTab).waitFor()
    assert.equal(await save(otherTab).count(),0)
    assert.equal(await otherHeading.count(),0)
    assert.equal(await draft.inputValue(),typed)
    assert.deepEqual(profileAxis(dbPath),savedRevision)
    await Promise.all([waitRead(otherTab,adjust),otherTab.reload()])
    assert.equal(await save(otherTab).count(),0)
    assert.equal(await otherHeading.count(),0)
    await Promise.all([waitRead(c,adjust),c.reload()])
    assert.deepEqual(await readState(adjust),{status:'saved'})
    assert.equal(await correctionButton().count(),0)
    assert.equal(await correctionHeading().count(),0)
    assert(!JSON.stringify(await ok('/api/state')).includes(opened.id))
    assert.equal(inference.syntheticJudgment,countsBeforeCorrection)
    assert.deepEqual(inference,{embed:0,syntheticJudgment:5})

    // A CTA shown in another tab before a rival action expires too. The
    // genuine server is the source of 409; no synthetic HTTP errors here.
    // The fixture picks define_done, so set the contrary typed preference
    // before producing the real eligible weekly advice.
    await ok('/api/personal-profile','PATCH',{axis:'decision',action:'correct',expectedRevision:savedRevision.revision,
      weeklyTaskAction:'protect_or_reschedule'},{Origin:origin,'Sec-Fetch-Site':'same-origin'})
    const pending=await createReview('Correção com CTA aguardando',null,advice)
    await Promise.all([waitRead(c,pending),goto(c,pending)])
    await correctionButton().waitFor()
    await Promise.all([waitRead(otherTab,pending),goto(otherTab,pending)])
    const delayed=otherTab.getByRole('button',{name:'Ajustar preferência',exact:true})
    await delayed.waitFor()
    await Promise.all([waitDecision(c,pending),correctionButton().click()])
    const [pendingSkip]=await Promise.all([waitDecision(c,pending),c.getByRole('button',{name:'Pular',exact:true}).click()])
    assert.equal(pendingSkip.status(),200)
    const pendingDecision=await readState(pending)
    assert.equal(pendingDecision.status,'skipped')
    const [expiredCTA]=await Promise.all([waitDecision(otherTab,pending),delayed.click()])
    assert.equal(expiredCTA.status(),409)
    await expired(otherTab).waitFor()
    assert.equal(await delayed.count(),0)
    assert.equal(await save(otherTab).count(),0)
    assert.equal(readWeeklyMentorPreferences({dbPath})[0]?.value,'protect_or_reschedule')
    assert.deepEqual(blockedExternal,[])
    assert.deepEqual(errors,[])
    const proof = {head:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      chromium:browser.version(), isolatedSQLite:true, runtimeApi:true, explicitSave:true,
      twoConversations:true, f5Skip:true, skipRetryIdempotent:true, staleConcurrentStatus:stale.status(), paidInference:0,
      factualControl:'not_eligible', visibleActionButtons:geometry.inView,
      correctionF5:true, keyboardCorrection:true, correctionPosts:correctionPosts.length,
      correctionNarrowViewport:390, correctionStaleDraftPreserved:true, correctionStaleEntryRemoved:true, externalRequests:blockedExternal.length,
      syntheticSetupJudgments:inference.syntheticJudgment, decisionJudgments:0}
    writeFileSync(path.join(dir,'evidence.json'),JSON.stringify(proof,null,2))
    t.diagnostic(JSON.stringify({...proof,artifacts:dir}))
  } finally {
    await browser?.close()
    await close(proxy)
    await close(rt.server)
    rt.runtimeDb.close()
  }
})
