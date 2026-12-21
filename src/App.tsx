import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, KeyboardEvent } from 'react'
import './App.css'
import {WeeklyAudit,WeeklyAuditTurnDetails} from './components/WeeklyAudit'
import {TurnUsageDetails} from './components/TurnUsageDetails'
import {MentorAnalysisDetails} from './components/MentorAnalysisDetails'
import {PersonalProfilePanel} from './components/PersonalProfilePanel'
import {ChatIntervention} from './components/ChatIntervention'
import {ChatMentorInterview} from './components/ChatMentorInterview'
import './PsykChatVisual.css'
import type { ArchivedMemory, ImportedMemoryAction } from './appTypes'
import {Avatar,Brand,DesignModal,Settings} from './components/PsykChatDesign'
import {Icon} from './components/DesignIcons'
import {usePreferences} from './components/usePreferences'
import { APP_CONFIG } from './config'
import { appDataSource } from './dataSource'
import type { AppDataSource, AppSnapshot, StateResult } from './dataSource'
import type { Chat, LocalMemoryArchiveEntry, Memory, MemoryEmbeddingSimilarityPage, MemoryEvent, MemoryFeedback, MemoryStatus, Message } from './appTypes'

type View = 'chat' | 'settings' | 'memories' | 'personality'
type AppRoute = { view: View; chatId: string | null; invalid?: true }
const conversationUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const legacyConversationId = /^[1-9][0-9]{0,15}$/

function validChatId(id: unknown): string | null {
  if (typeof id === 'number' && Number.isSafeInteger(id)) id = String(id)
  if (typeof id !== 'string') return null
  if (conversationUuid.test(id)) return id.toLowerCase()
  return legacyConversationId.test(id) && Number.isSafeInteger(Number(id)) ? id : null
}

function readAppRoute(): AppRoute {
  const pathname = window.location.pathname.replace(/\/+$/, '')
  if (pathname === '/config' || pathname === '/config/memoria' || pathname === '/config/personalidade') {
    const view = pathname === '/config/personalidade' ? 'personality' : pathname === '/config/memoria' ? 'memories' : 'settings'
    return { view, chatId: validChatId(window.history.state?.chatId) }
  }
  if (!pathname.startsWith('/conversa/')) return { view: 'chat', chatId: null }
  const chatId = validChatId(pathname.slice('/conversa/'.length))
  return chatId === null ? { view: 'chat', chatId, invalid: true } : { view: 'chat', chatId }
}

const routeChangeEvent = 'psykchat:navigation'

function subscribeAppRoute(listener: () => void) {
  window.addEventListener('popstate', listener)
  window.addEventListener(routeChangeEvent, listener)
  return () => {
    window.removeEventListener('popstate', listener)
    window.removeEventListener(routeChangeEvent, listener)
  }
}

function appRouteSnapshot() {
  return JSON.stringify(readAppRoute())
}

function appRoutePath({ view, chatId }: AppRoute) {
  if (view === 'settings') return '/config'
  if (view === 'memories') return '/config/memoria'
  if (view === 'personality') return '/config/personalidade'
  return chatId === null ? '/conversa' : `/conversa/${chatId}`
}
type MemorySort = 'updated-desc' | 'updated-asc' | 'created-desc' | 'created-asc' | 'usage-desc' | 'usage-asc' | 'feedback-desc' | 'feedback-asc'
type MemoryCluster = { id: Memory['id']; items: Memory[]; similarityPercent: number }
type QueuedMessage = { id: string; chatId: string; text: string }
type OptimisticUserMessage = { id: string; chatId: string; text: string }
type MemorySimilarityDebug = { text: string; result: MemoryEmbeddingSimilarityPage | null; error: string | null }
type LlmPromptDialog = { title: string; text: string }

function BookIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M12 10.4V20M12 10.4C12 8.15979 12 7.03969 11.564 6.18404C11.1805 5.43139 10.5686 4.81947 9.81596 4.43597C8.96031 4 7.84021 4 5.6 4H4.6C4.03995 4 3.75992 4 3.54601 4.10899C3.35785 4.20487 3.20487 4.35785 3.10899 4.54601C3 4.75992 3 5.03995 3 5.6V16.4C3 16.9601 3 17.2401 3.10899 17.454C3.20487 17.6422 3.35785 17.7951 3.54601 17.891C3.75992 18 4.03995 18 4.6 18H7.54668C8.08687 18 8.35696 18 8.61814 18.0466C8.84995 18.0879 9.0761 18.1563 9.29191 18.2506C9.53504 18.3567 9.75977 18.5065 10.2092 18.8062L12 20M12 10.4C12 8.15979 12 7.03969 12.436 6.18404C12.8195 5.43139 13.4314 4.81947 14.184 4.43597C15.0397 4 16.1598 4 18.4 4H19.4C19.9601 4 20.2401 4 20.454 4.10899C20.6422 4.20487 20.7951 4.35785 20.891 4.54601C21 4.75992 21 5.03995 21 5.6V16.4C21 16.9601 21 17.2401 20.891 17.454C20.7951 17.6422 20.6422 17.7951 20.454 17.891C20.2401 18 19.9601 18 19.4 18H16.4533C15.9131 18 15.643 18 15.3819 18.0466C15.15 18.0879 14.9239 18.1563 14.7081 18.2506C14.465 18.3567 14.2402 18.5065 13.7908 18.8062L12 20" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function renderMemoryEventDebug(memoryEvent: MemoryEvent) {
  switch (memoryEvent.reason) {
    case 'created':
      return <p><span className="memory-event-emphasis success">criou:</span> "{memoryEvent.storedText}"{memoryEvent.similarityPercent != null && memoryEvent.conflictingMemoryText && <span className="memory-event-similarity"> ({memoryEvent.similarityPercent}% similar a "{memoryEvent.conflictingMemoryText}")</span>}</p>
    case 'too_long':
      return <p><span className="memory-event-emphasis danger">rejeitou:</span> {memoryEvent.characterCount}/{memoryEvent.maxCharacters} caracteres</p>
    case 'already_exists':
      return (
        <>
          <p><span className="memory-event-emphasis danger">rejeitou:</span> tentou criar "{memoryEvent.storedText ?? memoryEvent.sourceText}", mas ja existe "{memoryEvent.conflictingMemoryText}"</p>
          {renderSimilarityBreakdown(memoryEvent)}
        </>
      )
    case 'too_similar':
      return (
        <>
          <p><span className="memory-event-emphasis danger">rejeitou:</span> {memoryEvent.similarityPercent}% similar a "{memoryEvent.conflictingMemoryText}"</p>
          {renderSimilarityBreakdown(memoryEvent)}
        </>
      )
    default:
      return <p><span className="memory-event-emphasis danger">rejeitou:</span> texto vazio apos normalizacao</p>
  }
}

function renderMemoryFeedbackDebug(memoryFeedback: MemoryFeedback) {
  if (memoryFeedback.status === 'positive') {
    return <p><span className="memory-event-emphasis success">confirmou:</span> "{memoryFeedback.memoryText}"</p>
  }

  if (memoryFeedback.status === 'negative') {
    return <p><span className="memory-event-emphasis danger">contradisse:</span> "{memoryFeedback.memoryText}"</p>
  }

  return <p><span className="memory-event-emphasis">sem evidencia:</span> "{memoryFeedback.memoryText}"</p>
}

function sortMemoryStatusHistory(statusHistory: MemoryStatus[]) {
  return [...statusHistory].sort((first, second) => second.at.localeCompare(first.at))
}

function renderMemoryStatusLabel(status: MemoryStatus['status']) {
  return status === 'positive' ? 'positivo' : 'negativo'
}

function formatRelativeTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value

  const diffMs = Math.max(0, Date.now() - date.getTime())
  const minuteMs = 60 * 1000
  const hourMs = 60 * minuteMs
  const dayMs = 24 * hourMs
  const monthMs = 30 * dayMs

  if (diffMs < hourMs) {
    const minutes = Math.max(1, Math.floor(diffMs / minuteMs))
    return `ha ${minutes} min`
  }

  if (diffMs < dayMs) {
    const hours = Math.floor(diffMs / hourMs)
    return `ha ${hours} ${hours === 1 ? 'hora' : 'horas'}`
  }

  if (diffMs < monthMs) {
    const days = Math.floor(diffMs / dayMs)
    return `ha ${days} ${days === 1 ? 'dia' : 'dias'}`
  }

  const months = Math.floor(diffMs / monthMs)
  return `ha ${months} ${months === 1 ? 'mes' : 'meses'}`
}

function resolveMemoryEventTitle(memoryEvents: MemoryEvent[]) {
  const createdCount = memoryEvents.filter((event) => event.status === 'created').length
  const rejectedCount = memoryEvents.length - createdCount
  if (createdCount > 0 && rejectedCount > 0) return 'Memoria atualizada'
  if (createdCount > 1) return 'Memorias atualizadas'
  if (createdCount === 1) return 'Memoria atualizada'
  return rejectedCount > 1 ? 'Memorias rejeitadas' : 'Memoria rejeitada'
}

