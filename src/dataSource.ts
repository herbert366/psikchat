import type { ArchivedMemory, ImportedMemoryAction, Chat, LocalMemoryArchiveEntry, Memory, MemoryEmbeddingSimilarityPage, MemoryEvent, Message, PersonalAxis, PersonalAxisEdit, PersonalAxisEditResult, PersonalEvidence, PersonalProfile, WeeklyTaskAction } from './appTypes'

export type AppSnapshot = {
  chats: Chat[]
  memories: Memory[]
}

export type StateResult = { state: AppSnapshot }
export type SendMessageResult = StateResult & { userMessage: Message | null; assistantMessage: Message | null }
export type CreateChatResult = StateResult & { chat: Chat | null }
export type CreateMemoryResult = StateResult & { memoryEvent: MemoryEvent; eventMessage: Message | null }
export type SendMessageStreamEvent = SendMessageResult & { done: boolean }

export type MentorInterviewState = {
  status: 'open' | 'none' | 'skipped' | 'saved' | 'unchanged'
  correction?: {turnId:string}
  offer?: {kind:'weekly_task_action'; id:string; turnId:string; canSkip:boolean;
    presentation?:'correction'; options:{value:WeeklyTaskAction;label:string}[]}
}
export type MentorInterviewWrite =
  | {offerId:string;action:'skip'}
  | {offerId:string;action:'remember';choice:WeeklyTaskAction}

// The private ledger, not the public transcript, owns intervention records.
export type MentorInterventionPlan = {
  action:string; objective?:string; hypothesis?:string; criterion?:string; reviewOn?:string
}
type InterventionMutation = {operationId:string;expectedRevision:number}
export type MentorInterventionWrite = InterventionMutation & (
  | {type:'propose'|'accept_plan'|'amend';plan:MentorInterventionPlan}
  | {type:'accept'|'refuse'|'attempt'|'withdraw'|'no_feedback'|'erase'}
  | {type:'feedback';feedback:string}
)
const interventionTransitions = {
  propose:'proposed', accept_plan:'accepted', amend:'proposed', accept:'accepted', refuse:'refused',
  attempt:'attempted', withdraw:'withdrawn', no_feedback:'no_feedback', feedback:'feedback_recorded',
} as const
type InterventionLedgerState = typeof interventionTransitions[keyof typeof interventionTransitions]
export type MentorInterventionRecord = {
  status:'available'; id:string; revision:number; state:InterventionLedgerState
  source:{kind:'assistant_turn';chatUuid:string;turnUuid:string}
  plan:MentorInterventionPlan & {hypothesisKind?:'hypothesis'}
  feedback:{kind:'self_report';text:string}|null
  history:{type:MentorInterventionWrite['type'];state:InterventionLedgerState;revision:number;recordedAt:string}[]
}
type MentorInterventionReadback =
  | {kind:'observed';record:MentorInterventionRecord|null}
  | {kind:'unavailable'}
type InterventionReceipt =
  | {status:'applied';revision:number;state:InterventionLedgerState;replayed:boolean}
  | {status:'erased'}
export type MentorInterventionResult =
  | {kind:'confirmed';receipt:InterventionReceipt;readback:MentorInterventionReadback}
  | {kind:'conflict';readback:MentorInterventionReadback}
  | {kind:'uncertain';readback:MentorInterventionReadback}
  | {kind:'rejected';status:number}

