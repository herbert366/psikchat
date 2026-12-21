// Disposable Windows acceptance: real Vite/SQLite, synthetic tasks, no official port.
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {cp,mkdir,mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'

import {createRuntimeDatabase} from '../server/runtimeDatabase.mjs'
const [distInput,deps]=process.argv.slice(2)
assert(distInput && deps)
const base=await mkdtemp(path.join(process.env.LOCALAPPDATA,'PsykChat-control-test-'))
const aDir=path.join(base,'A'),bDir=path.join(base,'B'),db=path.join(base,'fixture.sqlite')
const host='psikchat-fixture.localhost'
const fixture=createRuntimeDatabase({dbPath:db,llmClient:{}})
try{await fixture.initialize();await fixture.createChat('Original synthetic fixture')}
finally{fixture.close()}
const reservation=http.createServer()
reservation.listen(0,'127.0.0.1');await once(reservation,'listening')
const port=reservation.address().port
await new Promise(r=>reservation.close(r))
assert.notEqual(port,18863)
const active=new Set()
const hash=data=>createHash('sha256').update(data).digest('hex')
const id=()=>randomBytes(16).toString('hex')
async function wait(fn) {
  for(let i=0;i<160;i++){const result=await fn();if(result)return result;await delay(100)}
  throw Error('Timeout on isolated phase')
}
async function start(folder,dist) {
  await mkdir(folder)
  const html=await readFile(path.join(dist,'index.html'))
  const ref=html.toString('utf8').match(/src="(\/assets\/[^"]+\.js)"/)[1]
  const manifest=path.join(folder,'manifest.json'),generation=id()
  const expectedAsset=hash(await readFile(path.join(dist,ref)))
  await writeFile(manifest,JSON.stringify({generation,port,host,dist,db,dependencies:deps,paused:true,index_sha256:hash(html),asset_sha256:expectedAsset}))
  const child=spawn(process.execPath,['scripts/local-runtime-owner.mjs',manifest],{stdio:['ignore','ignore','pipe'],windowsHide:true,env:{...process.env,OPENROUTER_API_KEY:'fixture-no-inference',OPENROUTER_BASE_URL:'http://127.0.0.1:1'}})
  let errors='';child.stderr.on('data',b=>errors+=String(b));active.add(child)
  const status=async()=>{
    if(child.exitCode!==null)throw Error('Owner exited: '+errors)
    try{
      const receipt=JSON.parse(await readFile(path.join(folder,'status.json'),'utf8'))
      assert.equal(receipt.generation,generation);assert.equal(receipt.pid,child.pid);assert.equal(receipt.port,port)
      return receipt
    }catch(e){if(e.code==='ENOENT')return null;throw e}
  }
  const first=await wait(async()=>{const s=await status();return s?.phase==='held'&&s})
  assert.equal(first.asset_sha256,expectedAsset)
  const pid=Number(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`(Get-NetTCPConnection -State Listen -LocalPort ${port} | Where-Object LocalAddress -eq '127.0.0.1').OwningProcess`],{encoding:'utf8',windowsHide:true,timeout:10000}).trim())
  assert.equal(pid,child.pid)
  assert.equal(await req('/api/health').then(x=>x.status),200)
  assert.equal(hash((await req('/')).body),first.index_sha256)
  return {child,folder,generation,status,htmlHash:hash(html),sequence:0}
}
async function writeCommand(x,cmd) {
  const tmp=path.join(x.folder,'command.tmp')
  await writeFile(tmp,JSON.stringify(cmd),'utf8');await rename(tmp,path.join(x.folder,'command.json'))
}
async function command(x,op,phase){
  const cmd={generation:x.generation,id:id(),op,sequence:++x.sequence}
  await writeCommand(x,cmd)
  return await wait(async()=>{
    if(op==='stop'){
      try {
        const r=JSON.parse(await readFile(path.join(x.folder,'status.json'),'utf8'))
        return r.id===cmd.id && r.phase===phase && r.generation===x.generation && r.pid===x.child.pid && r
      }catch(e) {if(e.code==='ENOENT')return null;throw e}
    }
    const r=await x.status();return r?.id===cmd.id && r.phase===phase && r
  })
}
function req(route,method='GET',body){
  return new Promise((resolve,reject)=>{
    const r=http.request({hostname:'127.0.0.1',port,path:route,method,headers:{Host:host,
      ...(method==='GET'?{}:{Origin:'http://'+host,'Content-Type':'application/json'})},agent:false},res=>{
      const buf=[];res.on('data',x=>buf.push(x));res.on('error',reject)
      res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(buf)}))
    })
    r.on('error',reject);r.end(body)
  })
}
async function stop(x){const exited=once(x.child,'exit');await command(x,'stop','stopped');assert.equal((await exited)[0],0);active.delete(x.child)}
try{
  const variant=path.join(base,'candidate-dist')
  await cp(distInput,variant,{recursive:true})
  const index=path.join(variant,'index.html')
  await writeFile(index,Buffer.concat([await readFile(index),Buffer.from('\n<!-- staged-generation-B -->\n')]))
  const a=await start(aDir,distInput)
  assert.equal((await req('/api/state')).status,503)
  await command(a,'resume','ready')
  assert.equal((await req('/api/chats','POST','{"title":"Synthetic A"}')).status,200)
  await command(a,'freeze','held')
  await writeCommand(a,{generation:a.generation,id:id(),op:'resume',sequence:a.sequence})
  await delay(150)
  assert.equal((await req('/api/chats','POST','{"title":"Do not accept"}')).status,503)
  await stop(a)
  const b=await start(bDir,variant)
  assert.notEqual(b.htmlHash,a.htmlHash)
  await command(b,'resume','ready');assert.equal((await req('/api/state')).status,200)
  await command(b,'freeze','held');await stop(b)
  const rollback=await start(path.join(base,'A-rollback'),distInput)
  assert.equal(rollback.htmlHash,a.htmlHash)
  await command(rollback,'resume','ready')
  const state=JSON.parse((await req('/api/state')).body)
  assert(state.chats.some(x=>x.title==='Synthetic A'))
  assert(!state.chats.some(x=>x.title==='Do not accept'))
  await command(rollback,'freeze','held');await stop(rollback)
  console.log(JSON.stringify({passed:true,owner_pid_verified_for_generations:3,legacy_port_touched:false,old_generation_restored:true,blocked_write_absent:true}))
}finally{
  for(const child of active){if(child.exitCode===null){const done=once(child,'exit');child.kill();await done}}
  await rm(base,{recursive:true,force:true})
}
