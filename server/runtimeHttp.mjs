import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { createRuntimeDatabase } from './runtimeDatabase.mjs'
import { ACTIVE_TEXT_MODEL } from './modelPolicy.mjs'
import { createWeeklyAuditReader, weeklyAuditHandler, readWeeklyTaskContext } from './weeklyAudit.mjs'
import { handleCounselorConsultation } from './counselorHttp.mjs'
import { handleLocalMemoryEntries } from './localMemoryEntries.mjs'
import { createPersonalProfileHttp } from './personalProfileHttp.mjs'
import { readMentorProfileSignals, readWeeklyMentorPreferences } from './personalProfile.mjs'
import { readWeeklyArchiveCandidates } from './weeklyLocalAdapters.mjs'
import { publicChatOperation, publicChatState, publicConversation } from './chatIdentity.mjs'
import { createPublicMemoryProjection } from './memoryIdentity.mjs'
import { isPrivateMemorySurface } from './memoryLifecycle.mjs'
import { handleMentorInterview } from './mentorInterviewHttp.mjs'
import { handleMentorIntervention } from './mentorInterventionHttp.mjs'

function sendJson(response, statusCode, body) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  })
  response.end(JSON.stringify(body))
}

function sendPrivateMemoryJson(response,status,body) {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'}).end(JSON.stringify(body))
}

function sendNdjson(response, body) {
  response.write(`${JSON.stringify(body)}\n`)
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) {
    chunks.push(chunk)
  }

  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  catch {
    return {}
  }
}

async function mutateLocalMemoryEntry(dbPath,request,response,url,encodedId) {
  if(!isPrivateMemorySurface(request,url))return sendPrivateMemoryJson(response,403,{error:'local_memory_settings_required'})
  if(request.headers['content-type']?.split(';')[0].trim().toLowerCase()!=='application/json')
    return sendPrivateMemoryJson(response,415,{error:'json_required'})
  const max=64*1024
  const tooLarge=()=>response.writeHead(413,{'Cache-Control':'no-store',Connection:'close'}).end()
  if(Number(request.headers['content-length'])>max)return tooLarge()
  let body, id
  try{
    const chunks=[];let size=0
    for await(const chunk of request.iterator({destroyOnReturn:false})){
      size+=chunk.length
      if(size>max)return tooLarge()
      chunks.push(chunk)
    }
    body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
    id=decodeURIComponent(encodedId)
  }catch{return sendPrivateMemoryJson(response,400,{error:'invalid_memory_entry_request'})}
  if(!body||Array.isArray(body)||!/^archive:[a-f0-9]{64}:[1-9][0-9]{0,7}$/.test(id)||
     !['edit','archive','restore','delete'].includes(body.action)||
     Object.keys(body).some(k=>!['action','text','expectedRevision'].includes(k))||
     !Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||
     (body.action==='edit'?(typeof body.text!=='string'||!body.text.trim()||!body.text.isWellFormed()):Object.hasOwn(body,'text')))
    return sendPrivateMemoryJson(response,400,{error:'invalid_memory_entry_request'})
  try{
    const {manageLocalMemoryEntry}=await import('./localMemoryEntries.mjs')
    const db=new DatabaseSync(dbPath,{timeout:2000})
    try{
      const result=manageLocalMemoryEntry(db,id,body)
      const status={updated:200,not_found:404,conflict:409,invalid:400}[result.status]
      if(!status)throw new Error('invalid_mutation_status')
      return sendPrivateMemoryJson(response,status,result)
    }finally{db.close()}
  }catch{return sendPrivateMemoryJson(response,500,{error:'local_memory_entry_change_failed'})}
}

