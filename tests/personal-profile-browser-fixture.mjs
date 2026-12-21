import assert from 'node:assert/strict'

export async function provePersonalityPanel({ page, url, width, height, theme, errors, artifacts }) {
  const nameById = {
    work_style: 'Estilo de trabalho',
    decision: 'Decisões',
    communication: 'Comunicação',
    learning: 'Aprendizado',
    goals: 'Objetivos',
    routine: 'Rotina',
  }
  const axes = Object.entries(nameById).map(([id, label]) => ({
    id, label, text: null, rating: null, ratingSource: null, source: 'no_data',
    revision: 0, updatedAt: null, evidence: [],
    coverage: { evidenceCount: 0, hasEvidence: false },
  }))
  Object.assign(axes[0], {
    text: 'Talvez prefira revisões em blocos curtos.', source: 'inferred', revision: 1,
    evidence: ['Nota local sintética'], coverage: { evidenceCount: 1, hasEvidence: true },
  })
  Object.assign(axes[1], { text: 'Decido depois de comparar duas opções.', source: 'declared', revision: 1, rating: 0, ratingSource: 'declared' })
  let reads = 0
  let evidenceReads = 0
  let showObservations = false
  let showRating = false
  const writes = []
  let conflictShown = false
  await page.route(u => u.pathname === '/api/personal-profile', async request => {
    if (request.request().method() === 'GET') {
      if (new URL(request.request().url()).searchParams.get('view') === 'evidence') {
        evidenceReads++
        const evidence = showObservations ? { status:'partial', window:{from:'2026-12-12T00:00:00-03:00',to:'2026-12-19T00:00:00-03:00',zone:'America/Recife'}, checkedAt:null,
          observations:[
            {id:'vault_notes',status:'observed',period:'weekly',facts:{createdCount:1,modifiedCount:0,themes:[{label:'Rotina de estudo'}],notes:[
              {title:'Metadado sintético local',created:true,date:'2026-12-13',description:'Descrição explícita',
                url:'obsidian://open?vault=Fixture&file=Study'},
              {title:'Link não local de teste',modified:true,url:'https://example.invalid'},
            ]},links:[]},
            {id:'focus_categories',status:'partial',period:'weekly',facts:{earnMs:5400000,neutralMs:0,spendMs:null,unclassifiedMs:420000},links:[]},
            {id:'work_timer_closed',status:'no_confirmed_intervals',period:'weekly',facts:{confirmedSeconds:null},links:[]},
            {id:'pyxis_goal_links',status:'observed',period:'current_links',facts:{goalCount:2,linkedCompletions:0,goals:[
              {label:'Objetivo de exemplo',linkedTasks:3,linkedCompletions:null}
            ]},links:[{label:'Abrir objetivo',url:'http://pyxis.localhost/?aba=objetivos'},{label:'URL externa',url:'https://example.com/private'}]},
          ] } : {status:'unavailable',window:null,checkedAt:null,observations:[]}
        await request.fulfill({ json: { version:1, axes, evidence } })
        return
      }
      reads++
      await request.fulfill({ json: { version: 1, axes:showRating?axes:axes.map(axis=>({...axis,rating:null,ratingSource:null})) } })
      return
    }
    assert.equal(request.request().method(), 'PATCH')
    const edit = request.request().postDataJSON()
    writes.push(edit)
    const axis = axes.find(x => x.id === edit.axis)
    assert(axis)
    if (!conflictShown && edit.action === 'correct') {
      conflictShown = true
      axis.revision++
      await request.fulfill({ status: 409, json: { code: 'stale_revision', current: axis } })
      return
    }
    assert.equal(edit.expectedRevision, axis.revision)
    if (edit.action === 'refute') {
      assert.deepEqual(Object.keys(edit).sort(), ['action', 'axis', 'expectedRevision'])
      Object.assign(axis, { text: null, rating: null, ratingSource: null, evidence: [], coverage: { evidenceCount: 0, hasEvidence: false } })
    } else {
      if ('weeklyTaskAction' in edit) {
        assert.equal(axis.id,'decision')
        axis.weeklyTaskAction = edit.weeklyTaskAction
        axis.weeklyTaskActionSource = edit.weeklyTaskAction === null ? null : 'corrected'
      }
      if ('text' in edit) axis.text = edit.text
      if ('rating' in edit) { axis.rating = edit.rating; axis.ratingSource = edit.rating === null ? null : 'corrected' }
    }
    axis.source = 'corrected'
    axis.revision++
    await request.fulfill({ json: { axis } })
  })
  await page.goto(url+'/config')
  await page.getByRole('heading', { name: 'Configurações', exact: true }).waitFor()
  assert.equal(reads + evidenceReads, 0, 'private GET must not run in Geral')
  if(theme==='dark'){
    if(width<821)await page.getByRole('button',{name:'Abrir histórico'}).click()
    await page.getByRole('button',{name:'Mudar para tema escuro'}).click()
    if(width<821)await page.locator('.mobile-sidebar-close').click()
  }
  const tab = page.getByRole('button', { name: 'Personalidade', exact: true })
  await tab.click()
  const main = page.getByRole('region', { name: 'Personalidade', exact: true })
  await main.waitFor()
  const coverage = () => main.getByRole('img', { name: /Radar de cobertura/ })
  const ratings = () => main.getByRole('img', { name: /Radar de notas/ })
  const focus = main.getByRole('article', { name: 'Estilo de trabalho' })
  const decision = main.getByRole('article', { name: 'Decisões' })
  const learning = main.getByRole('article', { name: 'Aprendizado' })
  await focus.waitFor()
  const observed = main.getByRole('region', { name:'Foi observado' })
  const hypotheses = main.getByRole('region', { name:'Hip\u00f3teses a conferir' })
  const declared = main.getByRole('region', { name:'Voc\u00ea disse' })
  await observed.getByText('Nenhuma observa\u00e7\u00e3o dispon\u00edvel para este recorte.').waitFor()
  assert.equal(await observed.locator('meter').count(), 0)
  await main.getByRole('button', {name:'Autoavalia\u00e7\u00e3o'}).click()
  assert.equal(await ratings().getAttribute('data-plotted-count'), '0')
  await main.getByText('Nenhuma autoavalia\u00e7\u00e3o registrada.').waitFor()
  await main.getByRole('link', {name:'Ver evid\u00eancias da semana'}).click()
  assert.equal(await page.evaluate(()=>document.activeElement.id),'personal-observed')
  showRating = true
  assert.match(await declared.innerText(), /Decido depois de comparar/)
  assert.match(await hypotheses.innerText(), /Talvez prefira/)
  showObservations = true
  await page.reload()
  await observed.getByText('Tempo observado por categoria \u00b7 dura\u00e7\u00e3o').waitFor()
  assert.equal(await observed.locator('meter').count(), 3, 'unknown has no bar; measured zero has a zero bar')
  assert.match(await observed.innerText(), /12\/12\/2026 a 18\/12\/2026/)
  assert.match(await observed.innerText(), /1 h 30 min/)
  assert.match(await observed.innerText(), /Categoria neutra\s+0 s/)
  assert.match(await observed.innerText(), /usa cr.dito\s+Sem registro/)
  assert.match(await observed.innerText(), /Nenhum intervalo confirmado/)
  assert.match(await observed.innerText(), /3 tarefas vinculadas; conclus.es sem registro/)
  assert.equal(await observed.getByRole('link', {name:'Abrir objetivo'}).getAttribute('href'),'http://pyxis.localhost/?aba=objetivos')
  assert.equal(await observed.getByRole('link', {name:'URL externa'}).count(),0)
  assert.equal(new URL(page.url()).pathname, '/config/personalidade')
  assert.equal(await tab.getAttribute('aria-current'), 'page')
  assert.equal(await coverage().getAttribute('data-plotted-count'), '1')
  assert.equal(await coverage().locator('polygon').count(),0,'coverage has no rating rings')
  assert.equal(await coverage().locator('circle').count(),6)
  await observed.getByRole('heading',{name:'Mind Vault'}).waitFor()
  await observed.getByText('Ver notas observadas',{exact:true}).click()
  assert.equal(await observed.getByRole('link',{name:'Metadado sintético local'}).getAttribute('href'),'obsidian://open?vault=Fixture&file=Study')
  assert.equal(await observed.getByRole('link',{name:'Link não local de teste'}).count(),0)
  await observed.getByText(/Temas pelas tags.*Rotina de estudo/).waitFor()
  await observed.getByText('Ver notas observadas',{exact:true}).click()
  assert.match(await focus.innerText(), /Hipótese do Mentor/)
  assert.match(await decision.innerText(), /O que você disse/)
  assert.match(await learning.innerText(), /Ainda sem registro/)
  await main.getByRole('button', { name: 'Autoavalia\u00e7\u00e3o' }).click()
  assert.equal(await ratings().getAttribute('data-plotted-count'), '1')
  assert.equal(await ratings().locator('.personal-radar-shape').count(), 0, 'missing notes never become an imputed polygon')
  const overview=main.locator('.personality-alternative')
  assert.match(await overview.innerText(), /Decisões\s+0 \/ 10/)
  assert.match(await overview.innerText(), /Aprendizado\s+Sem nota/)
  await focus.getByRole('button', { name:'Ver fontes' }).click()
  const sources = page.getByRole('dialog', { name: /Fontes de Estilo de trabalho/ })
  assert.match(await sources.innerText(), /Nota local sintética/)
  await page.keyboard.press('Escape')
  await sources.waitFor({ state:'hidden' })
  await focus.getByRole('button', { name:'Editar' }).click()
  const editor = page.getByRole('dialog', { name: /Editar: Estilo de trabalho/ })
  await editor.getByRole('textbox', { name: 'Descrição' }).fill('Prefiro tarefas explícitas nas manhãs.')
  await editor.getByRole('spinbutton', { name: /Nota/ }).fill('7.5')
  await editor.getByRole('button', { name:'Salvar alteração' }).click()
  await editor.getByRole('alert').waitFor()
  assert.equal(await editor.getByRole('textbox').inputValue(), 'Prefiro tarefas explícitas nas manhãs.')
  assert.equal(writes.length, 1, '409 never replays automatically')
  await editor.getByRole('button', { name:'Usar revisão atual' }).click()
  await editor.getByRole('button', { name:'Salvar alteração' }).click()
  await editor.waitFor({ state:'hidden' })
  assert.match(await focus.innerText(), /Corrigido por você/)
  assert.equal(await ratings().getAttribute('data-plotted-count'), '2')
  assert.doesNotMatch(await hypotheses.innerText(), /Talvez prefira/)
  await page.reload()
  await focus.getByText('Prefiro tarefas explícitas nas manhãs.', { exact:true }).waitFor()
  await main.getByRole('button', { name: 'Autoavalia\u00e7\u00e3o' }).click()
  assert.match(await overview.innerText(), /Estilo de trabalho\s+7,5 \/ 10/)
  await focus.getByRole('button', { name:'Refutar' }).click()
  const refute=page.getByRole('dialog', { name:/Refutar: Estilo de trabalho/ })
  await refute.getByRole('button', { name:'Confirmar refutação' }).click()
  await refute.waitFor({state:'hidden'})
  await page.reload()
  await focus.getByText(/O registro foi retirado/).waitFor()
  assert.equal(await coverage().getAttribute('data-plotted-count'), '0')
  assert.equal(await focus.getByRole('button',{name:'Ver fontes'}).count(),0)
  assert.equal(await focus.getByRole('button',{name:'Refutar'}).count(),0)
  assert.equal(writes.length,3)
  assert(writes.every(write => !('weeklyTaskAction' in write)))
  await decision.getByRole('button',{name:'Editar'}).click()
  const decisionEditor=page.getByRole('dialog',{name:/Editar: Decisões/})
  const weeklySelect=decisionEditor.getByRole('combobox',{name:'Quando uma entrega atrasa'})
  await weeklySelect.selectOption('define_done')
  await decisionEditor.getByRole('button',{name:'Salvar alteração'}).click()
  await decisionEditor.waitFor({state:'hidden'})
  assert.deepEqual(Object.keys(writes.at(-1)).sort(),['action','axis','expectedRevision','weeklyTaskAction'])
  assert.equal(writes.at(-1).weeklyTaskAction,'define_done')
  await page.reload()
  await decision.getByText(/Decidir o menor resultado para fechar/).waitFor()
  await decision.getByRole('button',{name:'Editar'}).click()
  assert.equal(await weeklySelect.inputValue(),'define_done')
  await weeklySelect.selectOption('')
  await decisionEditor.getByRole('button',{name:'Salvar alteração'}).click()
  await decisionEditor.waitFor({state:'hidden'})
  assert.equal(writes.at(-1).weeklyTaskAction,null)
  await page.reload()
  await decision.getByText('Decido depois de comparar duas opções.',{exact:true}).waitFor()
  assert.equal(await decision.getByText(/Decidir o menor resultado para fechar/).count(),0)
  assert.equal(writes.length,5)
  assert(reads>=3 && evidenceReads>=3,'F5 re-reads persisted profile and isolated evidence')
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  assert(await main.evaluate(node=>node.scrollWidth<=node.clientWidth+1))
  assert.deepEqual(errors,[])
  await page.screenshot({path:artifacts+'/personality-'+width+'-'+theme+'.png'})
  return { width,height,theme,personality:true, evidenceStates:true,evidenceReads, optionalRating:true,reload:true, correction:true,refutation:true,conflict:true,weeklyPreference:true,reads,writes:writes.length }
}
