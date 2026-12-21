import assert from 'node:assert/strict'
import {proveMemoryLifecycle} from './memory-lifecycle-browser-fixture.mjs'
import {provePersonalityPanel} from './personal-profile-browser-fixture.mjs'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
const require=createRequire(import.meta.url)
const root=process.cwd()
const personalityOnly=process.argv.includes('--personality-only')
const routesOnly=process.argv.includes('--routes-only')
const usageOnly=process.argv.includes('--turn-usage-only')
const usageMessages=[
 {id:'usage-tiny',author:'assistant',text:'Resposta com Custo Pequeno',usage:{inputTokens:12,outputTokens:5,costUsd:0.0000042,byStage:{reply:{inputTokens:8,outputTokens:5,costUsd:0.0000042},memory:{inputTokens:0,outputTokens:0,costUsd:0},embedding:{inputTokens:4,outputTokens:0,costUsd:0},future_internal_stage:{inputTokens:null,outputTokens:null,costUsd:null}}}},
 {id:'usage-partial',author:'assistant',text:'Resposta sem Custo Informado',usage:{inputTokens:8,outputTokens:null,costUsd:null,byStage:{memory:{inputTokens:8,outputTokens:null,costUsd:null}}}},
 {id:'usage-legacy',author:'assistant',text:'Resposta Legada'}
]
const auditTurnOnly=process.argv.includes('--weekly-audit-turn-only')
const auditTurnMessages=[
 {id:'audit-turn',author:'assistant',text:'Resposta com auditoria',usage:{inputTokens:3,outputTokens:2,costUsd:0.000001,byStage:{}},weeklyAudit:{version:1,observation:{mode:'live',checked_at:'2026-12-20T11:40:00-03:00'},window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},sources:{focus:{status:'unavailable'},work_timer:{status:'partial',confirmed_seconds:120,closed_interval_count:1,excluded_active_or_interrupted:2,invalid_record_count:1},pyxis:{status:'partial',completed_tasks_in_window:{count:0,references:[],invalid_records:0}}}}},
 {id:'audit-legacy',author:'assistant',text:'Resposta sem auditoria'}
]
const auditDepthOnly=process.argv.includes('--audit-evidence-depth-only')
const depthEvent='http://pyxis.localhost/?tela=caixa&atividade=fixture-event'
const depthGoal='http://pyxis.localhost/?tela=perfil&aba=progresso'
const depthNote='obsidian://open?vault=Fixture&file=Weekly'
const depthFocus={status:'observed',history_totals_ms:{earn:100,neutral:200,spend:300},attention:{status:'observed',signals:[
 {kind:'idle',subject:'IDLE_NO',category:'neutral',duration_ms:90000000},
 {kind:'site',subject:'example.test',category:'earn',duration_ms:120000},
 {kind:'app',subject:'synthetic.exe',category:'neutral',duration_ms:60000},
]}}
const auditDepthSources={...auditTurnMessages[0].weeklyAudit,sources:{...auditTurnMessages[0].weeklyAudit.sources,focus:depthFocus},knowledge:{
 vault:{status:'observed',created:1,modified:1,items:[
  {title:'Nota explícita',description:'RAW_PRIVATE_DESCRIPTION',url:depthNote},
  {title:'Referência externa sem link',url:'https://invalid.example/raw'},
 ],themes:{status:'observed',taggedNotes:1,descriptionCount:1,items:[{label:'Organização',count:1}]}},
 notes:{status:'unavailable',count:null,items:[]},ideas:{status:'unavailable',count:null,items:[]},
 completions:{status:'observed',count:3,assignmentStatus:'partial',channels:{verified_agent:2,browser_channel:1,unverified:0},
  assignment:{dot_only:1,owner_only:0,shared:null,unassigned:1,unknown:1},items:[{title:'Conclusão sintética',url:depthEvent,channel:'verified_agent',actorLabel:'Agente A',assignment:'owner_only'}]},
 goals:{status:'observed',count:1,linkedCompletions:1,url:depthGoal,items:[{title:'Objetivo atual',linked:2,movements:{completed:1}}]},
 goalActivity:{status:'observed',created:1,updated:0,deleted:0},
}}
const auditDepthMessages=[
 {...auditTurnMessages[0],id:'audit-depth',weeklyAudit:auditDepthSources},
 {...auditTurnMessages[0],id:'audit-depth-partial',weeklyAudit:{...auditTurnMessages[0].weeklyAudit,
  sources:{...auditTurnMessages[0].weeklyAudit.sources,focus:{...depthFocus,attention:{...depthFocus.attention,status:'partial'}}}}},
]
const mentorTraceOnly=process.argv.includes('--mentor-analysis-trace-only')
const mentorTraceMessages=[
 {...auditTurnMessages[0],id:'analysis-model',text:'Resposta interpretada',mentorAnalysis:{method:'model',reason:'weekly_judgment',inputs:['focus','pyxis','vault_metadata','private_path','focus'],prompt:'NEVER_RENDER_THIS_PROMPT',context:{profile:'used',memory:'not_used',archiveMemory:'not_relevant',counselor:'unavailable'},used:[{kind:'profile',id:'internal-profile-id',stage:'local_selection'},{kind:'profile',id:'internal-profile-id',stage:'local_selection'},{kind:'pyxis_goal_links',id:4,stage:'local_render'}]}},
 {...auditTurnMessages[0],id:'analysis-rules',text:'Resposta factual',mentorAnalysis:{method:'rules',reason:'factual_lookup',inputs:[],context:{profile:'not_used',memory:'not_used',archiveMemory:'not_relevant',counselor:'unavailable'}}},
 {...auditTurnMessages[0],id:'analysis-fallback',text:'Resposta de contingência',mentorAnalysis:{method:'fallback',reason:'model_unavailable',inputs:['work_timer']}},
 {...auditTurnMessages[0],id:'analysis-no-record',text:'Resposta sem método registrado'},
 auditTurnMessages[1],
]
const memoryLifecycleOnly=process.argv.includes('--memory-lifecycle-only')
const localMemoryImportOnly=process.argv.includes('--local-memory-import-only')
const {chromium}=(()=>{try{return require('playwright')}catch{return require(path.join(process.env.APPDATA,'npm','node_modules','playwright'))}})()
const optionalStudio=process.env.UI_BENCHMARK_STUDIO_ROOT
const inspector=optionalStudio?require(path.join(optionalStudio,'external-ui.cjs')):null
const artifacts=fs.mkdtempSync(path.join(root,'data','approved-visual-'))
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port))})
const tmp=http.createServer()
const apiPort=await listen(tmp)
await new Promise(r=>tmp.close(r))
const seed={chats:[{id:1,title:'Revisão de teste',created_at:'2026-12-19',updated_at:'2026-12-19',history_chat_json:'[]',messages:auditDepthOnly?auditDepthMessages:mentorTraceOnly?mentorTraceMessages:auditTurnOnly?auditTurnMessages:usageOnly?usageMessages:[],pinned:0}],memories:localMemoryImportOnly?[{id:1,text:'Mem?ria ativa comum de teste',feedback_score:1,usage_count:2,created_at:'2026-12-19',updated_at:'2026-12-19'}]:[]}
const api=spawn(process.execPath,[path.join(root,'tests','sqliteTestServer.mjs')],{env:{...process.env,PORT:String(apiPort),TEST_DB_PATH:path.join(artifacts,'fixture.sqlite'),TEST_SEED_DATA_JSON:JSON.stringify(seed)},stdio:['ignore','ignore','pipe']})
let apiError=''
api.stderr.on('data',b=>{apiError+=String(b)})
const staticServer=http.createServer((req,res)=>{const url=new URL(req.url,'http://127.0.0.1');const rootDist=path.resolve(root,process.env.PSYKCHAT_TEST_DIST||'dist');const f=path.resolve(rootDist,'.'+(/^\/(?:conversa(?:\/\d+)?|config(?:\/(?:memoria|personalidade))?)?\/?$/.test(url.pathname)?'/index.html':url.pathname));if(!f.startsWith(rootDist+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.writeHead(404).end();return}const type={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml'}[path.extname(f)]??'application/octet-stream';res.writeHead(200,{'content-type':type});fs.createReadStream(f).pipe(res)})
const uiPort=await listen(staticServer)
const browser=await chromium.launch({headless:true})
try{
 const apiURL='http://127.0.0.1:'+apiPort;let ready=false
 for(let i=0;i<60&&!ready;i++){if(api.exitCode!==null)throw Error(apiError);try{ready=(await fetch(apiURL+'/api/health')).ok}catch{await delay(100)}}
 assert(ready,apiError||'SQLite de teste não respondeu')
 const result=[]
 const role=(page,name)=>page.locator('.psyk-design').evaluate((e,name)=>{
   const swatch=document.createElement('span')
   swatch.style.color='var(--'+name+')'
   e.append(swatch);const c=getComputedStyle(swatch).color;swatch.remove();return c
 },name)
 const css=(el,prop,pseudo)=>el.evaluate((e,[prop,pseudo])=>getComputedStyle(e,pseudo)[prop],[prop,pseudo])
 const ratio=(a,b)=>{
   const l=s=>s.match(/[0-9.]+/g).slice(0,3).map(v=>Number(v)/(s.startsWith('color(srgb ')?1:255)).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((sum,v,i)=>sum+v*[.2126,.7152,.0722][i],0)
   const x=l(a),y=l(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)
 }
 const checkButtonWeights=async(page,area)=>{
   const result=await page.locator(area).evaluate(e=>{
     const visible=x=>x.getClientRects().length&&getComputedStyle(x).visibility==='visible'
     const buttons=[...e.querySelectorAll('button,[role=button]')].filter(visible);
     const icons=buttons.flatMap(b=>[...b.querySelectorAll('svg')])
     return {count:buttons.length,icons:icons.length,under:buttons.filter(b=>Number(getComputedStyle(b).fontWeight)<650).map(b=>b.className),thin:icons.filter(i=>Math.abs(parseFloat(getComputedStyle(i).strokeWidth)-2.3)>.001 || [...i.querySelectorAll('[stroke-width]')].some(g=>Math.abs(parseFloat(getComputedStyle(g).strokeWidth)-2.3)>.001)).length}
   })
   assert(result.count>0,'expected buttons in '+area)
   assert.deepEqual(result.under,[],area+' button labels')
   assert.equal(result.thin,0,area+' button icons')
   return result
 }
 const checkTheme=async(page,theme,width)=>{
   const ink=theme==='dark'?'rgb(244, 244, 244)':'rgb(22, 22, 22)'
   const brand=page.locator('.sidebar .brand-wordmark').first()
   const mark=page.locator('.design-empty-chat .brand-symbol')
   for(const el of [brand,mark]){
     await el.waitFor()
     assert.equal(await css(el,'backgroundColor','::before'),ink)
     assert.match(await css(el,'maskImage','::before'),/\.svg/)
     assert.equal(await css(el,'filter'),'none')
     const box=await el.boundingBox();assert(box.width>16&&box.height>15)
   }
   assert.equal(await css(page.locator('.design-empty-chat h1'),'color'),ink)
   assert.equal(await css(page.locator('.design-empty-chat p'),'color'),await role(page,'muted'))
   assert.equal(await css(page.locator('.sidebar'),'backgroundColor'),await role(page,'side'))
   assert.equal(await css(page.locator('.chat-title strong').first(),'fontWeight'),'600')
   assert.equal(await css(page.locator('.profile-trigger strong'),'fontWeight'),'600')
   assert.equal(await css(page.locator('.new-chat'),'fontWeight'),'650')
   assert.equal(await css(page.locator('.chat-title svg').first(),'strokeWidth'),'2.3px')
   assert.equal(await css(page.locator('.profile-trigger svg'),'strokeWidth'),'2.3px')

   const action=page.locator('.design-empty-chat .primary-action')
   assert.equal(await css(action,'backgroundColor'),await role(page,'action-bg'))
   assert.equal(await css(action,'color'),await role(page,'action-ink'))
   const expectedAction=theme==='dark'?['rgb(22, 22, 22)','rgb(245, 240, 230)']:['rgb(245, 240, 230)','rgb(22, 22, 22)']
   assert.deepEqual([await css(action,'color'),await css(action,'backgroundColor')],expectedAction)
   assert.equal(await css(action,'fontWeight'),'650')
   assert(ratio(await css(action,'color'),await css(action,'backgroundColor'))>=4.5,'primary action text contrast')
   const newChat=page.locator('.new-chat')
   assert(ratio(await css(newChat,'color'),await css(newChat,'backgroundColor'))>=4.5,'sidebar action contrast')
   const active=page.locator('.chat-list-item.active')
   if(await active.count())assert(ratio(await css(active.first(),'color'),await css(active.first(),'backgroundColor'))>=4.5,'selected conversation contrast')

   await page.screenshot({path:path.join(artifacts,'theme-'+width+'-'+theme+'.png')})
 }
 for(const [width,height,theme] of [[1440,810,'light'],[1366,650,'dark'],[390,700,'dark']]){
   const page=await browser.newPage({viewport:{width,height}});page.setDefaultTimeout(6500);const errors=[]
   page.on('pageerror',e=>errors.push(String(e)))
   await page.route(url=>url.pathname.startsWith('/api/')&&['http://localhost:8787','http://127.0.0.1:'+uiPort].includes(url.origin),async r=>{const res=await r.fetch({url:apiURL+new URL(r.request().url()).pathname+new URL(r.request().url()).search});await r.fulfill({response:res})})
   if(personalityOnly){
    result.push(await provePersonalityPanel({page,url:'http://127.0.0.1:'+uiPort,width,height,theme,errors,artifacts}))
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(memoryLifecycleOnly){
    result.push(await proveMemoryLifecycle({page,url:'http://127.0.0.1:'+uiPort,errors,theme,width,height}))
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(localMemoryImportOnly){
    const memo='Prefiro listas curtas para assuntos comuns e exemplos de execução. '.repeat(10)+'Marcador final do segmento para busca.';
    const item={id:'fixture-archive:1',version:'V49',title:'Arquivo de teste',text:memo,status:'local_archive',imported_at:'2026-12-20T12:00:00-03:00'}
    let reads=0, writes=0
    await page.route(url=>url.pathname==='/api/memory-imports/entries',async route=>{
      assert.equal(route.request().headers()['x-psykchat-surface'],'memory-settings')
      assert.equal(route.request().method(),'GET')
      reads++
      await route.fulfill({json:{entries:[item,item]}})
    })
    page.on('request', r=>{if(r.method()!=='GET'&&r.url().includes('/api/memories'))writes++})
    await page.goto('http://127.0.0.1:'+uiPort+'/config')
    await page.getByRole('heading',{name:'Configurações',exact:true}).waitFor()
    assert.equal(reads,0)
    if(theme==='dark'){
      if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
      await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
      if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    await page.getByRole('button',{name:'Memória',exact:true}).click()
    const table=page.getByRole('table',{name:'Lista de memorias'})
    const archive=table.locator('[data-memory-origin="local-archive"]')
    const active=table.locator('[data-memory-origin="active"]')
    const search=page.getByRole('searchbox',{name:'Buscar memoria'})
    await archive.waitFor()
    await active.waitFor()
    assert.equal(await archive.count(),1,'same ID only appears once')
    assert.equal(await table.count(),1)
    assert.equal(await page.getByRole('region',{name:'Contexto importado'}).count(),0)
    assert.match(await archive.innerText(),/V49 · local/)
    assert.equal(await archive.getByRole('button',{name:/Editar|Apagar/}).count(),0)
    await search.fill('marcador final do segmento')
    assert.equal(await active.count(),0)
    assert.equal(await archive.count(),1,'full text is indexed for search')
    await archive.getByRole('button',{name:'Ver memória importada'}).click()
    const dialog=page.getByRole('dialog',{name:'Memória importada'})
    await dialog.waitFor()
    assert.match(await dialog.innerText(),/Marcador final do segmento/)
    assert.equal(await dialog.getByRole('textbox').count(),0)
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    await search.clear()
    await active.waitFor()
    await page.getByRole('combobox',{name:'Ordenar memorias'}).selectOption('usage-asc')
    assert.equal(await active.count(),1)
    assert.equal(await archive.count(),1)
    await page.reload();await archive.waitFor();await active.waitFor()
    assert(reads>=2)
    assert.equal(writes,0)
    assert.deepEqual(errors,[])
    result.push({width,height,theme,oneTable:true,reload:true,archiveSearchAndRead:true,activeUntouched:true})
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(auditDepthOnly){
    await page.goto('http://127.0.0.1:'+uiPort+'/conversa/1')
    if(theme==='dark'){
      if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
      await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
      if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    const tools=page.getByRole('button',{name:'O que consultou',exact:true})
    const dialog=page.getByRole('dialog',{name:'O que consultou',exact:true})
    const auditor=dialog.getByRole('region',{name:'Auditor',exact:true})
    for(const reload of [false,true]){
      if(reload)await page.reload()
      await tools.nth(0).click()
      await auditor.getByText('Detalhes das fontes',{exact:true}).click()
      const details=auditor.locator('.audit-evidence-depth')
      assert.equal(await details.locator('details').count(),3)
      await details.getByText('Tempo observado no Focus Blocker',{exact:true}).click()
      assert.match(await details.innerText(),/example\.test · Ganho · 2 min/)
      assert.match(await details.innerText(),/synthetic\.exe · Neutro · 1 min/)
      assert.doesNotMatch(await details.innerText(),/IDLE_NO/)
      await details.getByText('Conclusões e vínculos no Pyxis',{exact:true}).click()
      assert.match(await details.innerText(),/Canal de registro: Agente verificado: 2 · Navegador: 1 · Sem verificação: 0/)
      assert.match(await details.innerText(),/Atribuição atual: Dot: 1 · Você: 0 · Compartilhada: Não informado/)
      assert.equal(await details.getByRole('link',{name:'Conclusão sintética'}).getAttribute('href'),depthEvent)
      assert.equal(await details.getByRole('link',{name:'Abrir objetivos no Pyxis'}).getAttribute('href'),depthGoal)
      assert.match(await details.innerText(),/Objetivo atual · 2 tarefa\(s\) vinculada\(s\) · 1 conclusão/)
      await details.getByText('Temas explícitos da Vault',{exact:true}).click()
      assert.match(await details.innerText(),/Organização · 1 nota/)
      assert.equal(await details.getByRole('link',{name:'Nota explícita'}).getAttribute('href'),depthNote)
      assert.equal(await details.getByRole('link',{name:'Referência externa sem link'}).count(),0)
      assert.doesNotMatch(await auditor.innerText(),/RAW_PRIVATE_DESCRIPTION/)
      assert(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1))
      if(reload)await page.screenshot({path:path.join(artifacts,'audit-depth-'+width+'-'+theme+'.png')})
      await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    }
    await tools.nth(1).click()
    await auditor.getByText('Detalhes das fontes',{exact:true}).click()
    await auditor.getByText('Tempo observado no Focus Blocker',{exact:true}).click()
    assert.match(await auditor.innerText(),/Cobertura parcial: não há ranking confiável/)
    assert.doesNotMatch(await auditor.innerText(),/example\.test|synthetic\.exe/)
    assert.deepEqual(errors,[])
    result.push({width,height,theme,auditDepth:true,reload:true,partialNoRank:true,channelsSeparate:true,localVaultOnly:true})
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(mentorTraceOnly){
    let auditRequests=0
    await page.route(url=>url.pathname==='/api/auditor/semana',async r=>{auditRequests++;await r.abort()})
    await page.goto('http://127.0.0.1:'+uiPort+'/conversa/1')
    if(theme==='dark'){
      if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
      await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
      if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    const tools=page.getByRole('button',{name:'O que consultou',exact:true})
    const dialog=page.getByRole('dialog',{name:'O que consultou',exact:true})
    const trace=dialog.getByRole('region',{name:'Como a resposta foi feita',exact:true})
    assert.equal(await page.getByText('Como a resposta foi feita',{exact:true}).count(),0,'do not disclose outside the modal')
    for(const reload of [false,true]){
     if(reload)await page.reload()
     for(const [index,expectations] of [
      [0,[/Modelo analisou os dados/,/Dados enviados para a análise: Focus Blocker · Pyxis · Metadados da Vault/,/Este pedido exigia interpretar/]],
      [1,[/Consulta direta, sem IA/,/Os registros já respondiam/]],
      [2,[/Resposta de contingência/,/O modelo estava indisponível/,/Dados preparados para a análise: Work Timer/]],
      [3,[/Este turno não registrou como a resposta foi feita/]],
     ]){
      await tools.nth(index).click();await trace.waitFor()
      const text=await trace.innerText()
      for(const expected of expectations)assert.match(text,expected)
      assert.doesNotMatch(text,/NEVER_RENDER_THIS_PROMPT|private_path|vault_metadata/)
      if(index!==0)assert.doesNotMatch(text,/Modelo analisou os dados|Dados enviados para a análise/)
      if(index===1||index===3)assert.doesNotMatch(text,/Dados preparados para a análise/)
      const used=trace.getByRole('region',{name:'Fontes usadas neste turno'})
      if(index===0){
       assert.equal(await used.getByRole('link',{name:'Personalidade'}).getAttribute('href'),'/config/personalidade')
       assert.match(await used.innerText(),/Personalidade · Seleção local/)
       assert.match(await used.innerText(),/Vínculos com objetivos do Pyxis · Composição local/)
       assert.doesNotMatch(await used.innerText(),/internal-profile-id|2 referências/)
       await used.getByText('Disponibilidade das outras fontes',{exact:true}).click()
       assert.match(await used.innerText(),/Memória · Disponível, mas não usada neste turno/)
       assert.match(await used.innerText(),/Memória importada · Nada relevante encontrado/)
       assert.match(await used.innerText(),/Conselheiro · Indisponível no turno/)
      }
      if(index===1){
       assert.match(await used.innerText(),/Nenhuma fonte específica foi registrada como usada/)
       assert.equal(await used.getByRole('link').count(),0)
      }
      assert.match(await dialog.getByRole('region',{name:'Uso neste turno'}).innerText(),/5 tokens/)
      assert(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth+1))
      if(reload&&index===0)await page.screenshot({path:path.join(artifacts,'mentor-trace-'+width+'-'+theme+'.png')})
      await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
     }
    }
    await tools.nth(4).click();await dialog.waitFor()
    assert.equal(await trace.count(),0)
    assert.equal(auditRequests,0);assert.deepEqual(errors,[])
    result.push({width,height,theme,mentorTrace:true,reload:true,privateFieldsHidden:true,usagePreserved:true})
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(auditTurnOnly){
    let directAuditRequests=0
    await page.route(url=>url.pathname==='/api/auditor/semana',async r=>{ directAuditRequests++; await r.abort() })
    await page.goto('http://127.0.0.1:'+uiPort+'/conversa/1')
    if(theme==='dark'){
      if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
      await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
      if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    const tools=page.getByRole('button',{name:'O que consultou',exact:true})
    const dialog=page.getByRole('dialog',{name:'O que consultou',exact:true})
    const auditor=dialog.getByRole('region',{name:'Auditor',exact:true})
    for(const reload of [false,true]){
     if(reload)await page.reload()
     await tools.nth(0).click();await auditor.waitFor()
     const text=await auditor.innerText()
     assert.match(text,/13\/12\/2026.*19\/12\/2026|13\/12\/26.*19\/12\/26/)
     assert.match(text,/Focus Blocker: fonte indisponível/)
     assert.match(text,/Work Timer: 2 min em 1 intervalo\(s\) fechado\(s\).*Cobertura parcial/)
     assert.match(text,/Pyxis: 0 concluída\(s\) no período.*Cobertura parcial/)
     assert.doesNotMatch(text,/objetivo\(s\)|em atraso/)
     assert.doesNotMatch(await dialog.innerText(),/Nenhuma fonte foi registrada|Conselheiro/)
     assert.match(await dialog.getByRole('region',{name:'Uso neste turno'}).innerText(),/5 tokens/)
     await auditor.getByText('Detalhes das fontes',{exact:true}).click()
     assert.match(await auditor.innerText(),/não é uma contagem de zero/)
     assert.match(await auditor.innerText(),/Os dados incompletos não aparecem como zero/)
     assert(await dialog.evaluate(e=>e.scrollWidth<=e.clientWidth+1))
     if(reload)await page.screenshot({path:path.join(artifacts,'weekly-audit-turn-'+width+'-'+theme+'.png')})
     await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    }
    await tools.nth(1).click();await dialog.waitFor()
    assert.equal(await auditor.count(),0)
    assert.match(await dialog.innerText(),/Nenhuma fonte foi registrada/)
    assert.equal(directAuditRequests,0);assert.deepEqual(errors,[])
    result.push({width,height,theme,weeklyAuditTurn:true,reload:true,noNewAuditFetch:true,usagePreserved:true})
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(usageOnly){
    await page.goto('http://127.0.0.1:'+uiPort+'/conversa/1')
    if(theme==='dark'){
      if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
      await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
      if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    const tools=page.getByRole('button',{name:'O que consultou',exact:true})
    const dialog=page.getByRole('dialog',{name:'O que consultou',exact:true})
    const detail=dialog.getByRole('region',{name:'Uso neste turno'})
    await tools.nth(0).click()
    await detail.waitFor()
    assert.match(await detail.innerText(),/US\$ 0,0000042/)
    assert.match(await detail.innerText(),/17 tokens/)
    assert.match(await detail.innerText(),/Extração de memória/)
    assert.match(await detail.innerText(),/Busca por similaridade/)
    assert.match(await detail.innerText(),/US\$ 0,00\n0 tokens/)
    assert.match(await detail.innerText(),/Outra etapa/)
    assert.doesNotMatch(await detail.innerText(),/future_internal_stage/)
    for(const el of [dialog,detail]){
     const {client,scroll}=await el.evaluate(e=>({client:e.clientWidth,scroll:e.scrollWidth}))
     assert(scroll<=client+1,'no horizontal overflow')
    }
    assert.equal(await css(detail.locator('small').last(),'color'),await role(page,'muted'))
    await page.screenshot({path:path.join(artifacts,'turn-usage-'+width+'-'+theme+'.png')})
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    assert(await tools.nth(0).evaluate(e=>e===document.activeElement))
    await tools.nth(1).click();await detail.waitFor()
    assert.match(await detail.innerText(),/Total de tokens não informado/)
    assert.match(await detail.innerText(),/Entrada: 8 · Saída: Não informado/)
    assert.doesNotMatch(await detail.innerText(),/US\$ 0,00/)
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    await tools.nth(2).click();await dialog.waitFor()
    assert.equal(await detail.count(),0,'legacy turn has no usage section')
    assert.deepEqual(errors,[])
    result.push({width,height,theme,turnUsage:true,tiny:true,unknown:true,zero:true,legacy:true})
    await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   if(process.argv.includes('--new-conversation-only')){
    let creates=0,streams=0,failFirst=true
    await page.route(url=>url.pathname==='/api/chats'||url.pathname.endsWith('/messages/stream'),async r=>{
      const route=new URL(r.request().url()).pathname
      if(r.request().method()!=='POST') return r.fallback()
      if(route==='/api/chats') creates++
      else {
        streams++
        if(failFirst){failFirst=false;return r.fulfill({status:503,json:{error:'Falha isolada'}})}
      }
      const res=await r.fetch({url:apiURL+route});await r.fulfill({response:res})
    })
    await page.goto('http://127.0.0.1:'+uiPort)
    const draft=page.getByRole('textbox',{name:'Mensagem',exact:true})
    await page.waitForFunction(()=>!document.querySelector('[aria-label=Mensagem]').disabled)
    await page.waitForURL('**/conversa')
    if(width<821)await page.locator('.design-mobile-header button').click()
    if(theme==='dark')await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
    const priorCount=await page.locator('.chat-title').count()
    await page.getByRole('button',{name:seed.chats[0].title,exact:true}).click()
    assert.equal(new URL(page.url()).pathname,'/conversa/1')
    if(width<821)await page.locator('.design-mobile-header button').click()
    await page.getByRole('button',{name:'Novo chat',exact:true}).click()
    await page.goBack();await page.waitForURL('**/conversa/1')
    await page.goForward();await page.waitForURL('**/conversa')
    await page.reload()
    await page.waitForFunction(()=>!document.querySelector('[aria-label=Mensagem]').disabled)
    assert.equal(creates,0)
    assert.equal(await page.locator('.chat-title').count(),priorCount)
    await draft.fill('Primeira mensagem fixture '+width)
    await page.locator('.composer').evaluate(form=>{form.requestSubmit();form.requestSubmit()})
    await page.getByRole('alert').filter({hasText:'Falha isolada'}).waitFor()
    assert.equal(new URL(page.url()).pathname,'/conversa')
    assert.equal(creates,1);assert.equal(streams,1)
    assert.equal(await page.locator('.chat-title').count(),priorCount)
    assert.equal(await draft.inputValue(),'Primeira mensagem fixture '+width)
    await page.getByRole('button',{name:'Enviar',exact:true}).click()
    await page.waitForURL(/\/conversa\/\d+$/)
    const scalarPath=new URL(page.url()).pathname
    assert.notEqual(scalarPath,'/conversa/1')
    assert.equal(creates,1);assert.equal(streams,2)
    assert.equal(await page.locator('.chat-title').count(),priorCount+1)
    await page.reload()
    await page.locator('.message.user').getByText('Primeira mensagem fixture '+width).waitFor()
    assert.equal(new URL(page.url()).pathname,scalarPath)
    assert.deepEqual(errors,[])
    result.push({width,homeAndF5:true,backAndForward:true,failedDraftAndRetry:true,duplicateBlocked:true,persistedAfterF5:true})
    await page.unrouteAll({behavior:'wait'});await page.close();continue
   }
   if(process.argv.includes('--auditor-pyxis-only')){
    const unavailable=width===1366,partial=width<821
    const completion={task_id:51,url:'http://pyxis.localhost/?tela=caixa&atividade=fixture-completion'}
    const late={task_id:52,url:'http://pyxis.localhost/?tela=prioridades&tarefa=52'}
    const now={count:1,ids:['g1'],invalid_records:0}
    const count=refs=>({count:refs.length,references:refs,invalid_records:0})
    const pyxis=unavailable?{status:'unavailable'}:partial?{status:'partial',completed_tasks_in_window:count([])}:{status:'observed',completed_tasks_in_window:count([completion]),currently_open_overdue_tasks_due_in_window:{...count([late]),as_of_recife_date:'2026-12-20'},current_goals:now}
    let auditRequests=0
    await page.route(url=>url.pathname==='/api/auditor/semana',async r=>{
     auditRequests++;assert.equal(r.request().method(),'GET')
     const mode=width===1440?(process.argv.includes('--previous-snapshot')?'previous':'scheduled'):'live'
     await r.fulfill({json:{version:1,observation:{mode,checked_at:'2026-12-20T13:00:00+00:00'},window:{from_inclusive:'2026-12-13T00:00:00-03:00',to_exclusive:'2026-12-20T00:00:00-03:00',zone:'America/Recife'},sources:{focus:{status:'unavailable'},work_timer:{status:'unavailable'},pyxis}}})
    })
    await page.goto('http://127.0.0.1:'+uiPort)
    if(theme==='dark'){
     if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
     await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
     if(width<821)await page.locator('.mobile-sidebar-close').click()
    }
    await page.getByRole('button',{name:'Revisar minha semana',exact:true}).click()
    const report=page.getByRole('article',{name:'Revisão do auditor'});await report.waitFor()
    const evidence=await report.getByText('Pyxis:',{exact:true}).locator('..').innerText()
    if(width===1440 && process.argv.includes('--previous-snapshot')){
      await report.getByRole('status').getByText(/Exibindo o.*relat/).waitFor()
    }else if(width===1440){
      await report.getByText(/Atualiza.*autom.*10:00/).waitFor()
    }else{
      await report.getByText(/Consulta em.*10:00/).waitFor()
    }

    assert.match(evidence,unavailable?/fonte indisponível/:partial?/0 concluída.*Cobertura parcial/:/1 concluída.*1 ainda em atraso.*1 objetivo/)
    if(unavailable)assert.doesNotMatch(evidence,/0/)
    if(partial)assert.doesNotMatch(evidence,/em atraso|objetivo/)
    const button=report.getByRole('button',{name:'O que consultou'});await button.click()
    const dialog=page.getByRole('dialog',{name:'O que consultou'});await dialog.waitFor()
    if(!partial&&!unavailable){
     assert.equal(await css(dialog.getByRole('link',{name:'Tarefa 51'}),'color'),await role(page,'link'))
     assert.equal(await css(dialog.getByRole('link',{name:'Tarefa 51'}),'textDecorationLine'),'underline')
     assert.equal(await dialog.getByRole('link',{name:'Tarefa 51'}).getAttribute('href'),completion.url)
     assert.equal(await dialog.getByRole('link',{name:'Tarefa 52'}).getAttribute('href'),late.url)
    }else assert.equal(await dialog.getByRole('link').count(),0)
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    await page.screenshot({path:path.join(artifacts,'auditor-pyxis-'+width+'-'+theme+'.png')})
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    assert.equal(auditRequests,1);assert.deepEqual(errors,[])
    result.push({width,height,theme,pyxis:pyxis.status,requests:auditRequests,sourceLinks:!partial&&!unavailable});await page.unrouteAll({behavior:'wait'});await page.close()
    continue
   }
   await page.goto('http://127.0.0.1:'+uiPort)
   const draft=page.getByRole('textbox',{name:'Mensagem',exact:true});await page.waitForFunction(()=>!document.querySelector('[aria-label=Mensagem]').disabled)
   if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
   if(theme==='dark')await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
   await checkTheme(page,theme,width)
   const homeButtons=await checkButtonWeights(page,'.psyk-design');assert(homeButtons.icons>0)
   if(width<821)await page.locator('.mobile-sidebar-close').click()
   await draft.fill('Rascunho com acentuação')
   assert.equal(await css(draft,'color'),await role(page,'ink'))
   if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
   await page.getByRole('button',{name:'Você',exact:true}).click()
   await page.getByRole('button',{name:'Configurações',exact:true}).click()
   await page.getByRole('heading',{name:'Configurações'}).waitFor();assert.equal(new URL(page.url()).pathname,'/config')
   assert.equal(await css(page.locator('.design-settings h1'),'color'),await role(page,'ink'))
   const mentor=page.locator('.agent-avatar-control .brand-symbol')
   assert(await mentor.count()>0)
   assert.equal(await css(mentor.first(),'backgroundColor','::before'),await role(page,'ink'))
   await checkButtonWeights(page,'.design-settings')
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
   await checkButtonWeights(page,'.design-dialog[open]')
   const memoryField=dialog.locator('textarea')
   assert(ratio(await css(memoryField,'color'),await css(memoryField,'backgroundColor'))>=4.5,'modal field contrast')
   assert(ratio(await css(memoryField,'color','::placeholder'),await css(memoryField,'backgroundColor'))>=4.5,'modal placeholder contrast')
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
