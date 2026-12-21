// @vitest-environment node
import {afterEach,expect,test,vi} from 'vitest'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createApiDataSource,type MentorInterventionPlan,type MentorInterventionWrite} from '../src/dataSource'
import {createPsykChatRuntime} from '../server/runtimeHttp.mjs'

const rawFetch=globalThis.fetch
const plan:MentorInterventionPlan={
  objective:'Marcador privado de teste',
  action:'Abrir "seção" ou \\ alternar? Café, e\u0301, 中文, 🚀',
  hypothesis:'A ação talvez ajude.', criterion:'Sessão iniciada.',reviewOn:'2026-12-27',
}
const command=(type:'propose'|'amend',expectedRevision:number,p=plan):MentorInterventionWrite=>
  ({type,expectedRevision,operationId:randomUUID(),plan:p})
const fixtures:Array<()=>Promise<void>>=[]
afterEach(async()=>{
  vi.unstubAllGlobals()
  for(const cleanup of fixtures.splice(0))await cleanup()
})
async function fixture() {
  const folder=mkdtempSync(join(tmpdir(),'psyk-intervention-browser-adapter-'))
  const modelCalls:unknown[]=[]
  const runtime=await createPsykChatRuntime({
    dbPath:join(folder,'test.sqlite'),
    collectAudit:async()=>{throw Error('not expected')},
    taskContext:async()=>{throw Error('not expected')},
    llmClient:{
      async embed(input:unknown){modelCalls.push(input);return [1,0]},
      async generateText(input:unknown,{stage}: {stage?:string}={}){modelCalls.push(input);return stage==='reply'?'Resposta sintética.':'[]'},
    },
  })
  fixtures.push(async()=>{
    await new Promise<void>((resolve,reject)=>runtime.server.close((error:unknown)=>error?reject(error):resolve()))
    runtime.runtimeDb.close()
    rmSync(folder,{recursive:true,force:true})
  })
  await new Promise<void>((resolve,reject)=>runtime.server.listen(0,'127.0.0.1',resolve).once('error',reject))
  const origin='http://127.0.0.1:'+runtime.server.address().port
  async function seed() {
    const post=(path:string,data:object)=>rawFetch(origin+path,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
    })
    const {chat}=await (await post('/api/chats',{title:'Fixture'})).json()
    const {assistantMessage}=await (await post('/api/chats/'+chat.id+'/messages',{text:'Mensagem de teste.'})).json()
    return {chatId:chat.id as string,turnId:assistantMessage.id as string}
  }
  const a=await seed()
  const b=await seed()
  const api=createApiDataSource(origin)
  const calls:{url:string;method:string;body:string|null}[]=[]
  let dropNext=false, misrouteNext=false
  let afterCommit:(()=>void)|undefined
  vi.stubGlobal('fetch',async (url:string,opts:RequestInit={})=>{
    expect(url.startsWith(origin+'/api/chats/')).toBe(true)
    expect(url.endsWith('/mentor-intervention')).toBe(true)
    expect(opts).toMatchObject({cache:'no-store',mode:'same-origin',credentials:'same-origin',redirect:'error'})
    const headers=new Headers(opts.headers)
    expect(headers.get('X-PsykChat-Surface')).toBe('mentor-intervention')
    // Node has no document origin. Supply the headers Chromium provides on
    // the same-origin endpoint; still traverse real routing and SQLite.
    headers.set('Sec-Fetch-Site','same-origin')
    if (opts.method==='POST')headers.set('Origin',origin)
    calls.push({url,method:opts.method??'GET',body:typeof opts.body==='string'?opts.body:null})
    const replacement=misrouteNext?url.replace(b.chatId,a.chatId).replace(b.turnId,a.turnId):url
    misrouteNext=false
    const res=await rawFetch(replacement,{...opts,headers})
    if(dropNext&&opts.method==='POST'){
      dropNext=false
      expect(res.status).toBe(200)
      await res.arrayBuffer()
      throw new TypeError('Response dropped after authoritative commit')
    }
    if(afterCommit&&opts.method==='POST'){
      const callback=afterCommit;afterCommit=undefined
      expect(res.status).toBe(200)
      await res.arrayBuffer()
      callback()
      return Response.json({status:'applied',revision:1,state:'proposed',replayed:false})
    }
    return res
  })
  return {a,b,api,calls,modelCalls,dropNext:()=>{dropNext=true},misrouteNext:()=>{misrouteNext=true},
    afterCommit:(callback:()=>void)=>{afterCommit=callback}}
}
test('opening and F5 only read, and a consented plan survives exact Unicode and scope',async()=>{
  const {a,b,api,calls,modelCalls}=await fixture()
  const initialModelCalls=modelCalls.length
  expect(await api.loadMentorIntervention!(a.chatId,a.turnId)).toBe(null)
  expect(await api.loadMentorIntervention!(a.chatId,a.turnId)).toBe(null)
  expect(calls.map(x=>x.method)).toEqual(['GET','GET'])
  const written=await api.writeMentorIntervention!(a.chatId,a.turnId,command('propose',0))
  expect(written).toMatchObject({kind:'confirmed',receipt:{status:'applied',replayed:false,revision:1},
    readback:{kind:'observed',record:{source:{chatUuid:a.chatId,turnUuid:a.turnId}}}})
  const record=await api.loadMentorIntervention!(a.chatId,a.turnId)
  expect(record?.plan).toEqual({...plan,hypothesisKind:'hypothesis'})
  expect(await api.loadMentorIntervention!(b.chatId,a.turnId)).toBe(null)
  expect(modelCalls.length).toBe(initialModelCalls)
})
test('lost response with same-looking readback is uncertain; explicit same-intent replay confirms once',async()=>{
  const {a,api,calls,dropNext}=await fixture()
  const edit=command('propose',0)
  dropNext()
  const uncertain=await api.writeMentorIntervention!(a.chatId,a.turnId,edit)
  expect(uncertain).toMatchObject({kind:'uncertain',readback:{kind:'observed',record:{plan:{action:plan.action},revision:1}}})
  expect(uncertain).not.toHaveProperty('receipt')
  expect(calls.map(x=>x.method)).toEqual(['POST','GET'])
  const retry=await api.writeMentorIntervention!(a.chatId,a.turnId,edit)
  expect(retry).toMatchObject({kind:'confirmed',receipt:{status:'applied',revision:1,replayed:true},
    readback:{kind:'observed',record:{revision:1,history:[{type:'propose',revision:1}]}}})
  const writes=calls.filter(x=>x.method==='POST')
  expect(writes).toHaveLength(2)
  expect(writes[0]).toEqual(writes[1])
})
test('409 returns only observed conflict, even if another intent already made the same change',async()=>{
  const {a,api,calls}=await fixture()
  await api.writeMentorIntervention!(a.chatId,a.turnId,command('propose',0))
  const edited={...plan,action:'Revisei a ação.'}
  await api.writeMentorIntervention!(a.chatId,a.turnId,command('amend',1,edited))
  calls.length=0
  const stale=await api.writeMentorIntervention!(a.chatId,a.turnId,command('amend',1,edited))
  expect(stale).toMatchObject({kind:'conflict',readback:{kind:'observed',record:{revision:2,
    plan:{action:'Revisei a ação.'},history:[{type:'propose'},{type:'amend'}]}}})
  expect(stale).not.toHaveProperty('receipt')
  expect(calls.map(x=>x.method)).toEqual(['POST','GET'])
})
test('prior cancellation never writes and a crossed readback never leaves its scope',async()=>{
  const {a,b,api,calls,misrouteNext}=await fixture()
  const controller=new AbortController()
  controller.abort()
  expect(await api.writeMentorIntervention!(a.chatId,a.turnId,command('propose',0),controller.signal))
    .toEqual({kind:'uncertain',readback:{kind:'unavailable'}})
  expect(calls).toEqual([])
  await api.writeMentorIntervention!(a.chatId,a.turnId,command('propose',0))
  misrouteNext()
  await expect(api.loadMentorIntervention!(b.chatId,b.turnId)).rejects.toThrow('inválido')
  expect(await api.loadMentorIntervention!(b.chatId,b.turnId)).toBe(null)
})

test('late receipt after navigation is not published by the canceled scope',async()=>{
  const {a,b,api,calls,afterCommit}=await fixture()
  const controller=new AbortController()
  afterCommit(()=>controller.abort())
  expect(await api.writeMentorIntervention!(a.chatId,a.turnId,command('propose',0),controller.signal))
    .toEqual({kind:'uncertain',readback:{kind:'unavailable'}})
  expect(calls.map(x=>x.method)).toEqual(['POST'])
  expect(await api.loadMentorIntervention!(b.chatId,b.turnId)).toBe(null)
  expect(await api.loadMentorIntervention!(a.chatId,a.turnId)).toMatchObject({revision:1,state:'proposed'})
})
