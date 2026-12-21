import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test from 'node:test'
import {createServer} from 'vite'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'

const advice='Que tarefa devo fazer primeiro nesta semana?'
const when='2026-12-15'
const title='Revisar a edição'
const report=()=>({version:1,window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},
 observation:{mode:'scheduled',checked_at:'2026-12-20T10:42:42-03:00'},sources:{focus:{status:'unavailable'},work_timer:{status:'unavailable'},
 pyxis:{status:'observed',completed_tasks_in_window:{count:0,references:[]},current_goals:{count:0},
 currently_open_overdue_tasks_due_in_window:{count:1,invalid_records:0,as_of_recife_date:'2026-12-20',references:[{task_id:1,due_date:when,url:'http://pyxis.localhost/?tarefa=1'}]}}}})
const require=createRequire(import.meta.url)
const {chromium}=(()=>{try{return require('playwright')}catch{return require(join(process.env.APPDATA,'npm','node_modules','playwright'))}})()

test('voluntary intervention: a real chat, private HTTP and durable SQLite across reload', {timeout:120000},async()=>{
 const root=process.cwd(), evidenceRoot=join(root,'data')
 mkdirSync(evidenceRoot,{recursive:true})
 const dir=mkdtempSync(join(evidenceRoot,'intervention-integrated-')),dbPath=join(dir,'synthetic.sqlite')
 const providerCalls=[]
 let api,web,browser
 try{
   api=await createPsykChatRuntime({dbPath,collectAudit:async()=>report(),taskContext:async()=>[{task_id:1,title,due_date:when,importance:8}],
      llmClient:{async embed(){throw Error('unexpected embed')},async generateText(_messages,opts){assert.equal(opts.task,'weekly_judgment');providerCalls.push(opts.task);return '{"assessment":"","action":"define_done","pick":1}'}}})
   await new Promise(resolve=>api.server.listen(0,'127.0.0.1',resolve))
   const backend='http://127.0.0.1:'+api.server.address().port
   let dropPath=null, upstreamReceipt=null;const privateProxy=[]
   process.env.VITE_API_BASE_URL='/'
   web=await createServer({root,cacheDir:join(dir,'vite'),logLevel:'error',server:{host:'127.0.0.1',port:0,strictPort:true,hmr:false,open:false,proxy:{'/api':{target:backend,changeOrigin:false,selfHandleResponse:true,configure(proxy){proxy.on('proxyRes',(upstream,req,res)=>{
      if(req.url.includes('mentor-intervention'))privateProxy.push({method:req.method,url:req.url,status:upstream.statusCode,expected:dropPath})
      if(req.method==='POST'&&req.url===dropPath){
        dropPath=null;upstreamReceipt=upstream.statusCode;upstream.resume();res.writeHead(502,{"Content-Type":"application/json"}).end("{}");return
      }
      res.writeHead(upstream.statusCode,upstream.headers);upstream.pipe(res)
    })}}}}})
   await web.listen()
   const origin='http://127.0.0.1:'+web.httpServer.address().port
   const post=async (route,body)=>{const r=await fetch(backend+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});assert.equal(r.status,200);return r.json()}
   const chatA=(await post('/api/chats',{title:'Cenário A'})).chat.id, chatB=(await post('/api/chats',{title:'Cenário B'})).chat.id
   const msg=async id=>(await post('/api/chats/'+id+'/messages',{text:advice})).assistantMessage.id
   const a=await msg(chatA), newer=await msg(chatA), other=await msg(chatB)
   const expectedModel=providerCalls.length
   const inspect=f=>{const db=new DatabaseSync(dbPath,{readOnly:true});try{return f(db)}finally{db.close()}}
   const row=id=>inspect(db=>db.prepare('SELECT state, revision, plan_json, feedback FROM mentor_interventions WHERE id=?').get(id))
   const privateCount=()=>inspect(db=>db.prepare('SELECT count(*) AS n FROM mentor_intervention_receipts').get().n)
   const seen=[],outside=[],errors=[]
   browser=await chromium.launch({headless:true})
   const ctx=await browser.newContext({viewport:{width:1366,height:800}})
   await ctx.route('**/*',async r=>{if(r.request().url().startsWith(origin+'/'))return r.continue();outside.push(r.request().url());return r.abort()})
   const page=await ctx.newPage()
   page.setDefaultTimeout(9000)
   page.on('pageerror',e=>errors.push(e.message))
   page.on('request',r=>{if(r.url().includes('/mentor-intervention'))seen.push({path:new URL(r.url()).pathname,method:r.method(),body:r.method()==='POST'?r.postDataJSON():null})})
   const scope=id=>page.locator('[data-intervention-turn="'+id+'"]')
   const button=(id,label)=>scope(id).getByRole('button',{name:label,exact:true})
   const open=id=>button(id,'Teste da semana').click()
   const state=async(id,expected)=>{await scope(id).getByText(expected,{exact:true}).waitFor()}
   await page.goto(origin+'/conversa/'+chatA)
   await button(a,'Teste da semana').waitFor()
   assert.equal(seen.length,0);assert.equal(privateCount(),0)
   await open(a)
   await state(a,'Um teste opcional do Mentor')
   assert.equal(privateCount(),0);assert.equal(await button(a,'Aprovar').count(),1)
   await scope(a).screenshot({path:join(dir,'proposta-desktop.png')})
   // Drop the first response only after the same-origin server has committed.
   dropPath='/api/chats/'+chatA+'/messages/'+a+'/mentor-intervention'
   await button(a,'Aprovar').click()
   try {await scope(a).getByText(/Não consegui confirmar/).first().waitFor()}catch(e){throw Error(JSON.stringify({phase:'receipt lost',privateProxy,text:await scope(a).innerText(),seen,row:row(a)}),{cause:e})}
   assert.equal(upstreamReceipt,200);assert.equal(row(a).state,'accepted');assert.equal(privateCount(),1)
   await button(a,'Aprovar').click()
   await state(a,'Você combinou testar esta ação.')
   const first=seen.filter(x=>x.method==='POST')
   assert.equal(first.length,2);assert.deepEqual(first[0].body,first[1].body)
   assert.equal(first[0].body.type,'accept_plan');assert.equal(first[0].body.expectedRevision,0);assert.equal(privateCount(),1)
   assert.deepEqual(Object.keys(JSON.parse(row(a).plan_json)),['action'])
   const networkBeforeReload=seen.length
   await page.reload();await button(a,'Teste da semana').waitFor()
   assert.equal(seen.length,networkBeforeReload)
   await open(a);await state(a,'Você combinou testar esta ação.')
   await button(a,'Já tentei').click();await state(a,'Você registrou que tentou.')
   await button(a,'Sem retorno').click();await state(a,'Ainda não sabemos o resultado.')
   assert.equal(row(a).feedback,null)
   await scope(a).getByRole('textbox',{name:'O que você observou?'}).fill('Funcionou nesta manhã.')
   await button(a,'Registrar resultado').click();await state(a,'Funcionou nesta manhã.')
   assert.equal(row(a).feedback,'Funcionou nesta manhã.')
   await open(newer);await button(newer,'Modificar').click()
   const changed='Rever edição: café e\u0301, 测试 🎬'
   await scope(newer).getByRole('textbox',{name:'Proposta',exact:true}).fill(changed)
   await button(newer,'Salvar alterações').click()
   await scope(newer).getByText(/ainda não foi aprovado|ainda não combinou/i).first().waitFor()
   assert.equal(row(newer).state,'proposed');assert.deepEqual(JSON.parse(row(newer).plan_json),{action:changed})
   await button(newer,'Aprovar').evaluate(el=>{el.click();el.click()})
   await state(newer,'Você combinou testar esta ação.');assert.equal(row(newer).revision,2)
   await page.goto(origin+'/conversa/'+chatB);await button(other,'Teste da semana').waitFor()
   assert.equal(await scope(a).count(),0);assert.equal(row(other),undefined)
   await open(other);await button(other,'Dispensar').click();assert.equal(row(other),undefined)
   await page.setViewportSize({width:390,height:760})
   await page.goto(origin+'/conversa/'+chatA);await open(a);await state(a,'Funcionou nesta manhã.')
   const card=scope(a)
   assert(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
   await card.screenshot({path:join(dir,'retorno-mobile.png')})
   await button(a,'Apagar registro').click();await button(a,'Cancelar').click();assert.equal(row(a).state,'feedback_recorded')
   await button(a,'Apagar registro').click();await button(a,'Confirmar exclusão do registro').click();await state(a,'Registro apagado.')
   assert.deepEqual({...row(a)},{state:'erased',revision:5,plan_json:null,feedback:null})
   await page.reload();await open(a);await state(a,'Não há um teste disponível nesta resposta.');assert.equal(await button(a,'Aprovar').count(),0)
   const publicState=await (await fetch(backend+'/api/state')).text();assert(!publicState.includes(changed)&&!publicState.includes('Funcionou nesta manhã.'))
   assert.equal(providerCalls.length,expectedModel);assert.deepEqual(outside,[]);assert.deepEqual(errors,[])
   writeFileSync(join(dir,'evidence.json'),JSON.stringify({environment:'isolated Windows browser + Vite + real HTTP + disposable SQLite',confirmed:['no private reads on mount/reload','no automatic writes','lost receipt retry same command/one effect','accept_plan rev0','accept != attempt','no feedback != failure','historical turn','scope per chat','modify then accept','explicit erase','public state clean'],totalObservedPrivateRequests:seen.length,externalRequests:outside.length,realModelCalls:0},null,2),'utf8')
   console.log('Evidence:',dir)
 }finally{await browser?.close();await web?.close();if(api){await new Promise(resolve=>api.server.close(resolve));api.runtimeDb.close()}}
})