function parseMemoryFeedbacksFromSystemText(text: string): MemoryFeedback[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map<MemoryFeedback | null>((line) => {
      const positiveMatch = line.match(/^Feedback positivo: memoria (\d+) confirmada por "(.+)"\.$/)
      if (positiveMatch) return { memoryText: positiveMatch[2]!, score: 1, status: 'positive', detail: line }

      const negativeMatch = line.match(/^Feedback negativo: memoria (\d+) contradita por "(.+)"\.$/)
      if (negativeMatch) return { memoryText: negativeMatch[2]!, score: -1, status: 'negative', detail: line }

      const neutralMatch = line.match(/^Feedback neutro: memoria (\d+) sem evidencia suficiente para "(.+)"\.$/)
      if (neutralMatch) return { memoryText: neutralMatch[2]!, score: 0, status: 'neutral', detail: line }

      return null
    })
    .filter((feedback): feedback is MemoryFeedback => Boolean(feedback))
}

function parseMemoryEventsFromSystemText(text: string): MemoryEvent[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map<MemoryEvent | null>((line) => {
      const createdMatch = line.match(/^Memoria criada: "(.+)"(?:\s*\((\d+)% similar a "(.+)"\))?\.$/)
      if (createdMatch) return { action: 'create', status: 'created', reason: 'created', sourceText: createdMatch[1]!, storedText: createdMatch[1]!, similarityPercent: createdMatch[2] != null ? Number(createdMatch[2]) : undefined, conflictingMemoryText: createdMatch[3], detail: line }

      const similarMatch = line.match(/^Memoria rejeitada: (\d+)% similar a "(.+)"\.$/)
      if (similarMatch) return { action: 'create', status: 'rejected', reason: 'too_similar', sourceText: line, conflictingMemoryText: similarMatch[2]!, similarityPercent: Number(similarMatch[1]), detail: line }

      const tooLongMatch = line.match(/^Memoria rejeitada: (\d+)\/(\d+) caracteres\.$/)
      if (tooLongMatch) return { action: 'create', status: 'rejected', reason: 'too_long', sourceText: line, characterCount: Number(tooLongMatch[1]), maxCharacters: Number(tooLongMatch[2]), detail: line }

      const duplicateDetailMatch = line.match(/^Memoria rejeitada: tentou criar "(.+)", mas ela duplica "(.+)"\.$/)
      if (duplicateDetailMatch) return { action: 'create', status: 'rejected', reason: 'already_exists', sourceText: duplicateDetailMatch[1]!, storedText: duplicateDetailMatch[1]!, conflictingMemoryText: duplicateDetailMatch[2]!, detail: line }

      const duplicateMatch = line.match(/^Memoria rejeitada: ja existe (?:uma memoria igual|algo equivalente a "(.+)")\.?$/)
      if (duplicateMatch) return { action: 'create', status: 'rejected', reason: 'already_exists', sourceText: line, conflictingMemoryText: duplicateMatch[1], detail: line }

      if (line.startsWith('Memoria rejeitada:')) return { action: 'create', status: 'rejected', reason: 'empty', sourceText: line, detail: line }
      return null
    })
    .filter((event): event is MemoryEvent => Boolean(event))
}

function renderMessageBody(item: Message) {
  const memoryEvents = item.memoryEvents ?? (item.memoryEvent ? [item.memoryEvent] : parseMemoryEventsFromSystemText(item.text))
  const memoryFeedbacks = item.memoryFeedbacks ?? parseMemoryFeedbacksFromSystemText(item.text)
  if (item.author === 'system' && memoryEvents.length > 0) {
    return (
      <div className="memory-event-card">
        <div className="memory-event-header">
          <BookIcon />
          <strong>{resolveMemoryEventTitle(memoryEvents)}</strong>
        </div>
        {memoryEvents.map((memoryEvent, index) => (
          <div key={`${memoryEvent.reason}-${index}`}>
            {renderMemoryEventDebug(memoryEvent)}
          </div>
        ))}
      </div>
    )
  }

  if (item.author === 'system' && memoryFeedbacks.length > 0) {
    return (
      <div className="memory-event-card">
        <div className="memory-event-header">
          <BookIcon />
          <strong>Feedbacks</strong>
        </div>
        {memoryFeedbacks.map((memoryFeedback, index) => (
          <div key={`${memoryFeedback.memoryId}-${memoryFeedback.score}-${index}`}>
            {renderMemoryFeedbackDebug(memoryFeedback)}
          </div>
        ))}
      </div>
    )
  }

  return <p>{item.text}</p>
}

function normalizeSearchText(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase()
}

function resolveErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Algo falhou ao sincronizar os dados.'
}

function formatMemoryAge(createdAt: string) {
  const createdDate = new Date(`${createdAt}T00:00:00`)
  const ageInDays = Math.max(0, Math.floor((Date.now() - createdDate.getTime()) / (1000 * 60 * 60 * 24)))

  if (ageInDays === 0) return 'criada hoje'
  return `criada ha ${ageInDays} ${ageInDays === 1 ? 'dia' : 'dias'}`
}

function formatDesignDate(createdAt: string) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(createdAt)
    ? new Date(`${createdAt}T00:00:00`)
    : new Date(createdAt)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat('pt-BR', {
    day: 'numeric',
    month: 'short',
  }).format(date)
}

function tokenizeText(value: string) {
  return normalizeSearchText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2)
}

function renderSimilarityBreakdown(memoryEvent: MemoryEvent) {
  if (memoryEvent.embeddingSimilarityPercent == null && memoryEvent.lexicalSimilarityPercent == null && memoryEvent.similarityPercent == null) return null

  return (
    <p className="memory-event-similarity">
      embedding: {memoryEvent.embeddingSimilarityPercent ?? 0}% · lexical: {memoryEvent.lexicalSimilarityPercent ?? 0}% · score final: {memoryEvent.similarityPercent ?? 0}%
      {memoryEvent.truthSimilaritySource && ` (fonte da verdade: max = ${memoryEvent.truthSimilaritySource})`}
      {memoryEvent.similarityThresholdPercent != null && ` · limiar: ${memoryEvent.similarityThresholdPercent}%`}
    </p>
  )
}

function lexicalSimilarity(first: string, second: string) {
  const firstTokens = new Set(tokenizeText(first))
  const secondTokens = new Set(tokenizeText(second))
  if (firstTokens.size === 0 || secondTokens.size === 0) return 0

  let intersection = 0
  for (const token of firstTokens) {
    if (secondTokens.has(token)) {
      intersection += 1
    }
  }

  return intersection / (firstTokens.size + secondTokens.size - intersection)
}

function cosineSimilarity(first: number[], second: number[]) {
  if (first.length === 0 || second.length === 0 || first.length !== second.length) return 0

  let dot = 0
  let firstMagnitude = 0
  let secondMagnitude = 0
  for (let index = 0; index < first.length; index += 1) {
    dot += first[index]! * second[index]!
    firstMagnitude += first[index]! ** 2
    secondMagnitude += second[index]! ** 2
  }

  if (firstMagnitude === 0 || secondMagnitude === 0) return 0
  return dot / (Math.sqrt(firstMagnitude) * Math.sqrt(secondMagnitude))
}

function memoryClusterSimilarityScore(first: Memory, second: Memory) {
  const lexicalScore = lexicalSimilarity(first.text, second.text)
  const embeddingScore = Math.max(0, cosineSimilarity(first.embedding, second.embedding))
  const weightedScore = (lexicalScore * APP_CONFIG.memoryClusterSimilarityWeights.lexical)
    + (embeddingScore * APP_CONFIG.memoryClusterSimilarityWeights.embedding)

  return Math.max(lexicalScore, weightedScore)
}

function clusterSimilarityPercent(items: Memory[]) {
  if (items.length < 2) return 0

  let totalScore = 0
  let pairCount = 0

  for (let firstIndex = 0; firstIndex < items.length - 1; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < items.length; secondIndex += 1) {
      totalScore += memoryClusterSimilarityScore(items[firstIndex]!, items[secondIndex]!)
      pairCount += 1
    }
  }

  return pairCount === 0 ? 0 : Math.round((totalScore / pairCount) * 100)
}

function memoriesAreRelated(first: Memory, second: Memory) {
  const lexicalScore = lexicalSimilarity(first.text, second.text)
  if (lexicalScore >= APP_CONFIG.memoryClusterSimilarityThreshold) return true

  const embeddingScore = cosineSimilarity(first.embedding, second.embedding)
  return lexicalScore >= APP_CONFIG.memoryClusterLexicalFloor
    && embeddingScore >= APP_CONFIG.memoryClusterEmbeddingThreshold
}

function buildMemoryClusters(memories: Memory[]): MemoryCluster[] {
  const remaining = [...memories]
  const clusters: MemoryCluster[] = []

  while (remaining.length > 0) {
    const current = remaining.shift()
    if (!current) break

    const similarItems = remaining.filter((candidate) => memoriesAreRelated(current, candidate))

    if (similarItems.length === 0) continue

    const clusterItemIds = new Set([current.id, ...similarItems.map((item) => item.id)])
    const items = [current, ...similarItems]
    clusters.push({ id: current.id, items, similarityPercent: clusterSimilarityPercent(items) })

    for (let index = remaining.length - 1; index >= 0; index -= 1) {
      if (clusterItemIds.has(remaining[index]!.id)) {
        remaining.splice(index, 1)
      }
    }
  }

  return clusters
}

type AppProps = {
  dataSource?: AppDataSource
}

