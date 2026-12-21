export type Message = {
  id: string
  author: 'assistant' | 'user' | 'system'
  text: string
  memoryIds?: string[]
  memoryMatches?: MemoryMatch[]
  rating?: -1 | 0 | 1
  memoryEvent?: MemoryEvent
  memoryEvents?: MemoryEvent[]
  memoryFeedbacks?: MemoryFeedback[]
  memoryPrompt?: string
  usage?: TurnUsage
  weeklyAudit?: WeeklyAuditEvidence
  mentorAnalysis?: MentorAnalysis
}

export type UsageAmounts = {
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
}

export type TurnUsage = UsageAmounts & {
  byStage: Record<string, UsageAmounts>
}

export type MemoryMatch = {
  memoryId: string
  similarityPercent: number
}

export type MemoryStatus = {
  status: 'positive' | 'negative'
  at: string
}

export type MemoryEvent = {
  action: 'create'
  status: 'created' | 'rejected'
  reason: 'created' | 'empty' | 'too_long' | 'already_exists' | 'too_similar'
  sourceText: string
  memoryId?: string
  storedText?: string
  conflictingMemoryText?: string
  similarityPercent?: number
  embeddingSimilarityPercent?: number
  lexicalSimilarityPercent?: number
  truthSimilaritySource?: 'embedding' | 'lexical'
  similarityThresholdPercent?: number
  maxCharacters?: number
  characterCount?: number
  detail: string
}

export type MemoryFeedback = {
  memoryId?: string
  memoryText: string
  score: -1 | 0 | 1
  status: 'positive' | 'negative' | 'neutral'
  detail: string
}

export type Memory = {
  id: string
  text: string
  created_at: string
  updated_at: string
  feedback_score: number
  usage_count: number
  embedding: number[]
  statusHistory: MemoryStatus[]
}

export type MemoryEmbeddingSimilarity = Pick<Memory, 'id' | 'text' | 'created_at' | 'updated_at' | 'feedback_score' | 'usage_count'> & {
  embeddingSimilarityPercent: number
}

export type MemoryEmbeddingSimilarityPage = {
  items: MemoryEmbeddingSimilarity[]
  page: number
  pageSize: number
  total: number
  totalPages: number
}

export type Chat = {
  id: string
  title: string
  created_at: string
  updated_at: string
  history_chat_json: string
  messages: Message[]
  pinned: boolean
}


type FocusAttention = {
  status: 'observed' | 'partial' | 'unavailable' | 'no_observed_activity'
  signals: { kind: string; subject: string | null; category: 'earn' | 'neutral' | 'spend' | 'unclassified'; duration_ms: number }[]
}
type Focus = ({status:'observed'|'no_observed_activity',history_totals_ms:Record<'earn'|'neutral'|'spend',number>} | {status:'unavailable'}) & {attention?: FocusAttention}
type Timer = {status:'observed'|'partial'|'no_confirmed_intervals',confirmed_seconds:number,closed_interval_count:number,excluded_active_or_interrupted:number,invalid_record_count:number} | {status:'unavailable'}
type PyxisRef = {task_id:number,url:string,event_id?:string,due_date?:string,title?:string}
type PyxisTasks = {count:number,references:PyxisRef[],invalid_records:number}
type Pyxis = {
  status:'observed'|'partial'|'unavailable'
  completed_tasks_in_window?:PyxisTasks
  currently_open_overdue_tasks_due_in_window?:PyxisTasks & {as_of_recife_date:string}
  current_goals?:{count:number,ids:string[],invalid_records:number}
}
type EvidenceCard = {title:string,description?:string,createdAt?:string,created?:boolean,modified?:boolean,date?:string,url?:string}
type CompletionChannel = 'verified_agent' | 'browser_channel' | 'unverified'
type TaskAssignment = 'dot_only' | 'owner_only' | 'shared' | 'unassigned' | 'unknown'
type CompletionEvidence = {
  status: string
  assignmentStatus: string
  channels: Partial<Record<CompletionChannel, number | null>>
  assignment: Partial<Record<TaskAssignment, number | null>>
  items: { title: string; url?: string; channel: CompletionChannel | null; actorLabel?: string; assignment: TaskAssignment | null }[]
}
type VaultThemes = { status: string; taggedNotes: number | null; descriptionCount: number | null; items: {label:string,count:number}[] }
type WeeklyKnowledge = {
  vault:{status:string,total:number|null,created:number|null,modified:number|null,items:EvidenceCard[],themes?:VaultThemes}
  notes:{status:string,count:number|null,items:EvidenceCard[]}
  ideas:{status:string,count:number|null,items:EvidenceCard[]}
  completions?: CompletionEvidence
  goalActivity?: Partial<Record<'created'|'updated'|'deleted',number|null>>
  goals:{status:string,count:number|null,linkedCompletions?:number|null,url?:string,items:{title:string,linked:number|null,movements?:{completed:number|null}}[]}
}
export type WeeklyAuditEvidence = {version:1,knowledge?:WeeklyKnowledge,observation?:{mode:'scheduled'|'live'|'previous',checked_at:string},window:{from_inclusive:string,to_exclusive:string,zone:string},sources:{focus:Focus,work_timer:Timer,pyxis?:Pyxis}}

