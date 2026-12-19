import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
const require=createRequire(import.meta.url)
const root=process.cwd()
const routesOnly=process.argv.includes('--routes-only')
const {chromium}=(()=>{try{return require('playwright')}catch{return require(path.join(process.env.APPDATA,'npm','node_modules','playwright'))}})()
const optionalStudio=process.env.UI_BENCHMARK_STUDIO_ROOT
const inspector=optionalStudio?require(path.join(optionalStudio,'external-ui.cjs')):null
const artifacts=fs.mkdtempSync(path.join(root,'data','approved-visual-'))
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port))})
const tmp=http.createServer()
const apiPort=await listen(tmp)
await new Promise(r=>tmp.close(r))
const seed={chats:[{id:1,title:'Revisão de teste',created_at:'2026-12-19',updated_at:'2026-12-19',history_chat_json:'[]',messages:[],pinned:0}],memories:[]}
const api=spawn(process.execPath,[path.join(root,'tests','sqliteTestServer.mjs')],{env:{...process.env,PORT:String(apiPort),TEST_DB_PATH:path.join(artifacts,'fixture.sqlite'),TEST_SEED_DATA_JSON:JSON.stringify(seed)},stdio:['ignore','ignore','pipe']})
let apiError=''
api.stderr.on('data',b=>{apiError+=String(b)})
const staticServer=http.createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1');const rootDist=path.resolve(root,process.env.PSYKCHAT_TEST_DIST||'dist');const f=path.resolve(rootDist,'.'+(/^\/(?:conversa(?:\/\d+)?|config(?:\/memoria)?)?\/?$/.test(url.pathname)?'/index.html':url.pathname));if(!f.startsWith(rootDist+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.writeHead(404).end();return}const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'}[path.extname(f)]??'application/octet-stream';res.writeHead(200,{'content-type':type});fs.createReadStream(f).pipe(res)})
const uiPort=await listen(staticServer)
const browser=await chromium.launch({headless:true})
try{
 const apiURL='http://127.0.0.1:'+apiPort;let ready=false
 for(let i=0;i<60&&!ready;i++){if(api.exitCode!==null)throw Error(apiError);try{ready=(await fetch(apiURL+'/api/health')).ok}catch{await delay(100)}}
 assert(ready,apiError||'SQLite de teste não respondeu')
 const result=[]
 for(const [width,height,theme] of [[1440,810,'light'],[1366,650,'dark'],[390,700,'dark']]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(6500);const errors=[]
   page.on('pageerror',e=>errors.push(String(e)))
   await page.route(url=>url.pathname.startsWith('/api/')&&['http://localhost:8787','http://127.0.0.1:'+uiPort].includes(url.origin),async r=>{const res=await r.fetch({url:apiURL+new URL(r.request().url()).pathname+new URL(r.request().url()).search});await r.fulfill({response:res})})
   await page.goto('http://127.0.0.1:'+uiPort)
   const draft=page.getByRole('textbox',{name:'Mensagem',exact:true});await page.waitForFunction(()=>!document.querySelector('[aria-label=Mensagem]').disabled)
   await draft.fill('Rascunho com acentuação')
   if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
   if(theme==='dark')await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
   await page.getByRole('button',{name:'Você',exact:true}).click()
   await page.getByRole('button',{name:'Configurações',exact:true}).click()
   await page.getByRole('heading',{name:'Configurações'}).waitFor();assert.equal(new URL(page.url()).pathname,'/config')
   const bounds=()=>page.locator('.design-settings').evaluate(e=>{const t=e.getBoundingClientRect();const nav=e.querySelector('nav').getBoundingClientRect();return [t.x,t.width,nav.x,nav.y]})
   const before=await bounds()
   if(width>=821){const fit=await page.locator('.settings-scroller').evaluate(e=>[e.scrollHeight,e.clientHeight,document.querySelector('.design-settings').getBoundingClientRect().bottom]);console.log({width,height,fit});if(fit[0]>fit[1]+1)await page.screenshot({path:path.join(artifacts,'fit-failure-'+width+'.png')});assert(fit[0]<=fit[1]+1,'Configurações cabe em desktop')}
   await page.screenshot({path:path.join(artifacts,'settings-'+width+'-'+theme+'.png')})
   if(inspector){const rep=await inspector.inspectPage(page,{ready:'.design-settings',requireCoverage:false});fs.writeFileSync(path.join(artifacts,'settings-audit-'+width+'.json'),JSON.stringify(rep,null,2));assert.deepEqual(rep.issues,[])}
   await page.getByRole('button',{name:'Memória',exact:true}).click();assert.deepEqual(await bounds(),before);assert.equal(await page.getByRole('searchbox').count(),1);assert.equal(await page.getByRole('table',{name:'Lista de memorias'}).count(),1);assert.equal(await page.locator('.design-memory-entry,.settings-advanced').count(),0)
   await page.screenshot({path:path.join(artifacts,'memory-table-'+width+'-'+theme+'.png')})
   if(inspector){const rep=await inspector.inspectPage(page,{ready:'.settings-memory-table',requireCoverage:false});fs.writeFileSync(path.join(artifacts,'memory-table-audit-'+width+'.json'),JSON.stringify(rep,null,2));assert.deepEqual(rep.issues,[])}
   await page.getByRole('button',{name:'Adicionar memória',exact:true}).click()
   const dialog=page.getByRole('dialog',{name:'Adicionar memória'});await dialog.waitFor()
   assert.equal(await dialog.evaluate(e=>getComputedStyle(e).backgroundColor),theme==='dark'?'rgb(16, 16, 16)':'rgb(250, 247, 239)')
   await page.screenshot({path:path.join(artifacts,'memory-modal-'+width+'-'+theme+'.png')})
   const memo=width===1440?'Registro de interface: café e revisão':width===1366?'Violão guardado na varanda azul':'Bússola indica o norte geográfico'
   await dialog.getByRole('textbox',{name:'Nova memoria'}).fill(memo);await dialog.getByRole('button',{name:'Salvar memória'}).click()
   await dialog.waitFor({state:'hidden'});await page.getByRole('searchbox',{name:'Buscar memoria'}).fill(memo)
   await page.getByRole('table',{name:'Lista de memorias'}).getByRole('cell',{name:memo,exact:true}).waitFor()
   const state=await (await fetch(apiURL+'/api/state')).json();assert(state.memories.some(x=>x.text===memo),'Memory stored in SQLite')
   await page.getByRole('button',{name:'Adicionar memória',exact:true}).click();await dialog.waitFor();await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
   await page.getByRole('button',{name:'Voltar ao chat'}).click()
   assert.equal(await draft.inputValue(),'Rascunho com acentuação')
   if(!routesOnly){
    const priorReplies=await page.locator('.message.assistant').count()
    const streamed=page.waitForResponse(r=>r.url().endsWith('/messages/stream')&&r.status()===200)
    await draft.fill('Quero falar sobre RAG');await page.getByRole('button',{name:'Enviar',exact:true}).click()
    await (await streamed).finished()
    await page.waitForFunction(n=>document.querySelectorAll('.message.assistant').length>n,priorReplies)
    const tools=page.getByRole('button',{name:'O que consultou',exact:true}).last();await tools.waitFor();await tools.click()
    await page.getByRole('dialog',{name:'O que consultou',exact:true}).waitFor();await page.keyboard.press('Escape')
    await page.screenshot({path:path.join(artifacts,'chat-'+width+'-'+theme+'.png')})
    if(inspector){const rep=await inspector.inspectPage(page,{ready:'.chat .message.assistant',requireCoverage:false});fs.writeFileSync(path.join(artifacts,'chat-audit-'+width+'.json'),JSON.stringify(rep,null,2));assert.deepEqual(rep.issues,[])}
   }
   assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
   const distinctTitle='Outra conversa '+width
   const fixtureChat=await fetch(apiURL+'/api/chats',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({title:distinctTitle})})
   assert.equal(fixtureChat.status,200)
   const {chat:secondChat}=await fixtureChat.json()
   assert.equal(secondChat.title,distinctTitle)
   const selectedPath='/conversa/'+secondChat.id
   await page.reload()
   if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
   await page.getByRole('button',{name:distinctTitle,exact:true}).click()
   assert.equal(new URL(page.url()).pathname,selectedPath)
   await page.reload()
   assert.equal(new URL(page.url()).pathname,selectedPath)
   await page.waitForFunction(title=>document.querySelector('.chat-title[aria-current=page]')?.getAttribute('aria-label')===title,distinctTitle)
   if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
   await page.getByRole('button',{name:'Você',exact:true}).click()
   await page.getByRole('button',{name:'Configurações',exact:true}).click()
   await page.reload()
   await page.getByRole('heading',{name:'Perfil'}).waitFor()
   assert.equal(new URL(page.url()).pathname,'/config')
   await page.getByRole('button',{name:'Memória',exact:true}).click()
   assert.equal(new URL(page.url()).pathname,'/config/memoria')
   await page.reload()
   await page.getByRole('table',{name:'Lista de memorias'}).waitFor()
   assert.equal(new URL(page.url()).pathname,'/config/memoria')
   await page.goBack()
   await page.getByRole('heading',{name:'Perfil'}).waitFor()
   await page.goForward()
   await page.getByRole('table',{name:'Lista de memorias'}).waitFor()
   await page.getByRole('button',{name:'Voltar ao chat'}).click()
   assert.equal(new URL(page.url()).pathname,selectedPath)
   assert.deepEqual(errors,[])
   result.push({width,height,theme,sqlite:true,layout:true,sourcesModal:!routesOnly,draftHeld:true,routesAfterReload:true,historyBackForward:true});await page.unrouteAll({behavior:'wait'});await page.close()
 }
 fs.writeFileSync(path.join(artifacts,'result.json'),JSON.stringify(result,null,2))
 console.log(JSON.stringify({artifacts,result},null,2))
}finally{
 await browser.close();staticServer.close();api.kill()
}