export type AppDataSource = {
  loadMentorInterventionDraft?: (chatId:string,turnId:string,signal?:AbortSignal)=>Promise<{action:string;task:{id:number;title:string}}|null>
  loadMentorIntervention?: (chatId:string, turnId:string, signal?:AbortSignal) => Promise<MentorInterventionRecord|null>
  writeMentorIntervention?: (chatId:string, turnId:string, edit:MentorInterventionWrite, signal?:AbortSignal) => Promise<MentorInterventionResult>
  loadMentorInterview?: (chatId:string, signal?:AbortSignal) => Promise<MentorInterviewState>
  openMentorInterviewCorrection?: (chatId:string, turnId:string, signal?:AbortSignal) => Promise<MentorInterviewState>
  decideMentorInterview?: (chatId:string, turnId:string, edit:MentorInterviewWrite) => Promise<{status:'skipped'|'saved'|'unchanged'}>
  loadPersonalEvidence?: (signal?: AbortSignal) => Promise<{ evidence: PersonalEvidence }>
  loadPersonalProfile?: (signal?: AbortSignal) => Promise<PersonalProfile>
  updatePersonalAxis?: (edit: PersonalAxisEdit, signal?: AbortSignal) => Promise<PersonalAxisEditResult>
  loadLocalMemoryArchive?: (signal?: AbortSignal) => Promise<{ entries: LocalMemoryArchiveEntry[] }>
  loadArchivedMemories?: (signal?: AbortSignal) => Promise<{ memories: ArchivedMemory[] }>
  setMemoryArchived?: (id: string, archived: boolean) => Promise<StateResult>
  mutateImportedMemory?: (id: string, change: {action: ImportedMemoryAction; text?: string; expectedRevision: number}) => Promise<{status: string; entry?: LocalMemoryArchiveEntry}>
  loadState: () => Promise<AppSnapshot>
  resolveConversation?: (reference: string, signal?: AbortSignal) => Promise<Chat | null>
  sendUserMessage: (chatId: string, text: string) => Promise<SendMessageResult>
  sendUserMessageStream: (chatId: string, text: string, onEvent: (event: SendMessageStreamEvent) => void) => Promise<SendMessageResult>
  createMemory: (text: string, chatId?: string | null) => Promise<CreateMemoryResult>
  inspectMemoryEmbeddingSimilarity: (text: string, page: number, pageSize: number) => Promise<MemoryEmbeddingSimilarityPage>
  updateMemory: (memoryId: string, text: string) => Promise<StateResult>
  deleteMemory: (memoryId: string, fromSettings?: boolean) => Promise<StateResult>
  rateAssistantMessage: (chatId: string, messageId: string, rating: -1 | 1) => Promise<StateResult>
  createChat: (title?: string) => Promise<CreateChatResult>
  renameChat: (chatId: string, title: string) => Promise<StateResult>
  toggleChatPinned: (chatId: string) => Promise<StateResult>
  deleteChat: (chatId: string) => Promise<StateResult>
  resetApp: () => Promise<CreateChatResult>
}

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8787').replace(/\/$/, '')

class StateRequestError extends Error {
  readonly status: number
  readonly payload: unknown
  constructor(message: string, status: number, payload: unknown) {
    super(message)
    this.status = status
    this.payload = payload
  }
}

export function isMentorInterviewStale(error:unknown):boolean {
  return error instanceof StateRequestError && error.status===409 &&
    (error.payload as {status?:string}|null)?.status==='stale_offer'
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })

  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const message = typeof payload?.error === 'string' ? payload.error : `Falha ao chamar ${url}`
    throw new StateRequestError(message, response.status, payload)
  }

  return payload as T
}

async function requestStream<T>(url: string, init: RequestInit, onEvent: (event: T) => void): Promise<T> {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
    ...init,
  })

  if (!response.ok) {
    const payload = await response.json().catch(() => ({}))
    const message = typeof payload?.error === 'string' ? payload.error : `Falha ao chamar ${url}`
    throw new Error(message)
  }

  if (!response.body) {
    throw new Error('Streaming indisponivel nesta resposta.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let lastEvent: T | null = null

  while (true) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })

    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const event = JSON.parse(trimmed) as T
      lastEvent = event
      onEvent(event)
    }

    if (done) break
  }

  if (buffer.trim()) {
    const event = JSON.parse(buffer.trim()) as T
    lastEvent = event
    onEvent(event)
  }

  if (!lastEvent) {
    throw new Error('Nenhum evento foi recebido do servidor.')
  }

  return lastEvent
}

const privateInterventionRequest:RequestInit={
  cache:'no-store', credentials:'same-origin', redirect:'error', mode:'same-origin',
  headers:{'X-PsykChat-Surface':'mentor-intervention'},
}
const interventionPath=(chatId:string,turnId:string)=>
  `/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(turnId)}/mentor-intervention`

// A failed transport says nothing about commit. Only a matching command
// receipt (including an identical replay) confirms this caller's intent.
function matchingInterventionReceipt(receipt:InterventionReceipt,edit:MentorInterventionWrite) {
  if(edit.type==='erase')return receipt.status==='erased'
  return receipt.status==='applied' && receipt.revision===edit.expectedRevision+1 &&
    receipt.state===interventionTransitions[edit.type] && typeof receipt.replayed==='boolean'
}