export type MentorContextState = 'unavailable' | 'not_relevant' | 'not_used' | 'used'
export type MentorReferenceKind = 'profile' | 'memory' | 'archive_memory' | 'counselor' | 'pyxis_completions' | 'pyxis_goal_links' | 'focus' | 'work_timer'
export type MentorReference = { kind: MentorReferenceKind; id: number | string; stage: 'local_selection' | 'local_render' }

export type MentorAnalysis = {
  context?: Partial<Record<'profile' | 'memory' | 'archiveMemory' | 'counselor', MentorContextState>>
  used?: MentorReference[]
  counselorCitation?: { title: string; locator?: string }

  method: 'model' | 'rules' | 'fallback'
  reason: 'weekly_judgment' | 'factual_lookup' | 'not_enough_data' | 'unusable_model_response' | 'model_unavailable' | 'output_limit'
  inputs: string[]
}

export type ArchivedMemory = Pick<Memory, 'id' | 'text' | 'created_at' | 'updated_at'> & { archived_at: string }
export type ImportedMemoryAction = 'edit' | 'archive' | 'restore' | 'delete'

export type LocalMemoryArchiveEntry = {
  id: string
  version: string
  title: string
  text: string
  status: 'local_archive' | 'archived'
  revision?: number
  imported_at: string
}

export type PersonalAxisId = 'work_style' | 'decision' | 'communication' | 'learning' | 'goals' | 'routine'
export type PersonalAxisSource = 'no_data' | 'declared' | 'inferred' | 'corrected'
export type WeeklyTaskAction = 'define_done' | 'protect_or_reschedule'
export type PersonalAxis = {
  id: PersonalAxisId
  label: string
  text: string | null
  rating: number | null
  ratingSource: 'declared' | 'corrected' | null
  weeklyTaskAction?: WeeklyTaskAction | null
  weeklyTaskActionSource?: 'declared' | 'corrected' | null
  source: PersonalAxisSource
  revision: number
  updatedAt: string | null
  evidence: string[]
  coverage: { evidenceCount: number; hasEvidence: boolean }
}
export type PersonalProfile = { version: 1; axes: PersonalAxis[] }
export type PersonalAxisEdit = {
  axis: PersonalAxisId
  expectedRevision: number
  action: 'declare' | 'correct' | 'refute'
  text?: string | null
  rating?: number | null
  weeklyTaskAction?: WeeklyTaskAction | null
}
export type PersonalAxisEditResult = { axis: PersonalAxis; conflict?: false } | { axis: PersonalAxis; conflict: true }

export type PersonalEvidenceStatus = 'observed' | 'partial' | 'unavailable' | 'no_observed_activity' | 'no_confirmed_intervals'
export type PersonalObservation = {
  id: string
  status: PersonalEvidenceStatus
  period: 'weekly' | 'current_links'
  facts: Record<string, unknown>
  links: { label: string; url: string }[]
}
export type PersonalEvidence = {
  status: 'observed' | 'partial' | 'unavailable' | 'previous'
  window: { from: string; to: string; zone: string } | null
  checkedAt: string | null
  observations: PersonalObservation[]
}