async function handleRequest(dbPath, runtimeDb, serveWeeklyAudit, consultCounselor, servePersonalProfile, request, response) {
  const method = request.method ?? 'GET'
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)

  if (await handleMentorInterview(request,response,url,runtimeDb)) return
  if (await handleMentorIntervention(request,response,url,runtimeDb)) return

  if (url.pathname === '/api/auditor/semana') return serveWeeklyAudit(request, response)
  if (url.pathname === '/api/counselor/consult') return handleCounselorConsultation(request, response, url, consultCounselor)

  if (url.pathname === '/api/personal-profile') return servePersonalProfile(request, response, url)
  if (url.pathname === '/api/memory-imports/entries') return handleLocalMemoryEntries(dbPath, request, response, url)

  const importedEntry = url.pathname.match(/^\/api\/memory-imports\/entries\/([^/]+)$/)
  if (method==='PATCH'&&importedEntry) return mutateLocalMemoryEntry(dbPath,request,response,url,importedEntry[1])

  if (method === 'OPTIONS') {
    sendJson(response, 204, {})
    return
  }

  const resolveConversation = (reference) => {
    const id = runtimeDb.resolveChatReference(reference)
    if (id === null) sendJson(response, 404, { error: 'Conversation not found' })
    return id
  }

  const memoryProjection = createPublicMemoryProjection(runtimeDb.getPublicMemoryUuid)
  const publicOperation = result => memoryProjection.operation(publicChatOperation(result))
  const resolveMemory = reference => {
    const id = runtimeDb.resolveMemoryReference(reference)
    if (id === null) sendJson(response, 404, { error: 'Memory not found' })
    return id
  }

  try {
    if (method === 'GET' && url.pathname === '/api/health') {
      sendJson(response, 200, { ok: true })
      return
    }

    if (method === 'GET' && url.pathname === '/api/model') {
      sendJson(response, 200, { model: ACTIVE_TEXT_MODEL.id, providers: ACTIVE_TEXT_MODEL.providers })
      return
    }

    if (method === 'GET' && url.pathname === '/api/memory-imports') {
      const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
      try {
        const { listLocalMemoryImports } = await import('./localMemoryImport.mjs')
        const db = new DatabaseSync(dbPath, { readOnly: true })
        let imports
        try { imports = listLocalMemoryImports(db) }
        finally { db.close() }
        response.writeHead(200, headers).end(JSON.stringify({ imports }))
      } catch {
        response.writeHead(500, headers).end(JSON.stringify({ error: 'memory_import_metadata_unavailable' }))
      }
      return
    }

    if (method === 'GET' && url.pathname === '/api/state') {
      sendJson(response, 200, memoryProjection.state(publicChatState(runtimeDb.listState())))
      return
    }

    if (method === 'POST' && url.pathname === '/api/chats') {
      const body = await readBody(request)
      sendJson(response, 200, publicOperation(await runtimeDb.createChat(body.title)))
      return
    }

    if (method === 'POST' && url.pathname === '/api/reset') {
      sendJson(response, 200, publicOperation(runtimeDb.resetApp()))
      return
    }

    const conversationMatch = url.pathname.match(/^\/api\/chats\/([^/]+)$/)
    if (conversationMatch && method === 'GET') {
      const id = resolveConversation(conversationMatch[1])
      if (id !== null) sendJson(response, 200, { chat: memoryProjection.chat(publicConversation(runtimeDb.getChat(id))) })
      return
    }

    const chatTitleMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/title$/)
    if (method === 'PATCH' && chatTitleMatch) {
      const body = await readBody(request)
      const id = resolveConversation(chatTitleMatch[1])
      if (id !== null) sendJson(response, 200, publicOperation(runtimeDb.renameChat(id, body.title ?? 'Novo chat')))
      return
    }

    const chatPinMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/toggle-pin$/)
    if (method === 'POST' && chatPinMatch) {
      const id = resolveConversation(chatPinMatch[1])
      if (id !== null) sendJson(response, 200, publicOperation(runtimeDb.toggleChatPinned(id)))
      return
    }

    if (method === 'DELETE' && conversationMatch) {
      const id = resolveConversation(conversationMatch[1])
      if (id !== null) sendJson(response, 200, publicOperation(runtimeDb.deleteChat(id)))
      return
    }

    const chatMessageMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages$/)
    if (method === 'POST' && chatMessageMatch) {
      const body = await readBody(request)
      const id = resolveConversation(chatMessageMatch[1])
      if (id !== null) sendJson(response, 200, publicOperation(await runtimeDb.sendUserMessage(id, body.text ?? '')))
      return
    }

    const chatMessageStreamMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages\/stream$/)
    if (method === 'POST' && chatMessageStreamMatch) {
      const body = await readBody(request)
      const id = resolveConversation(chatMessageStreamMatch[1])
      if (id === null) return
      response.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      })

      const result = await runtimeDb.sendUserMessageStream(id, body.text ?? '', (event) => {
        sendNdjson(response, { ...publicOperation(event), done: false })
      })

      sendNdjson(response, { ...publicOperation(result), done: true })
      response.end()
      return
    }

    const chatRatingMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages\/([^/]+)\/rating$/)
    if (method === 'POST' && chatRatingMatch) {
      const body = await readBody(request)
      const id = resolveConversation(chatRatingMatch[1])
      if (id !== null) sendJson(response, 200, publicOperation(await runtimeDb.rateAssistantMessage(id, chatRatingMatch[2], body.rating ?? 0)))
      return
    }

    if (method === 'POST' && url.pathname === '/api/memories') {
      const body = await readBody(request)
      const chatId = body.chatId == null ? null : resolveConversation(body.chatId)
      if (body.chatId != null && chatId === null) return
      sendJson(response, 200, publicOperation(await runtimeDb.createMemory(body.text ?? '', { chatId })))
      return
    }

    if (method === 'POST' && url.pathname === '/api/memories/embedding-similarity') {
      const body = await readBody(request)
      sendJson(response, 200, memoryProjection.similarity(await runtimeDb.inspectMemoryEmbeddingSimilarity(body.text ?? '', {
        page: body.page,
        pageSize: body.pageSize,
      })))
      return
    }

    if (method === 'GET' && url.pathname === '/api/memories/archived') {
      if (!isPrivateMemorySurface(request,url)) return sendPrivateMemoryJson(response,403,{error:'local_memory_settings_required'})
      return sendPrivateMemoryJson(response,200,{memories:runtimeDb.listArchivedMemories()})
    }

    const memoryUpdateMatch = url.pathname.match(/^\/api\/memories\/([^/]+)$/)
    if (method === 'PATCH' && memoryUpdateMatch) {
      const body = await readBody(request)
      if (body && Object.hasOwn(body,'archived')) {
        if (!isPrivateMemorySurface(request,url)) return sendPrivateMemoryJson(response,403,{error:'local_memory_settings_required'})
        if (typeof body.archived!=='boolean' || Object.keys(body).length!==1)
          return sendPrivateMemoryJson(response,400,{error:'invalid_memory_archive_request'})
        const {found,state}=runtimeDb.setMemoryArchived(memoryUpdateMatch[1],body.archived)
        if(!found)return sendPrivateMemoryJson(response,404,{error:'memory_not_found'})
        return sendPrivateMemoryJson(response,200,publicOperation({state}))
      }
      const id = resolveMemory(memoryUpdateMatch[1])
      if (id === null) return
      sendJson(response, 200, publicOperation(await runtimeDb.updateMemory(id, body?.text ?? '')))
      return
    }

    if (method === 'DELETE' && memoryUpdateMatch) {
      const {found,state}=runtimeDb.deleteLibraryMemory(memoryUpdateMatch[1],isPrivateMemorySurface(request,url))
      return found ? sendJson(response,200,publicOperation({state}))
        : sendJson(response,404,{error:'Memory not found'})
    }

    sendJson(response, 404, { error: 'Not found' })
  }
  catch (error) {
    sendJson(response, 500, { error: error instanceof Error ? error.message : 'Erro interno' })
  }
}

