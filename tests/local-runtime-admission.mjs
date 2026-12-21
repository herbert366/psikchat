import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdtemp,readFile,rename,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import test from 'node:test'
import {createLocalRuntimeAdmission} from '../scripts/local-runtime-admission.mjs'

const defer = () => {let resolve;const promise=new Promise(r=>{resolve=r});return {promise,resolve}}
async function fixture(fn,run) {
  const gate=createLocalRuntimeAdmission(fn)
  const server=http.createServer(gate.request)
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const url='http://127.0.0.1:'+server.address().port
  try {await run(gate,url)}
  finally {await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
}

test('seals admission, drains existing work, and retains the same generation on rollback', async()=>{
  const inFlight=defer(),finish=defer()
  let writes=0, started=0
  const folder=await mkdtemp(join(tmpdir(),'psikchat-admission-fixture-'))
  const generation=join(folder,'generation.txt')
  async function promote(contents) {
    const staged=join(folder,'stage.txt')
    await writeFile(staged,contents,{flag:'wx'})
    await rename(staged,generation)
  }
  await promote('A')
  try {await fixture(async(req,res)=>{
    started++
    if(req.url==='/write'){inFlight.resolve();await finish.promise;writes++}
    res.end(await readFile(generation))
  },async(gate,url)=>{
    const old=fetch(url+'/write',{method:'POST'})
    try {
      await inFlight.promise
      const lease=gate.freeze()
      assert.deepEqual(gate.status(),{accepting:false,active:1})
      assert.throws(()=>gate.freeze())
      assert.throws(()=>gate.resume(Symbol('not owner')))
      assert.throws(()=>gate.resume(lease),/draining/)
      assert.equal((await fetch(url+'/write',{method:'POST'})).status,503)
      assert.equal(started,1)
      finish.resolve();await gate.waitForIdle(lease)
      assert.equal(await (await old).text(),'A')
      assert.equal(writes,1)
      // Fixture controller has exclusive lease until restoration proof.
      await promote('bad candidate')
      assert.notEqual(await readFile(generation,'utf8'),'expected candidate')
      assert.equal((await fetch(url)).status,503)
      await promote('A')
      assert.equal(await readFile(generation,'utf8'),'A')
      gate.resume(lease)
      assert.equal(await (await fetch(url)).text(),'A')
      assert.equal(writes,1)
    } finally {finish.resolve();await old.catch(()=>{})}
  })} finally {await rm(folder,{recursive:true,force:true})}
})

test('client disconnect is not proof that an async write stopped',async()=>{
  const inFlight=defer(),finish=defer()
  let writes=0
  await fixture(async(_req,res)=>{
    inFlight.resolve()
    await finish.promise
    writes++
    if(!res.destroyed)res.end('done')
  },async(gate,url)=>{
    const client=http.get(url);client.on('error',()=>{})
    try {
      await inFlight.promise
      const lease=gate.freeze()
      const closed=once(client,'close')
      client.destroy()
      await closed.catch(()=>{})
      assert.deepEqual(gate.status(),{accepting:false,active:1})
      finish.resolve()
      await gate.waitForIdle(lease)
      assert.equal(writes,1)
      assert.deepEqual(gate.status(),{accepting:false,active:0})
    } finally {finish.resolve()}
  })
})

test('return from listener does not finish a delayed response',async()=>{
  const inFlight=defer(),finish=defer()
  await fixture((_req,res)=>{inFlight.resolve();void finish.promise.then(()=>res.end('done'))},async(gate,url)=>{
    const old=fetch(url)
    try {
      await inFlight.promise
      const lease=gate.freeze()
      assert.equal(gate.status().active,1)
      finish.resolve();await gate.waitForIdle(lease)
      assert.equal(await (await old).text(),'done')
      assert.equal(gate.status().active,0)
    } finally {finish.resolve();await old.catch(()=>{})}
  })
})
