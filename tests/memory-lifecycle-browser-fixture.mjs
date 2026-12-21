import assert from 'node:assert/strict'

// The browser drives the compiled UI; these purpose-built response fixtures
// verify the HTTP contract without mutating any real PsykChat records.
export async function proveMemoryLifecycle({page, url, errors, theme, width, height}) {
  const origin=new URL(url).origin
  const id='f79ec87a-788f-4a39-8426-c7bf62f7b2e1'
  const importedId='archive:fixture:1'
  const sent=[]
  const date='2026-12-20T12:00:00-03:00'
  let common
  let imported={id:importedId,text:'記憶 · Português · 🧠',revision:1,status:'local_archive',title:'Fonte de teste',version:'V49',imported_at:date}
  let conflictNext=false
  const state=()=>({chats:[],memories:common&&!common.archived_at?[common]:[]})
  await page.route(u=>u.origin===origin&&(/^\/api\/(state|memories|memory-imports)\b/.test(u.pathname)),async route=>{
    const r=route.request()
    const p=new URL(r.url()).pathname
    const method=r.method()
    const body=r.postDataJSON()
    if(method!=='GET') sent.push({p,method,body})
    const json=(data,status=200)=>route.fulfill({json:data,status})
    if(p==='/api/state') return json(state())
    if(p==='/api/memory-imports/entries') return json({entries:imported?[imported]:[]})
    if(p==='/api/memories/archived'){
      assert.equal(r.headers()['x-psykchat-surface'],'memory-settings')
      return json({memories:common?.archived_at?[common]:[]})
    }
    if(p==='/api/memories'){
      common={id,text:body.text,created_at:date,updated_at:date,feedback_score:0,usage_count:0,embedding:[],statusHistory:[]}
      return json({state:state(),memoryEvent:{status:'created'}})
    }
    if(p==='/api/memories/'+id){
      if(method==='DELETE'){
        assert.equal(r.headers()['x-psykchat-surface'],'memory-settings')
        common=undefined
      } else if(typeof body.archived==='boolean'){
        assert.equal(r.headers()['content-type'],'application/json')
        assert.equal(r.headers()['x-psykchat-surface'],'memory-settings')
        common.archived_at=body.archived?date:null
      } else common.text=body.text
      return json({state:state()})
    }
    if(p==='/api/memory-imports/entries/'+encodeURIComponent(importedId)){
      assert.equal(r.headers()['x-psykchat-surface'],'memory-settings')
      assert.equal(r.headers()['content-type'],'application/json')
      assert.equal(body.expectedRevision,imported.revision)
      if(conflictNext){conflictNext=false; imported.revision++; return json({status:'conflict'},409)}
      if(body.action==='delete'){imported=undefined;return json({status:'updated'})}
      imported={...imported,revision:imported.revision+1}
      if(body.action==='edit') imported.text=body.text
      if(body.action==='archive') imported.status='archived'
      if(body.action==='restore') imported.status='local_archive'
      return json({status:'updated',entry:imported})
    }
    return json({error:'unexpected request'},500)
  })
  await page.goto(url+'/config/memoria')
  if(theme==='dark'){
    if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
    await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
    if(width<821)await page.locator('.mobile-sidebar-close').click()
  }
  const filter=page.getByRole('combobox',{name:'Exibir memórias'})
  const table=page.getByRole('table',{name:'Lista de memorias'})
  const commonRow=table.locator('[data-memory-origin=active]')
  const archivedRow=table.locator('[data-memory-origin=archived]')
  const importedRow=table.locator('[data-memory-origin=local-archive]')
  const importedDetails=page.getByRole('dialog',{name:'Memória importada'})
  const confirmation=page.getByRole('dialog',{name:'Apagar memória definitivamente?'})
  const memoryText=page.getByRole('textbox',{name:'Nova memoria'})
  await importedRow.waitFor()
  assert.equal(await table.count(),1)
  await page.getByRole('button',{name:'Adicionar memória'}).click()
  const commonDraft='Memória nova, com acento.\nSegunda linha continua permitida.'
  await memoryText.fill(commonDraft)
  await page.getByRole('button',{name:'Salvar memória'}).click()
  await commonRow.waitFor()
  assert.equal(sent[0].body.text,commonDraft)
  await commonRow.getByRole('button',{name:'Editar'}).click()
  await memoryText.fill('Memória editada direto.')
  await page.getByRole('button',{name:'Salvar',exact:true}).click()
  await commonRow.getByText('Memória editada direto.').waitFor()
  await commonRow.getByRole('button',{name:'Arquivar'}).click()
  await commonRow.waitFor({state:'hidden'})
  await page.reload()
  await filter.selectOption('archived')
  await archivedRow.getByText('Memória editada direto.').waitFor()
  await archivedRow.getByRole('button',{name:'Restaurar'}).click()
  await archivedRow.waitFor({state:'hidden'})
  await filter.selectOption('available')
  await commonRow.waitFor()
  await commonRow.getByRole('button',{name:'Apagar'}).click()
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Cancelar')
  await page.keyboard.press('Escape')
  await confirmation.waitFor({state:'hidden'})
  assert.equal(sent.filter(i=>i.method==='DELETE').length,0)
  assert.equal(await page.evaluate(()=>document.activeElement.textContent),'Apagar')
  await commonRow.getByRole('button',{name:'Apagar'}).click()
  await confirmation.getByRole('button',{name:'Apagar definitivamente'}).click()
  await confirmation.waitFor({state:'hidden'})
  await commonRow.waitFor({state:'hidden'})
  await importedRow.getByRole('button',{name:'Ver memória importada'}).click()
  await importedDetails.getByText('記憶 · Português · 🧠').waitFor()
  await importedDetails.getByRole('button',{name:'Editar'}).click()
  const entryText=importedDetails.getByRole('textbox',{name:'Texto da memória importada'})
  const saveImported=importedDetails.getByRole('button',{name:'Salvar alterações'})
  const invalidDraft='記憶 e português 🧠\nSegunda linha'
  await page.context().grantPermissions(['clipboard-read','clipboard-write'])
  await page.evaluate(text=>navigator.clipboard.writeText(text),invalidDraft)
  await entryText.selectText()
  await entryText.press('Control+V')
  const priorMutations = sent.length
  await importedDetails.getByText('Remova as quebras de linha para salvar.').waitFor()
  assert.equal(await entryText.inputValue(),invalidDraft)
  assert.equal(await entryText.getAttribute('aria-invalid'),'true')
  assert.equal(await saveImported.isEnabled(),false)
  await entryText.press('Control+Enter')
  assert.equal(sent.length,priorMutations)
  await entryText.fill('記憶 revisada — português 🧠')
  assert.equal(await saveImported.isEnabled(),true)
  assert.equal(await entryText.getAttribute('aria-invalid'),'false')
  conflictNext=true
  await saveImported.click()
  await importedDetails.getByRole('alert').waitFor()
  assert.equal(await entryText.inputValue(),'記憶 revisada — português 🧠')
  await page.keyboard.press('Escape')
  await importedDetails.waitFor({state:'hidden'})
  await importedRow.getByRole('button',{name:'Ver memória importada'}).click()
  await importedDetails.getByRole('button',{name:'Editar'}).click()
  await entryText.fill('記憶 revisada — português 🧠')
  await importedDetails.getByRole('button',{name:'Salvar alterações'}).click()
  await importedDetails.getByText('記憶 revisada — português 🧠').waitFor()
  await importedDetails.getByRole('button',{name:'Arquivar'}).click()
  await importedRow.waitFor({state:'hidden'})
  await filter.selectOption('archived')
  await importedRow.getByRole('button',{name:'Ver memória importada'}).click()
  await importedDetails.getByRole('button',{name:'Restaurar'}).click()
  await importedRow.waitFor({state:'hidden'})
  await filter.selectOption('available')
  await importedRow.getByRole('button',{name:'Ver memória importada'}).click()
  await importedDetails.getByRole('button',{name:'Apagar'}).click()
  await confirmation.getByRole('button',{name:'Apagar definitivamente'}).click()
  await confirmation.waitFor({state:'hidden'})
  await importedRow.waitFor({state:'hidden'})
  assert.deepEqual(sent.map(({method,body})=>body?.action||method),['POST','PATCH','PATCH','PATCH','DELETE','edit','edit','archive','restore','delete'])
  assert.deepEqual(errors,[])
  return {width,height,theme,oneTable:true,commonLifecycle:true,importedLifecycle:true,reload:true,unicode:true,revisionConflict:true,oneLineImportGuard:true,commonAllowsNewlines:true,confirmAndCancel:true}
}