export async function createPsykChatRuntime({ dbPath, consultCounselor, weeklyCounselorLens, llmClient, collectAudit, taskContext = readWeeklyTaskContext } = {}) {
  if (!dbPath) throw new TypeError('db_path_required')
  const readWeeklyAudit = createWeeklyAuditReader(collectAudit)
  const runtimeDb = createRuntimeDatabase({
    dbPath, llmClient, readWeeklyAudit, readWeeklyTaskContext: taskContext,
    readWeeklyMentorProfile: ({ axes } = {}) => ({
      signals: readMentorProfileSignals({ dbPath, axes }),
      preferences: readWeeklyMentorPreferences({ dbPath }),
    }),
    readWeeklyArchiveCandidates: ({ terms, limit } = {}) => readWeeklyArchiveCandidates({ dbPath, terms, limit }),
    ...(typeof consultCounselor === 'function' && typeof weeklyCounselorLens === 'string' && weeklyCounselorLens
      ? { readWeeklyCounselor: ({ terms, maxBytes, maxPassages }) => consultCounselor({ lensId: weeklyCounselorLens, terms, maxBytes, maxPassages }) } : {}),
  })
  try {
    await runtimeDb.initialize()
  } catch (error) {
    runtimeDb.close()
    throw error
  }
  const audit = weeklyAuditHandler(readWeeklyAudit)
  const servePersonalProfile = createPersonalProfileHttp({ dbPath, readWeeklyAudit })
  const server = http.createServer(handleRequest.bind(null, dbPath, runtimeDb, audit, consultCounselor, servePersonalProfile))
  return { server, runtimeDb }
}
