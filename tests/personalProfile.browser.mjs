import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { createPersonalProfileHttp } from '../server/personalProfileHttp.mjs'

const require = createRequire(import.meta.url)
const { chromium } = (() => {
  try { return require('playwright') }
  catch { return require(path.join(process.env.APPDATA, 'npm', 'node_modules', 'playwright')) }
})()
const dir = mkdtempSync(path.join(tmpdir(),'psyk-profile-f5-'))
const dbPath = path.join(dir,'psykchat.sqlite')
const db = new DatabaseSync(dbPath)
db.close()
const api = createPersonalProfileHttp({dbPath})
const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8" />
  <title>Fixture do perfil</title>
  <label>Descrição <textarea id="text"></textarea></label>
  <button id="save" type="button" disabled>Salvar perfil</button>
  <output id="status">Carregando</output>
  <script>
    const status = document.querySelector('#status')
    const description = document.querySelector('#text')
    const save = document.querySelector('#save')
    let record
    const read = async () => {
      const response = await fetch('/api/personal-profile', {cache:'no-store'})
      if (!response.ok) throw Error('GET '+response.status)
      const body = await response.json()
      record = body.axes.find(a => a.id === 'decision')
      description.value = record.text ?? ''
      status.value = record.source + ':' + record.revision
    }
    read().then(() => {save.disabled = false}).catch(error => {status.value=error.message})
    save.onclick = async () => {
      const response = await fetch('/api/personal-profile',{
        method:'PATCH', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({axis:'decision', expectedRevision:record.revision,
          action:record.revision===0 ? 'declare' : 'correct',text:description.value}),
      })
      if (!response.ok) {status.value='PATCH '+response.status;return}
      await read()
    }
  </script></html>`
const server = http.createServer((req,res) => {
  if (req.url === '/fixture') {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
    res.end(html)
    return
  }
  return api(req,res)
})
let browser
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  browser=await chromium.launch({headless:true})
  const ctx=await browser.newContext()
  const external=[]
  await ctx.route('**/*',route=>{
    if (new URL(route.request().url()).origin===origin) return route.continue()
    external.push(route.request().url())
    return route.abort()
  })
  const page=await ctx.newPage()
  const apiCodes=[]
  page.on('response',r=>{if(new URL(r.url()).pathname==='/api/personal-profile') apiCodes.push(r.status())})
  await page.goto(origin+'/fixture')
  await page.waitForFunction(()=>document.querySelector('#status').value==='no_data:0')
  const text='Preferência sintética 🦊: leitura e confirmação.'
  await page.getByRole('textbox',{name:'Descrição'}).fill(text)
  await page.getByRole('button',{name:'Salvar perfil'}).click()
  await page.waitForFunction(()=>document.querySelector('#status').value==='declared:1')
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#status').value==='declared:1')
  assert.equal(await page.getByRole('textbox',{name:'Descrição'}).inputValue(),text)
  const correction='Correção explícita: comparar alternativas antes.'
  await page.getByRole('textbox',{name:'Descrição'}).fill(correction)
  await page.getByRole('button',{name:'Salvar perfil'}).click()
  await page.waitForFunction(()=>document.querySelector('#status').value==='corrected:2')
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#status').value==='corrected:2')
  assert.equal(await page.getByRole('textbox',{name:'Descrição'}).inputValue(),correction)
  assert.deepEqual(apiCodes,[200,200,200,200,200,200,200])
  assert.deepEqual(external,[])
  console.log(JSON.stringify({platform:process.platform,browser:'isolated Chromium',reloads:2,apiCalls:apiCodes.length,
    writes:2,finalRevision:2,source:'corrected',externalRequests:0,scope:'HTTP + SQLite in browser fixture; no product UI'}))
} finally {
  await browser?.close()
  server.closeAllConnections()
  if (server.listening) await new Promise(resolve=>server.close(resolve))
  rmSync(dir,{recursive:true,force:true})
}