function App({ dataSource = appDataSource }: AppProps) {
  const { view, chatId: activeChat, invalid: invalidChatRoute } = JSON.parse(useSyncExternalStore(subscribeAppRoute, appRouteSnapshot)) as AppRoute
  const [mobileOpen,setMobileOpen]=useState(false)
  const [profileOpen,setProfileOpen]=useState(false)
  const [debugActions,setDebugActions]=useState(false)
  const {prefs,update:updatePreference}=usePreferences()
  useEffect(()=>{
    const shell=document.querySelector('.psyk-design');if(!shell)return
    const keyboard=(e:globalThis.KeyboardEvent)=>{if(e.key==='Tab')shell.setAttribute('data-keyboard','true')}
    const pointer=()=>shell.removeAttribute('data-keyboard')
    window.addEventListener('keydown',keyboard,true);window.addEventListener('pointerdown',pointer,true)
    return()=>{window.removeEventListener('keydown',keyboard,true);window.removeEventListener('pointerdown',pointer,true)}
  },[])
  const [chats, setChats] = useState<Chat[]>([])
  const [message, setMessage] = useState('')
  const [memory, setMemory] = useState('')
  const [memoryTitle,setMemoryTitle]=useState('')
  const [memoryNotice,setMemoryNotice]=useState('')
  const [memories, setMemories] = useState<Memory[]>([])
  const [isMemoryOpen, setIsMemoryOpen] = useState(false)
  const [editingMemoryId, setEditingMemoryId] = useState<Memory['id'] | null>(null)
  const [memoryMessageId, setMemoryMessageId] = useState<string | null>(null)
  const [llmPromptDialog, setLlmPromptDialog] = useState<LlmPromptDialog | null>(null)
  const [memorySimilarityDebug, setMemorySimilarityDebug] = useState<MemorySimilarityDebug | null>(null)
  const [isLoadingMemorySimilarityDebug, setIsLoadingMemorySimilarityDebug] = useState(false)
  const [tablePage, setTablePage] = useState(0)
  const [localArchive, setLocalArchive] = useState<LocalMemoryArchiveEntry[]>([])
  const [archived, setArchived] = useState<ArchivedMemory[]>([])
  const [memoryView, setMemoryView] = useState<'available' | 'archived'>('available')
  const [memoryListVersion, setMemoryListVersion] = useState(0)
  const [archiveError, setArchiveError] = useState('')
  const [importError, setImportError] = useState('')
  const [memoryActionError, setMemoryActionError] = useState('')
  const [memoryBusy, setMemoryBusy] = useState(false)
  const memoryBusyRef = useRef(false)
  const [deletingMemory, setDeletingMemory] = useState<{id: string; text: string; imported?: LocalMemoryArchiveEntry} | null>(null)
  const [importEdit, setImportEdit] = useState<string | null>(null)
  const importEditHasLineBreak = /[\r\n]/u.test(importEdit ?? '')
  const [viewedArchive, setViewedArchive] = useState<LocalMemoryArchiveEntry | null>(null)
  useEffect(() => {
    if (view !== 'memories' || !dataSource.loadLocalMemoryArchive) return
    const controller = new AbortController()
    void dataSource.loadLocalMemoryArchive(controller.signal).then(({ entries }) => {
      if (controller.signal.aborted || !Array.isArray(entries)) return
      setLocalArchive([...new Map(entries.map((entry) => [entry.id, entry])).values()])
      setImportError('')
    }).catch(() => { if (!controller.signal.aborted) setImportError('Não foi possível carregar as memórias importadas.') })
    return () => controller.abort()
  }, [dataSource, view, memoryListVersion])
  useEffect(() => {
    if (view !== 'memories' || memoryView !== 'archived' || !dataSource.loadArchivedMemories) return
    const controller = new AbortController()
    setArchiveError('')
    void dataSource.loadArchivedMemories(controller.signal).then(({memories: entries}) => {
      if (!controller.signal.aborted) setArchived(entries)
    }).catch(() => { if (!controller.signal.aborted) setArchiveError('Não foi possível carregar as memórias arquivadas.') })
    return () => controller.abort()
  }, [dataSource, view, memoryView, memoryListVersion])
  const [memorySearch, setMemorySearch] = useState('')
  const [memorySort, setMemorySort] = useState<MemorySort>('updated-desc')
  const [clusterPage, setClusterPage] = useState(0)
  const [openChatMenuId, setOpenChatMenuId] = useState<string | null>(null)
  const [editingChatId, setEditingChatId] = useState<string | null>(null)
  const [legacyLookupError, setLegacyLookupError] = useState<{ reference: string; message: string } | null>(null)
  const [chatTitle, setChatTitle] = useState('')
  const [appError, setAppError] = useState<string | null>(null)
  const [isBootstrapping, setIsBootstrapping] = useState(true)
  const [isSendingMessage, setIsSendingMessage] = useState(false)
  const [isResettingApp, setIsResettingApp] = useState(false)
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false)
  const [sendingChatId, setSendingChatId] = useState<string | null>(null)
  const [optimisticUserMessage, setOptimisticUserMessage] = useState<OptimisticUserMessage | null>(null)
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([])
  const chatTitleInputRef = useRef<HTMLInputElement>(null)
  const messageInputRef = useRef<HTMLInputElement>(null)
  const queuedMessagesRef = useRef<QueuedMessage[]>([])

  const searchableText = normalizeSearchText(memorySearch.trim())
  const activeTableRows = memoryView === 'available' ? memories.map((item) => ({ kind: 'active' as const, item })) : []
  const archivedTableRows = memoryView === 'archived' ? archived.map((item) => ({ kind: 'archived' as const, item })) : []
  const archiveTableRows = localArchive.filter(item => (item.status === 'archived') === (memoryView === 'archived')).map((item) => ({ kind: 'local-archive' as const, item }))
  const [memorySortField, memorySortDirection] = memorySort.split('-') as ['updated' | 'created' | 'usage' | 'feedback', 'asc' | 'desc']
  function memorySortValue(memory: Memory) {
    return memorySortField === 'updated' ? memory.updated_at : memorySortField === 'created' ? memory.created_at : memorySortField === 'usage' ? memory.usage_count : memory.feedback_score
  }
  const sortedMemories = [...activeTableRows, ...archivedTableRows, ...archiveTableRows].filter(({ item }) =>
    normalizeSearchText(item.text).includes(searchableText)
  ).sort((first, second) => {
    // Archives do not have a creation/update/usage/feedback value. Unknowns are
    // last in both directions; retain the archive's original line order.
    if (first.kind !== second.kind) return first.kind === 'local-archive' ? 1 : -1
    if (first.kind === 'archived' && second.kind === 'archived') {
      if (memorySortField !== 'updated' && memorySortField !== 'created') return 0
      const key = memorySortField === 'created' ? 'created_at' : 'updated_at'
      const value = first.item[key].localeCompare(second.item[key])
      return memorySortDirection === 'asc' ? value : -value
    }
    if (first.kind !== 'active' || second.kind !== 'active') return 0
    const firstValue = memorySortValue(first.item)
    const secondValue = memorySortValue(second.item)
    const comparison = typeof firstValue === 'string' ? firstValue.localeCompare(secondValue as string) : firstValue - (secondValue as number)
    return memorySortDirection === 'asc' ? comparison : -comparison
  })
  const totalTablePages = Math.max(1, Math.ceil(sortedMemories.length / APP_CONFIG.tablePageSize))
  const currentMemoryIds = new Set(memories.map((memoryItem) => memoryItem.id))
  const memoriesById = new Map(memories.map((memoryItem) => [memoryItem.id, memoryItem]))
  const visibleClusters = buildMemoryClusters(memories)
    .map((cluster) => {
      const items = cluster.items.filter((item) => currentMemoryIds.has(item.id))
      return { ...cluster, items, similarityPercent: clusterSimilarityPercent(items) }
    })
    .filter((cluster) => cluster.items.length > 1)
  const totalClusterPages = Math.max(1, Math.ceil(visibleClusters.length / APP_CONFIG.clusterPageSize))

  const currentTablePage = Math.min(tablePage, totalTablePages - 1)
  const paginatedMemories = sortedMemories.slice(currentTablePage * APP_CONFIG.tablePageSize, (currentTablePage + 1) * APP_CONFIG.tablePageSize)
  const currentClusterPage = Math.min(clusterPage, totalClusterPages - 1)
  const paginatedClusters = visibleClusters.slice(currentClusterPage * APP_CONFIG.clusterPageSize, (currentClusterPage + 1) * APP_CONFIG.clusterPageSize)
  // A fresh home is a draft, not the first conversation in history.
  const orderedChats = chats.filter((chat) => chat.pinned || chat.messages.length > 0 || chat.title !== 'Novo chat').sort((first, second) => Number(second.pinned) - Number(first.pinned))
  const matchedChat = activeChat ? chats.find((chat) => String(chat.id) === activeChat) : null
  const explicitChatRoute = view === 'chat' && (activeChat !== null || invalidChatRoute)
  const activeChatRecord = matchedChat ?? null
  const currentActiveChatId = activeChatRecord?.id ?? null
  const legacyAlias = view === 'chat' && !matchedChat && activeChat && legacyConversationId.test(activeChat)
    ? activeChat : null
  const aliasError = legacyLookupError?.reference === legacyAlias ? legacyLookupError.message : null
  const aliasPending = !!legacyAlias && !!dataSource.resolveConversation && !aliasError
  const conversationMissing = !isBootstrapping && explicitChatRoute && !activeChatRecord && !aliasPending
  const firstSend = useRef<{ busy: boolean; chatId: Chat['id'] | null; version: number }>({ busy: false, chatId: null, version: 0 })
  const [isCreatingFirstMessage, setIsCreatingFirstMessage] = useState(false)
  const messages = activeChatRecord?.messages ?? []
  const visibleMessages = optimisticUserMessage?.chatId === currentActiveChatId
    ? [...messages, { id: optimisticUserMessage.id, author: 'user' as const, text: optimisticUserMessage.text }]
    : messages
  const chatScrollContainer=useRef<HTMLDivElement>(null)
  const lastVisibleTurn = visibleMessages.at(-1)
  const queuedMessagesForActiveChat = queuedMessages.filter((item) => item.chatId === currentActiveChatId)

  useEffect(() => {
    function restoreRoute() {
      firstSend.current.version += 1
      setMobileOpen(false)
      setProfileOpen(false)
      setIsMemoryOpen(false)
      setOpenChatMenuId(null)
      setViewedArchive(null)
    }
    window.addEventListener('popstate', restoreRoute)
    return () => window.removeEventListener('popstate', restoreRoute)
  }, [])

  useEffect(() => {
    if (!legacyAlias || !dataSource.resolveConversation) return
    const controller = new AbortController()
    void dataSource.resolveConversation(legacyAlias, controller.signal).then((chat) => {
      if (controller.signal.aborted || readAppRoute().chatId !== legacyAlias || readAppRoute().view !== 'chat') return
      if (!chat || !conversationUuid.test(chat.id)) {
        setLegacyLookupError({ reference: legacyAlias, message: 'Conversa não encontrada.' })
        return
      }
      const id = chat.id.toLowerCase()
      const path = appRoutePath({ view: 'chat', chatId: id })
      window.history.replaceState({ ...window.history.state, chatId: id }, '', path + window.location.search + window.location.hash)
      window.dispatchEvent(new Event(routeChangeEvent))
    }).catch(() => {
      if (!controller.signal.aborted) setLegacyLookupError({ reference: legacyAlias, message: 'Não foi possível abrir esta conversa.' })
    })
    return () => controller.abort()
  }, [dataSource, legacyAlias])

  useEffect(() => {
    if (isBootstrapping || appError || (explicitChatRoute && currentActiveChatId === null)) return
    const path = appRoutePath({ view, chatId: currentActiveChatId })
    if (window.location.pathname !== path || window.history.state?.chatId !== currentActiveChatId) {
      window.history.replaceState({ ...window.history.state, chatId: currentActiveChatId }, '', path + window.location.search + window.location.hash)
      window.dispatchEvent(new Event(routeChangeEvent))
    }
  }, [view, currentActiveChatId, isBootstrapping, appError, explicitChatRoute])

  useEffect(() => {
    if (view === 'chat' && !isBootstrapping && !isCreatingFirstMessage) {
      messageInputRef.current?.focus()
    }
  }, [view, currentActiveChatId, isBootstrapping, isCreatingFirstMessage])

  useEffect(() => {
    if (editingChatId) {
      chatTitleInputRef.current?.focus()
      chatTitleInputRef.current?.select()
    }
  }, [editingChatId])

  useEffect(() => {
    let isActive = true

    void dataSource.loadState()
      .then((snapshot) => {
        if (!isActive) return
        setChats(snapshot.chats)
        setMemories(snapshot.memories)
        setAppError(null)
      })
      .catch((error) => {
        if (!isActive) return
        setAppError(resolveErrorMessage(error))
      })
      .finally(() => {
        if (isActive) {
          setIsBootstrapping(false)
        }
      })

    return () => {
      isActive = false
    }
  }, [dataSource])

  function applySnapshot(snapshot: AppSnapshot) {
    setChats(snapshot.chats)
    setMemories(snapshot.memories)
  }

  function syncStateOperation<T extends StateResult>(
    result: Promise<T>,
    options: { clearError?: boolean; onSuccess?: (value: T) => void; trackSending?: boolean } = {},
  ) {
    const applyResult = (value: T) => {
      if (options.clearError !== false) {
        setAppError(null)
      }
      applySnapshot(value.state)
      options.onSuccess?.(value)
    }

    if (options.trackSending) {
      setIsSendingMessage(true)
    }

    void result
      .then((value) => applyResult(value))
      .catch((error) => setAppError(resolveErrorMessage(error)))
      .finally(() => {
        if (options.trackSending) {
          setIsSendingMessage(false)
        }
      })
  }

  function updateQueuedMessages(updater: (current: QueuedMessage[]) => QueuedMessage[]) {
    setQueuedMessages((current) => {
      const next = updater(current)
      queuedMessagesRef.current = next
      return next
    })
  }

  function takeNextQueuedMessage() {
    const [nextMessage, ...rest] = queuedMessagesRef.current
    if (!nextMessage) return null

    queuedMessagesRef.current = rest
    setQueuedMessages(rest)
    return nextMessage
  }

  function startMessageRequest(chatId: string, text: string) {
    setAppError(null)
    setMessage('')
    setMemoryMessageId(null)
    setIsSendingMessage(true)
    setSendingChatId(chatId)
    setOptimisticUserMessage({
      id: `pending-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      chatId,
      text,
    })

    void dataSource.sendUserMessageStream(chatId, text, (event) => {
      setOptimisticUserMessage(null)
      applySnapshot(event.state)
      setAppError(null)
    })
      .then((value) => {
        applySnapshot(value.state)
        setAppError(null)
      })
      .catch((error) => setAppError(resolveErrorMessage(error)))
      .finally(() => {
        setIsSendingMessage(false)
        setSendingChatId(null)
        setOptimisticUserMessage(null)

        const nextMessage = takeNextQueuedMessage()
        if (nextMessage) {
          startMessageRequest(nextMessage.chatId, nextMessage.text)
        }
      })
  }

  function copyLlmPrompt(text: string) {
    void navigator.clipboard.writeText(text)
      .then(() => setAppError(null))
      .catch((error) => setAppError(resolveErrorMessage(error)))
  }

  function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = message.trim()
    if (!text) return

    if (isBootstrapping || firstSend.current.busy) return

    if (!currentActiveChatId) {
      if (!isSendingMessage) void sendFirstMessage(text)
      return
    }

    if (isSendingMessage) {
      updateQueuedMessages((current) => [...current, {
        id: `queued-user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        chatId: currentActiveChatId,
        text,
      }])
      setMessage('')
      return
    }

    startMessageRequest(currentActiveChatId, text)
  }

  async function sendFirstMessage(text: string) {
    const draft = firstSend.current
    draft.busy = true
    const version = draft.version
    const stillHere = () => {
      const route = readAppRoute()
      return draft.version === version && route.view === 'chat' && !route.chatId
    }
    setIsCreatingFirstMessage(true)
    setAppError(null)
    const commit = (snapshot: AppSnapshot, chatId: Chat['id']) => {
      applySnapshot(snapshot)
      draft.chatId = null
      setMessage((value) => value.trim() === text ? '' : value)
      if (stillHere()) navigate('chat', chatId, true)
    }
    try {
      if (!draft.chatId) {
        const value = await dataSource.createChat()
        if (!value.chat) throw Error('Não foi possível iniciar a conversa.')
        draft.chatId = value.chat.id
      } else {
        // A previous transport failure may have happened after user text persisted.
        // Inspect before any manual resend; never duplicate that turn.
        const snapshot = await dataSource.loadState()
        const record = snapshot.chats.find((chat) => chat.id === draft.chatId)
        if (!record) throw Error('Não foi possível confirmar a conversa. Abra uma nova conversa e tente novamente.')
        if (record.messages.some((item) => item.author === 'user')) {
          commit(snapshot, record.id)
          return
        }
      }
      const chatId = draft.chatId
      const accepted = (snapshot: AppSnapshot) => snapshot.chats.some((chat) => chat.id === chatId &&
        chat.messages.some((item) => item.author === 'user'))
      let partial: AppSnapshot | undefined
      try {
        const result = await dataSource.sendUserMessageStream(chatId, text, ({ state }) => {
          if (accepted(state)) partial = state
        })
        if (!accepted(result.state)) throw Error('A primeira mensagem não foi confirmada.')
        commit(result.state, chatId)
      } catch (error) {
        const latest = await dataSource.loadState().catch(() => partial)
        if (latest && accepted(latest)) commit(latest, chatId)
        else if (partial) commit(partial, chatId)
        throw error
      }
    } catch (error) {
      if (stillHere() || readAppRoute().chatId === draft.chatId) setAppError(resolveErrorMessage(error))
    } finally {
      draft.busy = false
      setIsCreatingFirstMessage(false)
    }
  }

  const newMemoryText=memoryTitle.trim()?memoryTitle.trim()+': '+memory.trim():memory.trim()

  function createMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text=newMemoryText
    if (!memory.trim()||text.length>APP_CONFIG.maxCaracteresMemory) return

    syncStateOperation(dataSource.createMemory(text, currentActiveChatId), {
      onSuccess: ({memoryEvent}) => {
        if(view==='memories'){setMemoryNotice(memoryEvent.status==='created'?'Memória salva.':memoryEvent.detail||'A memória não foi salva.')}
        setMemory('')
        setIsMemoryOpen(false)
      },
    })
  }

  function editMemory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = memory.trim()
    if (!text || editingMemoryId === null) return
    syncStateOperation(dataSource.updateMemory(editingMemoryId, text), {
      onSuccess: () => {
        setMemory('')
        setEditingMemoryId(null)
        setIsMemoryOpen(false)
      },
    })
  }

  function openMemoryEditor(memoryItem: Memory) {
    setEditingMemoryId(memoryItem.id)
    setMemory(memoryItem.text)
    setIsMemoryOpen(true)
  }

  function requestMemoryDeletion(item: {id: string; text: string}, imported?: LocalMemoryArchiveEntry) {
    setMemoryActionError('')
    setDeletingMemory({id: item.id, text: item.text, imported})
  }

  async function manageMemory(action: ImportedMemoryAction, id: string, imported?: LocalMemoryArchiveEntry, text?: string) {
    if (memoryBusyRef.current || (imported && action === 'edit' && importEditHasLineBreak)) return
    memoryBusyRef.current = true
    setMemoryBusy(true)
    setMemoryActionError('')
    try {
      if (imported) {
        if (!dataSource.mutateImportedMemory || typeof imported.revision !== 'number') throw new Error('Esta memória só está disponível para leitura.')
        const result = await dataSource.mutateImportedMemory(id, {action, text, expectedRevision: imported.revision})
        if (result.status === 'conflict') {
          setMemoryListVersion(value => value + 1)
          throw new Error('A memória mudou em outra sessão. Feche e abra a entrada de novo para revisar a versão atual.')
        }
        if (result.status !== 'updated' || (action !== 'delete' && result.entry?.id !== id)) throw new Error('Não foi possível confirmar a atualização.')
        if (action !== 'edit') setViewedArchive(null)
        else if (result.entry) setViewedArchive(result.entry)
        setImportEdit(null)
        setLocalArchive(entries => action === 'delete' ? entries.filter(entry => entry.id !== id)
          : entries.map(entry => entry.id === id && result.entry ? result.entry : entry))
      } else {
        const response = action === 'delete' ? await dataSource.deleteMemory(id, view === 'memories')
          : await dataSource.setMemoryArchived?.(id, action === 'archive')
        if (!response?.state) throw new Error('Não foi possível confirmar a atualização.')
        applySnapshot(response.state)
        if (action !== 'archive') setArchived(entries => entries.filter(entry => entry.id !== id))
      }
      setDeletingMemory(null)
      if (action !== 'edit' && view === 'memories') {
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) document.getElementById('memory-view-filter')?.focus()
        })
      }
      setMemoryListVersion(value => value + 1)
      setMemoryNotice(action === 'archive' ? 'Memória arquivada.' : action === 'restore' ? 'Memória restaurada.' : action === 'delete' ? 'Memória apagada.' : 'Memória atualizada.')
    } catch (error) {
      setMemoryActionError(resolveErrorMessage(error))
    } finally {
      memoryBusyRef.current = false
      setMemoryBusy(false)
    }
  }

  function rateAssistantMessage(messageId: string, rating: -1 | 1) {
    if (!currentActiveChatId) return
    syncStateOperation(dataSource.rateAssistantMessage(currentActiveChatId, messageId, rating))
  }

  function loadMemorySimilarityDebug(text: string, page: number) {
    setIsLoadingMemorySimilarityDebug(true)
    void dataSource.inspectMemoryEmbeddingSimilarity(text, page, APP_CONFIG.tablePageSize)
      .then((result) => {
        setMemorySimilarityDebug((current) => current?.text === text
          ? { text, result, error: null }
          : current)
      })
      .catch((error) => {
        setMemorySimilarityDebug((current) => current?.text === text
          ? { ...current, error: resolveErrorMessage(error) }
          : current)
      })
      .finally(() => setIsLoadingMemorySimilarityDebug(false))
  }

  function openMemorySimilarityDebug(text: string) {
    setMemorySimilarityDebug({ text, result: null, error: null })
    loadMemorySimilarityDebug(text, 0)
  }

  function navigate(target: View, chatId: string | null = currentActiveChatId, replace = false) {
    setMobileOpen(false)
    setProfileOpen(false)
    setIsMemoryOpen(false)
    setOpenChatMenuId(null)
    const next = { view: target, chatId }
    const path = appRoutePath(next)
    if (window.location.pathname !== path || window.history.state?.chatId !== chatId) {
      const state = { ...window.history.state, chatId }
      if (replace) window.history.replaceState(state, '', path)
      else window.history.pushState(state, '', path)
      window.dispatchEvent(new Event(routeChangeEvent))
    }
  }

  function selectChat(chatId: string) {
    navigate('chat', chatId)
  }

  function openRenameChat(chatId: string) {
    const chat = chats.find((item) => item.id === chatId)
    if (!chat) return
    setEditingChatId(chatId)
    setChatTitle(chat.title)
    setOpenChatMenuId(null)
  }

  function saveChatRename() {
    const title = chatTitle.trim()
    if (!title || !editingChatId) return
    syncStateOperation(dataSource.renameChat(editingChatId, title), {
      onSuccess: () => {
        setEditingChatId(null)
        setChatTitle('')
      },
    })
  }

  function handleChatRenameKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault()
      saveChatRename()
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setEditingChatId(null)
      setChatTitle('')
    }
  }

  function toggleChatPinned(chatId: string) {
    syncStateOperation(dataSource.toggleChatPinned(chatId), {
      onSuccess: () => setOpenChatMenuId(null),
    })
  }

  function deleteChat(chatId: string) {
    syncStateOperation(dataSource.deleteChat(chatId), {
      onSuccess: ({ state }) => {
        setOpenChatMenuId(null)
        if (readAppRoute().view === 'chat' && readAppRoute().chatId === chatId) {
          navigate('chat', state.chats[0]?.id ?? null, true)
        }
      },
    })
  }

  function startNewChat() {
    if (firstSend.current.busy) return
    const route = readAppRoute()
    if (route.view !== 'chat' || route.chatId) setMessage('')
    firstSend.current.chatId = null
    firstSend.current.version += 1
    setMemoryMessageId(null)
    setAppError(null)
    navigate('chat', null)
    messageInputRef.current?.focus()
  }

  function resetAppData() {
    setIsResettingApp(true)
    setAppError(null)

    void dataSource.resetApp()
      .then((value) => {
        applySnapshot(value.state)
        setMessage('')
        setMemory('')
        setMemoryMessageId(null)
        setEditingMemoryId(null)
        setIsMemoryOpen(false)
        setEditingChatId(null)
        setChatTitle('')
        setOpenChatMenuId(null)
        navigate('chat', value.chat?.id ?? null, true)
        updateQueuedMessages(() => [])
        setOptimisticUserMessage(null)
        setSendingChatId(null)
        setAppError(null)
        setIsResetDialogOpen(false)
      })
      .catch((error) => setAppError(resolveErrorMessage(error)))
      .finally(() => setIsResettingApp(false))
  }

  const groupLabels=['Fixadas','Esta semana','Semana passada','Mais antigas']
  const chatGroups = groupLabels.map((label,index)=>({label,chats:orderedChats.filter(chat=>{
    if(chat.pinned)return index===0
    const age=Math.max(0,(Date.now()-new Date(chat.created_at).getTime())/86_400_000)
    return index===(age<7?1:age<14?2:3)
  })})).filter(group=>group.chats.length>0)
  const sourcesMessage=visibleMessages.find(item=>item.id===memoryMessageId&&item.author==='assistant')
  const sources=(sourcesMessage?.memoryMatches?.length?sourcesMessage.memoryMatches:(sourcesMessage?.memoryIds??[]).map(memoryId=>({memoryId,similarityPercent:null}))).flatMap(match=>{
    const item=memoriesById.get(match.memoryId);return item?[{item,similarity:match.similarityPercent}]:[]
  })
  const openAdd=()=>{setEditingMemoryId(null);setMemory('');setMemoryNotice('');setMemoryTitle('');setIsMemoryOpen(true)}
  return (
    <main className="chat-shell psyk-design" data-theme={prefs.theme} data-visual-composition="none">
      {mobileOpen&&<button className="design-mobile-shade" type="button" aria-label="Fechar histórico" onClick={()=>setMobileOpen(false)}/>}
      <aside className={`sidebar ${mobileOpen?'is-open':''}`} aria-label="Conversas">
        <nav className="side-nav" aria-label="Histórico de conversas">
          <div className="sidebar-header"><Brand wordmark/><button className="icon-action mobile-sidebar-close" type="button" aria-label="Fechar histórico" onClick={()=>setMobileOpen(false)}><Icon name="x"/></button></div>
          <button className="new-chat" type="button" aria-label="Novo chat" onClick={startNewChat}><Icon name="message-circle"/> Nova conversa</button>
          <div className="chat-list">
           {chatGroups.map(group=><section className="thread-group" key={group.label}><h2>{group.label}</h2>{group.chats.map(chat=>
            <div className={`chat-list-item ${currentActiveChatId===chat.id?'active':''}`} key={chat.id}>
             <button className="chat-title" type="button" aria-label={chat.title} aria-current={currentActiveChatId===chat.id?'page':undefined} onClick={()=>selectChat(chat.id)}><Icon name="message-circle"/><span>{chat.pinned&&<span className="visually-hidden" aria-label="Chat fixado">Fixado</span>}<strong>{chat.title}</strong><small>{formatDesignDate(chat.created_at)}</small></span></button>
             <button className="chat-menu-trigger" type="button" aria-label={`Opcoes de ${chat.title}`} aria-expanded={openChatMenuId===chat.id} onClick={()=>setOpenChatMenuId(current=>current===chat.id?null:chat.id)}>⋯</button>
             {openChatMenuId===chat.id&&<div className="chat-context-menu" role="menu"><button type="button" role="menuitem" onClick={()=>openRenameChat(chat.id)}>Renomear</button><button type="button" role="menuitem" onClick={()=>toggleChatPinned(chat.id)}>{chat.pinned?'Desfixar':'Fixar'}</button><button type="button" role="menuitem" className="danger" onClick={()=>deleteChat(chat.id)}>Excluir</button></div>}
            </div>)}</section>)}
          </div>
          <div className="design-profile">
            <button type="button" className="profile-trigger" aria-expanded={profileOpen} onClick={()=>setProfileOpen(v=>!v)}><Avatar prefs={prefs}/><strong>{prefs.name.trim()||'Você'}</strong><Icon name="chevron-up" size={14}/></button>
            <button type="button" className="icon-action" aria-label={prefs.theme==='dark'?'Mudar para tema claro':'Mudar para tema escuro'} onClick={()=>updatePreference('theme',prefs.theme==='dark'?'light':'dark')}><Icon name={prefs.theme==='dark'?'sun':'moon'}/></button>
            {profileOpen&&<div className="profile-menu" onKeyDown={e=>{if(e.key==='Escape')setProfileOpen(false)}}><button type="button" onClick={()=>navigate('settings')}><Icon name="settings"/>Configurações</button><button type="button" aria-pressed={debugActions} onClick={()=>{setDebugActions(v=>!v);setProfileOpen(false)}}>Diagnósticos no chat</button><button type="button" onClick={()=>{setProfileOpen(false);setIsResetDialogOpen(true)}} disabled={isResettingApp}>Apagar save</button></div>}
          </div>
        </nav>
      </aside>
      <section className="chat" aria-label="Conteúdo principal">
        <header className="design-mobile-header"><button className="icon-action" type="button" aria-label="Abrir histórico" aria-expanded={mobileOpen} onClick={()=>setMobileOpen(v=>!v)}><Icon name="menu"/></button><Brand wordmark/></header>
        {view==='chat'?<>
          <div ref={chatScrollContainer} className="messages" aria-label="Conversa" data-visual-regions={visibleMessages.length?'':undefined}>
            {!!visibleMessages.length&&<header className="design-chat-heading"><h1>{activeChatRecord?.title}</h1>{activeChatRecord&&<time dateTime={activeChatRecord.created_at}>{formatDesignDate(activeChatRecord.created_at)}</time>}</header>}
            {isBootstrapping&&!visibleMessages.length&&<p className="chat-status">Carregando conversas…</p>}
            {appError&&<p className="chat-status error" role="alert">{appError}</p>}
            {conversationMissing&&!appError&&<p className="chat-status" role="status">{aliasError??'Conversa não encontrada.'}</p>}
            {visibleMessages.map(item=><article className={`message ${item.author}`} key={item.id}>
              {item.author==='assistant'&&<div className="message-speaker">{prefs.mentor==='brand'?<Brand/>:<Icon name={prefs.mentor} size={25}/>}<strong>PsykChat</strong></div>}
              {item.author==='system'&&!debugActions?<details className="system-receipt"><summary>{item.memoryEvents?.length?resolveMemoryEventTitle(item.memoryEvents):'Registro de memória'}</summary>{renderMessageBody(item)}</details>:item.author==='system'&&item.memoryPrompt?<div className="message-copy system-copy"><button type="button" className="plain-action" aria-label={item.memoryFeedbacks?.length?'Mostrar prompt de feedback':'Mostrar prompt de criacao de memoria'} onClick={()=>setLlmPromptDialog({title:item.memoryFeedbacks?.length?'Prompt de feedback':'Prompt de criacao de memoria',text:item.memoryPrompt!})}>Ver prompt</button>{renderMessageBody(item)}</div>:<div className="message-copy">{renderMessageBody(item)}</div>}
              {item.author!=='system'&&<div className="message-actions" aria-label="Ações da mensagem">
                <button type="button" className="icon-action" aria-label="Copiar mensagem" title="Copiar mensagem" onClick={()=>copyLlmPrompt(item.text)}><Icon name="copy" size={15}/></button>
                {item.author==='user'?(debugActions&&<button type="button" className="icon-action design-debug-action" aria-label="Depurar similaridade das memorias" onClick={()=>openMemorySimilarityDebug(item.text)}>Similaridade</button>):<>
                  <button type="button" className="icon-action" aria-label="Ouvir resposta (não conectado)" title="Narração ainda não conectada" disabled><Icon name="volume-2" size={15}/></button>
                  <button type="button" className="icon-action" aria-label="O que consultou" onClick={()=>setMemoryMessageId(item.id)}><Icon name="book-open" size={15}/>O que consultou</button>
                  {debugActions&&<><button type="button" className="icon-action design-debug-action" aria-label="Resposta positiva" aria-pressed={item.rating===1} onClick={()=>rateAssistantMessage(item.id,1)}><Icon name="thumbs-up" size={15}/></button>
                  <button type="button" className="icon-action design-debug-action" aria-label="Resposta negativa" aria-pressed={item.rating===-1} onClick={()=>rateAssistantMessage(item.id,-1)}><Icon name="thumbs-down" size={15}/></button></>}
                </>}
              </div>}
              {currentActiveChatId && conversationUuid.test(currentActiveChatId) && conversationUuid.test(item.id) &&
                item.author==='assistant' && item.weeklyAudit && item.mentorAnalysis?.reason==='weekly_judgment' &&
                item.mentorAnalysis.method==='model' && <ChatIntervention key={currentActiveChatId+':'+item.id}
                  chatId={currentActiveChatId} turnId={item.id} source={dataSource}/>}
            </article>)}
            {currentActiveChatId && conversationUuid.test(currentActiveChatId) && lastVisibleTurn?.author==='assistant' &&
              lastVisibleTurn.weeklyAudit && conversationUuid.test(lastVisibleTurn.id) &&
              <ChatMentorInterview key={currentActiveChatId+':'+lastVisibleTurn.id} chatId={currentActiveChatId}
                turnId={lastVisibleTurn.id} dataSource={dataSource} scrollContainer={chatScrollContainer} />}
            {!isBootstrapping&&<WeeklyAudit key={currentActiveChatId??'draft'} empty={!visibleMessages.length}/>}
            {isSendingMessage&&sendingChatId===currentActiveChatId&&<p className="chat-status" role="status">PsykChat está respondendo…</p>}
          </div>
          <div className="composer-area"><form className="composer" onSubmit={sendMessage}>
            <button className="icon-action" type="button" aria-label="Criar memoria" title="Criar memória" onClick={openAdd}><Icon name="plus"/></button>
            <input ref={messageInputRef} value={message} onChange={e=>setMessage(e.target.value)} placeholder="Converse com o PsykChat…" aria-label="Mensagem" maxLength={APP_CONFIG.maxCaracteresMemoryContext} disabled={isBootstrapping||isCreatingFirstMessage}/>
            <button className="icon-action" type="button" aria-label="Ditado (não conectado)" title="Ditado ainda não conectado" disabled><Icon name="mic"/></button>
            <button className="icon-action send-design" type="submit" aria-label={isSendingMessage?'Agendar':'Enviar'} disabled={isBootstrapping||isCreatingFirstMessage||(!currentActiveChatId&&isSendingMessage)||!message.trim()}><Icon name="send"/></button>
          </form>{queuedMessagesForActiveChat.length>0&&<p className="composer-queue-status" role="status">{queuedMessagesForActiveChat.length} na fila de envio.</p>}</div>
        </>:<div className="settings-scroller"><Settings tab={view==='personality'?'personality':view==='memories'?'memory':'general'} selectTab={target=>navigate(target==='personality'?'personality':target==='memory'?'memories':'settings')} back={()=>navigate('chat')} prefs={prefs} update={updatePreference}>
          {view==='personality'?<PersonalProfilePanel dataSource={dataSource}/>:<section className="settings-content" aria-labelledby="memory-settings-title">
            <div className="settings-memory-intro"><div><h2 id="memory-settings-title">Memória</h2><p>O que o mentor guarda para dar continuidade às conversas.</p></div><button className="primary-action" type="button" onClick={openAdd}><Icon name="plus"/>Adicionar memória</button></div>
            {memoryNotice&&<p role="status" className="setting-status">{memoryNotice}</p>}
            {(archiveError || importError || (memoryActionError && !viewedArchive && !deletingMemory)) && <p role="alert" className="setting-status">{archiveError || importError || memoryActionError} <button type="button" className="plain-action" onClick={()=>{setMemoryActionError('');setMemoryListVersion(value=>value+1)}}>Atualizar</button></p>}
            <div className="settings-memory-table">
            <div className="memories-toolbar" role="group" aria-label="Filtros e busca">
               <label className="design-table-search"><Icon name="search"/><input
                 className="memories-search"
                 type="search"
                 value={memorySearch}
                 placeholder="Pesquisar memórias"
                 aria-label="Buscar memoria"
                 onChange={(event) => {
                   setMemorySearch(event.target.value)
                   setTablePage(0)
                 }}
               /></label>
               <select id="memory-view-filter" className="memories-sort" aria-label="Exibir memórias" value={memoryView} onChange={event=>{setMemoryView(event.target.value === 'archived'?'archived':'available');setTablePage(0);setMemoryActionError('');setArchiveError('')}}>
                 <option value="available">Disponíveis</option>
                 <option value="archived">Arquivadas</option>
               </select>
               <select
                 className="memories-sort"
                 aria-label="Ordenar memorias"
                 value={memorySort}
                 onChange={(event) => {
                   setMemorySort(event.target.value as MemorySort)
                   setTablePage(0)
                 }}
               >
                 <option value="updated-desc">Atualização: mais recente</option>
                 <option value="updated-asc">Atualização: mais antiga</option>
                 <option value="created-desc">Criação: mais recente</option>
                 <option value="created-asc">Criação: mais antiga</option>
                 <option value="usage-desc">Uso: maior primeiro</option>
                 <option value="usage-asc">Uso: menor primeiro</option>
                 <option value="feedback-desc">Feedback: maior primeiro</option>
                 <option value="feedback-asc">Feedback: menor primeiro</option>
               </select>

            </div>

            <div className="memories-table-wrap">
              <div className="memory-table-window" tabIndex={0} role="region" aria-label="Tabela de memórias"><table className="memories-table" aria-label="Lista de memorias">
                <thead>
                  <tr>
                    <th>Texto</th>
                    <th>Status</th>
                    <th>Uso</th>
                    <th>Criado em</th>
                    <th>Atualizado em</th>
                    <th>Ações</th>
                  </tr>
                 </thead>
                 <tbody>
                    {paginatedMemories.length > 0 ? paginatedMemories.map((row) => {
                      const m = row.item
                      if (row.kind === 'local-archive') return (
                        <tr key={'archive:'+m.id} data-memory-origin="local-archive">
                          <td><span className="archive-memory-preview">{m.text}</span></td>
                          <td>Importada <span>{row.item.version} · local</span>{row.item.status==='archived'&&<div>Arquivada</div>}</td>
                          <td className="num">—</td><td>—</td><td>—</td>
                          <td className="memory-actions"><button type="button" aria-label="Ver memória importada" onClick={()=>{setMemoryActionError('');setImportEdit(null);setViewedArchive(row.item)}}>Ver</button></td>
                        </tr>
                      )
                      if (row.kind === 'archived') return (
                        <tr key={'archived:'+row.item.id} data-memory-origin="archived">
                          <td>{row.item.text}</td><td>Arquivada</td><td className="num">—</td>
                          <td>{row.item.created_at}</td><td>{row.item.updated_at}</td>
                          <td className="memory-actions">
                            <button type="button" disabled={memoryBusy} onClick={()=>void manageMemory('restore',row.item.id)}>Restaurar</button>
                            <button type="button" disabled={memoryBusy} onClick={()=>requestMemoryDeletion(row.item)}>Apagar</button>
                          </td>
                        </tr>
                      )
                      const active = row.item
                      return (
                        <tr key={'active:'+active.id} data-memory-origin="active">
                          <td>{active.text}</td>
                          <td>
                            {active.statusHistory.length > 0 ? sortMemoryStatusHistory(active.statusHistory).map((item, index) => (
                              <div key={`${item.status}-${item.at}-${index}`}>
                                {renderMemoryStatusLabel(item.status)} · {formatRelativeTime(item.at)}
                              </div>
                            )) : '-'}
                          </td>
                          <td className="num">{active.usage_count}</td>
                          <td>{active.created_at}</td>
                          <td>{active.updated_at}</td>
                         <td className="memory-actions">
                           <button type="button" onClick={() => openMemoryEditor(active)}>Editar</button>
                           {dataSource.setMemoryArchived&&<button type="button" disabled={memoryBusy} onClick={()=>void manageMemory('archive',active.id)}>Arquivar</button>}
                           <button type="button" disabled={memoryBusy} onClick={() => requestMemoryDeletion(active)}>Apagar</button>
                         </td>
                       </tr>
                      )
                     }) : (
                       <tr>
                         <td className="empty-state" colSpan={6}>Nenhuma memória encontrada.</td>
                       </tr>
                     )}
                 </tbody>
              </table></div>
              {totalTablePages>1&&<div className="pagination" role="group" aria-label="Paginacao da tabela">
                 <button type="button" disabled={currentTablePage === 0} onClick={() => setTablePage((p) => Math.max(0, p - 1))}>Anterior</button>
                 <span className="page-info">{currentTablePage + 1} de {totalTablePages}</span>
                 <button type="button" disabled={currentTablePage >= totalTablePages - 1} onClick={() => setTablePage((p) => Math.min(totalTablePages - 1, p + 1))}>Seguinte</button>
              </div>}
            </div>

            {memoryView==='available'&&paginatedClusters.length>0&&<section className="clusters" aria-label="Agrupamentos de memorias">
              <header className="clusters-header">
                <h2>Memorias relacionadas</h2>
                <p>Agrupamentos sugeridos a partir das memorias salvas no SQLite.</p>
              </header>
              <div className="cluster-grid">
                {paginatedClusters.length > 0 ? paginatedClusters.map((cluster) => (
                  <article className="cluster-card" key={cluster.id}>
                    <span className="cluster-count">{cluster.items.length} memorias · {cluster.similarityPercent}% de similaridade</span>
                    <div className="cluster-table" role="table" aria-label={`Memorias do agrupamento ${cluster.id}`}>
                      <div className="cluster-table-head" role="row">
                        <span role="columnheader">Memoria</span>
                        <span role="columnheader">Uso</span>
                        <span role="columnheader">Feedback</span>
                        <span role="columnheader" className="cluster-table-actions-label">Acoes</span>
                      </div>
                      <ul>
                        {cluster.items.map((item) => (
                          <li key={item.id} className="cluster-item" role="row">
                            <span className="cluster-item-text" role="cell" title={item.text}>{item.text}</span>
                            <span className="cluster-item-usage" role="cell">{item.usage_count}</span>
                            <span className="cluster-item-feedback" role="cell">{item.feedback_score}</span>
                            <span className="cluster-item-actions" role="cell">
                              <button type="button" aria-label="Editar memoria" onClick={() => openMemoryEditor(item)}>
                                <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                                  <path d="M15.4998 5.50067L18.3282 8.3291M13 21H21M3 21.0004L3.04745 20.6683C3.21536 19.4929 3.29932 18.9052 3.49029 18.3565C3.65975 17.8697 3.89124 17.4067 4.17906 16.979C4.50341 16.497 4.92319 16.0772 5.76274 15.2377L17.4107 3.58969C18.1918 2.80865 19.4581 2.80864 20.2392 3.58969C21.0202 4.37074 21.0202 5.63707 20.2392 6.41812L8.37744 18.2798C7.61579 19.0415 7.23497 19.4223 6.8012 19.7252C6.41618 19.994 6.00093 20.2167 5.56398 20.3887C5.07171 20.5824 4.54375 20.6889 3.48793 20.902L3 21.0004Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                </svg>
                              </button>
                              <button type="button" aria-label="Apagar memoria" onClick={() => requestMemoryDeletion(item)}>✕</button>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </article>
                )) : (
                  <p className="chat-status">Nenhum agrupamento sugerido.</p>
                )}
               </div>
              <div className="pagination" role="group" aria-label="Paginacao dos agrupamentos">
                <button type="button" disabled={currentClusterPage === 0} onClick={() => setClusterPage((p) => p - 1)}>Anterior</button>
                <span className="page-info">{currentClusterPage + 1} de {totalClusterPages}</span>
                <button type="button" disabled={currentClusterPage >= totalClusterPages - 1} onClick={() => setClusterPage((p) => p + 1)}>Seguinte</button>
              </div>
            </section>}
          </div>
          </section>}
        </Settings></div>}
        {view!=='chat'&&appError&&<p className="chat-status error" role="alert">{appError}</p>}
        {sourcesMessage&&!isMemoryOpen&&<DesignModal title="O que consultou" description="Fontes registradas para esta resposta." close={()=>setMemoryMessageId(null)}>
            {(sources.length>0||!sourcesMessage.weeklyAudit)&&<ul className="consulted-items">{sources.length>0?sources.map(({item,similarity})=><li className="consulted-item" key={item.id}><strong>Memória</strong><p>{item.text}</p><small>{similarity===null?'':similarity+'% de similaridade · '}{formatMemoryAge(item.created_at)}</small><div className="memory-entry-actions"><button type="button" className="plain-action" aria-label="Editar memoria" onClick={()=>openMemoryEditor(item)}>Editar</button><button type="button" className="plain-action" aria-label="Apagar memoria" onClick={()=>requestMemoryDeletion(item)}>Apagar</button></div></li>):<li>Nenhuma fonte foi registrada nesta resposta.</li>}</ul>}
            {sourcesMessage.weeklyAudit&&<WeeklyAuditTurnDetails report={sourcesMessage.weeklyAudit}/>}
            {(sourcesMessage.mentorAnalysis||sourcesMessage.weeklyAudit)&&<MentorAnalysisDetails analysis={sourcesMessage.mentorAnalysis}/>}
            {sourcesMessage.usage&&<TurnUsageDetails usage={sourcesMessage.usage}/>}{sourcesMessage.memoryPrompt&&<button type="button" className="plain-action" aria-label="Mostrar prompt da tentativa de memoria" onClick={()=>{setMemoryMessageId(null);setLlmPromptDialog({title:'Prompt da tentativa de memoria',text:sourcesMessage.memoryPrompt!})}}>Ver tentativa de memória</button>}
        </DesignModal>}
        {view==='memories'&&viewedArchive&&<DesignModal title="Memória importada" description={viewedArchive.version+' · '+(viewedArchive.status==='archived'?'Arquivada, fora das consultas':'Fonte local importada')} close={()=>{if(!memoryBusy){setViewedArchive(null);setImportEdit(null);setMemoryActionError('')}}}>
          <p><strong>{viewedArchive.title}</strong>{formatDesignDate(viewedArchive.imported_at)&&<> · Importada em <time dateTime={viewedArchive.imported_at}>{formatDesignDate(viewedArchive.imported_at)}</time></>}</p>
          {memoryActionError&&!deletingMemory&&<p role="alert">{memoryActionError}</p>}
          {importEdit===null ? <p className="archive-memory-full">{viewedArchive.text}</p> :
            <>
              <label htmlFor="imported-memory-text">Texto da memória importada</label>
              <textarea id="imported-memory-text" autoFocus rows={8} value={importEdit} aria-invalid={importEditHasLineBreak}
                aria-describedby="imported-memory-line-help" onChange={event=>setImportEdit(event.target.value)} />
              <p id="imported-memory-line-help" className="setting-status" aria-live="polite">
                {importEditHasLineBreak ? 'Remova as quebras de linha para salvar.' : 'A memória importada deve ficar em uma única linha.'}
              </p>
            </>}
          {dataSource.mutateImportedMemory&&typeof viewedArchive.revision==='number'&&<div className="dialog-actions">
            {importEdit===null ? <>
              {viewedArchive.status==='local_archive'&&<button type="button" className="plain-action" disabled={memoryBusy} onClick={()=>setImportEdit(viewedArchive.text)}>Editar</button>}
              <button type="button" className="plain-action" disabled={memoryBusy} onClick={()=>void manageMemory(viewedArchive.status==='archived'?'restore':'archive',viewedArchive.id,viewedArchive)}>{viewedArchive.status==='archived'?'Restaurar':'Arquivar'}</button>
              <button type="button" className="plain-action" disabled={memoryBusy} onClick={()=>requestMemoryDeletion(viewedArchive,viewedArchive)}>Apagar</button>
            </> : <>
              <button type="button" className="plain-action" disabled={memoryBusy} onClick={()=>setImportEdit(null)}>Cancelar edição</button>
              <button type="button" className="primary-action" disabled={memoryBusy||!importEdit.trim()||importEditHasLineBreak} onClick={()=>void manageMemory('edit',viewedArchive.id,viewedArchive,importEdit)}>Salvar alterações</button>
            </>}
          </div>}
        </DesignModal>}
        {deletingMemory&&<DesignModal title="Apagar memória definitivamente?" description="Esta memória será removida do PsykChat e não poderá ser recuperada pelo aplicativo." close={()=>{if(!memoryBusy){setDeletingMemory(null);setMemoryActionError('')}}}>
          <p className="archive-memory-preview">{deletingMemory.text}</p>
          {memoryActionError&&<p role="alert">{memoryActionError}</p>}
          <div className="dialog-actions">
            <button type="button" className="plain-action" data-initial-focus disabled={memoryBusy} onClick={()=>{setDeletingMemory(null);setMemoryActionError('')}}>Cancelar</button>
            <button type="button" className="primary-action" disabled={memoryBusy} onClick={()=>void manageMemory('delete',deletingMemory.id,deletingMemory.imported)}>Apagar definitivamente</button>
          </div>
        </DesignModal>}
        {isMemoryOpen&&<DesignModal title={editingMemoryId===null?'Adicionar memória':'Editar memória'} description="Escreva algo que o mentor deve lembrar nas próximas conversas." close={()=>setIsMemoryOpen(false)}><form onSubmit={editingMemoryId===null?createMemory:editMemory}>
          {editingMemoryId===null&&<label className="memory-title-field">Título (opcional)<input aria-label="Título da memória" maxLength={75} value={memoryTitle} onChange={e=>setMemoryTitle(e.target.value)}/></label>}
          <label htmlFor="saved-memory-text">O que o mentor deve lembrar?</label>
          <textarea id="saved-memory-text" data-initial-focus rows={4} value={memory} onChange={e=>setMemory(e.target.value)} aria-label="Nova memoria" placeholder="Ex.: Prefere respostas curtas" maxLength={APP_CONFIG.maxCaracteresMemory}/>
          <p className="setting-status">{editingMemoryId===null?newMemoryText.length:memory.length}/{APP_CONFIG.maxCaracteresMemory}</p><div className="dialog-actions"><button className="plain-action" type="button" onClick={()=>setIsMemoryOpen(false)}>Cancelar</button><button className="primary-action" type="submit" disabled={!memory.trim()||(editingMemoryId===null&&newMemoryText.length>APP_CONFIG.maxCaracteresMemory)}>{editingMemoryId===null?'Salvar memória':'Salvar'}</button></div>
        </form></DesignModal>}
        {memorySimilarityDebug && (
          <div className="modal-backdrop" role="presentation" onMouseDown={() => setMemorySimilarityDebug(null)}>
            <section
              className="memory-similarity-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="memory-similarity-title"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <header className="memory-similarity-header">
                <div>
                  <h1 id="memory-similarity-title">Similaridade das memorias</h1>
                  <p title={memorySimilarityDebug.text}>Mensagem: {memorySimilarityDebug.text}</p>
                </div>
                <button type="button" aria-label="Fechar diagnostico de similaridade" onClick={() => setMemorySimilarityDebug(null)}>Fechar</button>
              </header>

              {memorySimilarityDebug.error ? (
                <p className="memory-similarity-error" role="alert">{memorySimilarityDebug.error}</p>
              ) : isLoadingMemorySimilarityDebug && !memorySimilarityDebug.result ? (
                <p className="memory-similarity-status">Calculando similaridades...</p>
              ) : (
                <>
                  <div className="memory-similarity-table-wrap">
                    <table className="memories-table" aria-label="Similaridade de embedding das memorias">
                      <thead>
                        <tr>
                          <th>Memoria</th>
                          <th className="num">Embedding</th>
                          <th className="num">Feedback</th>
                          <th className="num">Uso</th>
                        </tr>
                      </thead>
                      <tbody>
                        {memorySimilarityDebug.result?.items.length ? memorySimilarityDebug.result.items.map((memoryItem) => (
                          <tr key={memoryItem.id}>
                            <td>{memoryItem.text}</td>
                            <td className="num">{memoryItem.embeddingSimilarityPercent}%</td>
                            <td className="num">{memoryItem.feedback_score}</td>
                            <td className="num">{memoryItem.usage_count}</td>
                          </tr>
                        )) : (
                          <tr>
                            <td className="empty-state" colSpan={4}>Nenhuma memoria salva.</td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                  {memorySimilarityDebug.result && (
                    <div className="pagination" role="group" aria-label="Paginacao da similaridade de embedding">
                      <button
                        type="button"
                        disabled={isLoadingMemorySimilarityDebug || memorySimilarityDebug.result.page === 0}
                        onClick={() => loadMemorySimilarityDebug(memorySimilarityDebug.text, memorySimilarityDebug.result!.page - 1)}
                      >
                        Anterior
                      </button>
                      <span className="page-info">{memorySimilarityDebug.result.page + 1} de {memorySimilarityDebug.result.totalPages}</span>
                      <button
                        type="button"
                        disabled={isLoadingMemorySimilarityDebug || memorySimilarityDebug.result.page >= memorySimilarityDebug.result.totalPages - 1}
                        onClick={() => loadMemorySimilarityDebug(memorySimilarityDebug.text, memorySimilarityDebug.result!.page + 1)}
                      >
                        Seguinte
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        )}

        {llmPromptDialog && (
          <div className="modal-backdrop" role="presentation" onMouseDown={() => setLlmPromptDialog(null)}>
            <section
              className="memory-prompt-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="memory-prompt-title"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <header className="memory-prompt-header">
                <h1 id="memory-prompt-title">{llmPromptDialog.title}</h1>
                <div className="memory-prompt-actions">
                  <button type="button" aria-label="Copiar prompt" onClick={() => copyLlmPrompt(llmPromptDialog.text)}>Copiar</button>
                  <button type="button" aria-label="Fechar prompt" onClick={() => setLlmPromptDialog(null)}>Fechar</button>
                </div>
              </header>
              <pre>{llmPromptDialog.text}</pre>
            </section>
          </div>
        )}

        {editingChatId !== null && (
          <div className="modal-backdrop" role="presentation" onMouseDown={() => { setEditingChatId(null); setChatTitle('') }}>
            <form className="memory-modal rename-modal" onSubmit={(e) => { e.preventDefault(); saveChatRename() }} onMouseDown={(event) => event.stopPropagation()}>
              <h1>Renomear esta conversa</h1>
              <input
                ref={chatTitleInputRef}
                autoFocus
                value={chatTitle}
                onChange={(event) => setChatTitle(event.target.value)}
                onKeyDown={handleChatRenameKeyDown}
                placeholder="Titulo da conversa"
                aria-label="Renomear conversa"
              />
              <div className="modal-actions">
                <button type="button" onClick={() => { setEditingChatId(null); setChatTitle('') }}>Cancelar</button>
                <button type="submit" disabled={!chatTitle.trim()}>Renomear</button>
              </div>
            </form>
          </div>
        )}

        {isResetDialogOpen && (
          <div className="modal-backdrop" role="presentation" onMouseDown={() => { if (!isResettingApp) setIsResetDialogOpen(false) }}>
            <form className="memory-modal confirm-reset-modal" onSubmit={(event) => { event.preventDefault(); resetAppData() }} onMouseDown={(event) => event.stopPropagation()}>
              <h1>Apagar todo o save?</h1>
              <p className="confirm-reset-copy">Isso vai limpar conversas, memorias e feedbacks do SQLite e recriar um chat vazio.</p>
              <div className="modal-actions">
                <button type="button" onClick={() => setIsResetDialogOpen(false)} disabled={isResettingApp}>Cancelar</button>
                <button className="danger-action" type="submit" disabled={isResettingApp}>{isResettingApp ? 'Apagando...' : 'Apagar tudo'}</button>
              </div>
            </form>
          </div>
        )}

      </section>
    </main>
  )
}

export default App