export function createApiDataSource(apiBaseUrl = API_BASE_URL): AppDataSource {
  const requestFromApi = <T>(pathname: string, init?: RequestInit) => request<T>(`${apiBaseUrl}${pathname}`, init)

  const loadMentorIntervention:NonNullable<AppDataSource['loadMentorIntervention']>=async(chatId,turnId,signal)=>{
    try {
      const record=await requestFromApi<MentorInterventionRecord>(interventionPath(chatId,turnId),{
        ...privateInterventionRequest,signal,
      })
      signal?.throwIfAborted()
      if(record?.status!=='available'||record.source?.kind!=='assistant_turn'||
        record.source.chatUuid!==chatId.toLowerCase()||record.source.turnUuid!==turnId.toLowerCase()||
        record.id!==record.source.turnUuid||!Number.isSafeInteger(record.revision)||record.revision<1||
        !(Object.values(interventionTransitions) as string[]).includes(record.state)||
        typeof record.plan?.action!=='string'){
        throw new Error('Registro de intervenção inválido.')
      }
      return record
    } catch(error) {
      if(error instanceof StateRequestError && error.status===404 &&
        (error.payload as {status?:unknown}|null)?.status==='not_found')return null
      throw error
    }
  }
  return {
    loadMentorIntervention,
    async loadMentorInterventionDraft(chatId,turnId,signal){
      const value=await requestFromApi<{status:'none'}|{status:'draft';action:string;task:{id:number;title:string}}>(
        interventionPath(chatId,turnId)+'/draft',{...privateInterventionRequest,signal})
      signal?.throwIfAborted()
      if(value.status==='none')return null
      if(value.status!=='draft'||typeof value.action!=='string'||!value.action.trim()||!value.task||
         !Number.isSafeInteger(value.task.id)||typeof value.task.title!=='string'||!value.task.title.trim())
        throw new Error('Não consegui ler a proposta.')
      return {action:value.action,task:value.task}
    },
    async writeMentorIntervention(chatId,turnId,edit,signal) {
      const readback=async():Promise<MentorInterventionReadback>=>{
        if(signal?.aborted)return {kind:'unavailable'}
        try { return {kind:'observed',record:await loadMentorIntervention(chatId,turnId,signal)} }
        catch {return {kind:'unavailable'}}
      }
      if(signal?.aborted)return {kind:'uncertain',readback:{kind:'unavailable'}}
      let receipt:InterventionReceipt
      try {
        receipt=await requestFromApi<InterventionReceipt>(interventionPath(chatId,turnId),{
          ...privateInterventionRequest,method:'POST',body:JSON.stringify(edit),signal,
        })
      } catch(error) {
        if(error instanceof StateRequestError){
          if(error.status===409)return {kind:'conflict',readback:await readback()}
          if(error.status>=400&&error.status<500)return {kind:'rejected',status:error.status}
        }
        return {kind:'uncertain',readback:await readback()}
      }
      if(signal?.aborted||!receipt||!matchingInterventionReceipt(receipt,edit))return {kind:'uncertain',readback:await readback()}
      return {kind:'confirmed',receipt,readback:await readback()}
    },
    loadMentorInterview: (chatId,signal) => requestFromApi<MentorInterviewState>(`/api/chats/${encodeURIComponent(chatId)}/mentor-interview`, {
      headers:{'X-PsykChat-Surface':'mentor-interview'}, cache:'no-store', signal,
    }),
    openMentorInterviewCorrection: (chatId,turnId,signal) => requestFromApi<MentorInterviewState>(
      `/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(turnId)}/mentor-interview`,{
        method:'POST', headers:{'X-PsykChat-Surface':'mentor-interview'}, body:JSON.stringify({action:'open_correction'}),signal,
      }),
    decideMentorInterview: (chatId,turnId,edit) => requestFromApi<Awaited<ReturnType<NonNullable<AppDataSource['decideMentorInterview']>>>>(
      `/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(turnId)}/mentor-interview`,{
        method:'POST', headers:{'X-PsykChat-Surface':'mentor-interview'}, body:JSON.stringify(edit),
      }),
    loadPersonalEvidence: (signal) => requestFromApi<{ evidence: PersonalEvidence }>('/api/personal-profile?view=evidence', { cache: 'no-store', signal }),
    loadPersonalProfile: (signal) => requestFromApi<PersonalProfile>('/api/personal-profile', { cache: 'no-store', signal }),
    async updatePersonalAxis(edit, signal) {
      try {
        return await requestFromApi<{ axis: PersonalAxis }>('/api/personal-profile', {
          method: 'PATCH', body: JSON.stringify(edit), signal,
        })
      } catch (error) {
        if (error instanceof StateRequestError && error.status === 409) {
          const body = error.payload as { current?: PersonalAxis } | null
          if (body?.current?.id === edit.axis) return { axis: body.current, conflict: true }
        }
        throw error
      }
    },
    loadLocalMemoryArchive: (signal) => requestFromApi<{ entries: LocalMemoryArchiveEntry[] }>('/api/memory-imports/entries', {
      headers: { 'X-PsykChat-Surface': 'memory-settings' },
      cache: 'no-store',
      signal,
    }),
    loadArchivedMemories: (signal) => requestFromApi<{ memories: ArchivedMemory[] }>('/api/memories/archived', {
      headers: { 'X-PsykChat-Surface': 'memory-settings' }, cache: 'no-store', signal,
    }),
    setMemoryArchived: (id, archived) => requestFromApi<StateResult>('/api/memories/' + encodeURIComponent(id), {
      method: 'PATCH', headers: { 'X-PsykChat-Surface': 'memory-settings' }, body: JSON.stringify({ archived }),
    }),
    async mutateImportedMemory(id, change) {
      try {
        return await requestFromApi<{status: string; entry?: LocalMemoryArchiveEntry}>('/api/memory-imports/entries/' + encodeURIComponent(id), {
          method: 'PATCH', headers: { 'X-PsykChat-Surface': 'memory-settings' }, body: JSON.stringify(change),
        })
      } catch (error) {
        if (error instanceof StateRequestError && error.status === 409) return { status: 'conflict' }
        throw error
      }
    },
    loadState: () => requestFromApi<AppSnapshot>('/api/state'),
    async resolveConversation(reference, signal) {
      try {
        return (await requestFromApi<{ chat: Chat }>('/api/chats/' + encodeURIComponent(reference), {
          signal, cache: 'no-store',
        })).chat
      } catch (error) {
        if (error instanceof StateRequestError && error.status === 404) return null
        throw error
      }
    },
    sendUserMessage: (chatId, text) => requestFromApi<SendMessageResult>(`/api/chats/${chatId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),
    sendUserMessageStream: (chatId, text, onEvent) => requestStream<SendMessageStreamEvent>(`${apiBaseUrl}/api/chats/${chatId}/messages/stream`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }, onEvent).then((event) => ({
      userMessage: event.userMessage,
      assistantMessage: event.assistantMessage,
      state: event.state,
    })),
    createMemory: (text, chatId) => requestFromApi<CreateMemoryResult>('/api/memories', {
      method: 'POST',
      body: JSON.stringify({ text, chatId }),
    }),
    inspectMemoryEmbeddingSimilarity: (text, page, pageSize) => requestFromApi<MemoryEmbeddingSimilarityPage>('/api/memories/embedding-similarity', {
      method: 'POST',
      body: JSON.stringify({ text, page, pageSize }),
    }),
    updateMemory: (memoryId, text) => requestFromApi<StateResult>(`/api/memories/${memoryId}`, {
      method: 'PATCH',
      body: JSON.stringify({ text }),
    }),
    deleteMemory: (memoryId, fromSettings) => requestFromApi<StateResult>(`/api/memories/${encodeURIComponent(memoryId)}`, {
      method: 'DELETE',
      ...(fromSettings ? {headers: { 'X-PsykChat-Surface': 'memory-settings' }} : {}),
    }),
    rateAssistantMessage: (chatId, messageId, rating) => requestFromApi<StateResult>(`/api/chats/${chatId}/messages/${messageId}/rating`, {
      method: 'POST',
      body: JSON.stringify({ rating }),
    }),
    createChat: (title) => requestFromApi<CreateChatResult>('/api/chats', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
    renameChat: (chatId, title) => requestFromApi<StateResult>(`/api/chats/${chatId}/title`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
    toggleChatPinned: (chatId) => requestFromApi<StateResult>(`/api/chats/${chatId}/toggle-pin`, {
      method: 'POST',
    }),
    deleteChat: (chatId) => requestFromApi<StateResult>(`/api/chats/${chatId}`, {
      method: 'DELETE',
    }),
    resetApp: () => requestFromApi<CreateChatResult>('/api/reset', {
      method: 'POST',
    }),
  }
}

export const appDataSource = createApiDataSource()
