import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ACTIVE_TEXT_MODEL, activeProviderSettings } from './modelPolicy.mjs'
import { summarizeUsage, usageRecord } from './openRouterUsage.mjs'
import { classifyWeeklyReview, answerWeeklyReview } from './weeklyMentor.mjs'
import { coachWeekly } from './weeklyCoaching.mjs'
import { createMentorInterviewChat } from './mentorInterviewChat.mjs'
import { createInterventionLedger } from './interventionLedger.mjs'
import { chatUuidSql, migrateChatIdentity, migrateMessageIdentity, prepareConversationResolver, publicMessageId, resolveMessageReference, isMessageRecord } from './chatIdentity.mjs'
import { migrateMemoryIdentity, prepareMemoryIdentity } from './memoryIdentity.mjs'
import { createMemoryLifecycle } from './memoryLifecycle.mjs'

const DEFAULT_APP_CONFIG = {
  maxCaracteresMemory: 80,
  maxCaracteresMemoryToCreateMemory: 500,
  maxCaracteresMemoryContext: 500,
  maxMemoriesPerReply: 20,
  embeddingSimilarityThreshold: 0.4,
  similarityThresholdToCreate: 0.86,
}

const APP_CONFIG_PATH = path.resolve(process.cwd(), 'src', 'config.ts')

const DEFAULT_SEED_DATA = { chats: [], memories: [] }
const DEFAULT_CHAT_TITLE = 'Novo chat'
const NO_SIMILAR_MEMORY_LABEL = 'nenhuma memoria existente'

function normalizeText(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function compactWhitespace(value) {
  return value.replace(/\s+/g, ' ').trim()
}

function looksLikeDeclarativeAnswer(value) {
  const normalized = normalizeText(compactWhitespace(value))
  if (!normalized) return false

  return /^(o que|como) costuma (melhorar|ajudar|funcionar) e\b/.test(normalized)
}

function messageLooksLikeQuestion(value) {
  const normalized = compactWhitespace(value)
  if (!normalized) return false
  if (normalized.includes('?')) return true
  if (clauseLooksLikeExplicitDeclaration(normalized) || looksLikeDeclarativeAnswer(normalized)) return false
  return /^(o que|qual|quais|quem|como|quando|onde|por que|porque|sera|ser[aá]|devo|posso|voce|você)\b/i.test(normalized)
}

function clauseLooksLikeExplicitDeclaration(value) {
  const normalized = normalizeText(compactWhitespace(value))
  if (!normalized) return false

  return (
    /\b(meu|minha|meus|minhas)\b/.test(normalized)
    && /\b(se chama|chama|e|sao|tenho|trabalho|moro|gosto|prefiro|uso|quero|preciso)\b/.test(normalized)
  ) || /\beu\b/.test(normalized)
    && /\b(tenho|sou|estou|trabalho|moro|gosto|prefiro|uso|quero|preciso)\b/.test(normalized)
}

function questionContainsDeclarativePrefix(value) {
  const normalized = compactWhitespace(value)
  if (!messageLooksLikeQuestion(normalized)) return false

  // A later question does not turn a separate declaration into a question.
  // Reuse the same evidence predicate as for a comma-delimited declaration.
  const statements = normalized.split(/(?<=[.!?])\s+/u)
  if (statements.length > 1 && statements.some((fragment) => (
    !fragment.includes('?') && clauseLooksLikeExplicitDeclaration(fragment)
  ))) return true

  const separatorMatch = normalized.match(/^(.*?)[,;:-]\s*[^,;:-?]+\??$/)
  if (!separatorMatch) return false

  return clauseLooksLikeExplicitDeclaration(separatorMatch[1] ?? '')
}

function loadSourceAppConfig() {
  try {
    const source = fs.readFileSync(APP_CONFIG_PATH, 'utf8')
    const match = source.match(/export const APP_CONFIG = (\{[\s\S]*?\}) as const/)
    if (!match) return {}
    return Function(`"use strict"; return (${match[1]})`)()
  }
  catch {
    return {}
  }
}

function normalizeMemoryText(value) {
  return compactWhitespace(value).replace(/[.!?]+$/g, '')
}

function toPercent(value) {
  return Math.round(Math.max(0, value) * 100)
}

function tokenize(value) {
  return normalizeText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2)
}

function lexicalSimilarity(first, second) {
  const firstTokens = new Set(tokenize(first))
  const secondTokens = new Set(tokenize(second))
  if (firstTokens.size === 0 || secondTokens.size === 0) return 0

  function tokensMatch(firstToken, secondToken) {
    if (firstToken === secondToken) return true
    if (firstToken.length < 5 || secondToken.length < 5) return false
    return firstToken.startsWith(secondToken) || secondToken.startsWith(firstToken)
  }

  let intersection = 0
  const matchedSecondTokens = new Set()
  for (const token of firstTokens) {
    const match = [...secondTokens].find((candidate) => !matchedSecondTokens.has(candidate) && tokensMatch(token, candidate))
    if (!match) continue
    matchedSecondTokens.add(match)
    intersection += 1
  }

  const union = firstTokens.size + secondTokens.size - intersection
  const overlap = intersection / union
  const firstNormalized = normalizeText(first)
  const secondNormalized = normalizeText(second)
  if (firstNormalized && secondNormalized && (firstNormalized.includes(secondNormalized) || secondNormalized.includes(firstNormalized))) {
    return Math.max(overlap, 0.82)
  }

  return overlap
}

function cosineSimilarity(first = [], second = []) {
  if (first.length === 0 || second.length === 0 || first.length !== second.length) return 0

  let dot = 0
  let firstMagnitude = 0
  let secondMagnitude = 0
  for (let index = 0;index < first.length;index += 1) {
    dot += first[index] * second[index]
    firstMagnitude += first[index] ** 2
    secondMagnitude += second[index] ** 2
  }

  if (firstMagnitude === 0 || secondMagnitude === 0) return 0
  return dot / (Math.sqrt(firstMagnitude) * Math.sqrt(secondMagnitude))
}

function toIsoDay(date = new Date()) {
  return date.toISOString().slice(0, 10)
}

function daysSince(date) {
  const parsed = new Date(date)
  const diff = Date.now() - parsed.getTime()
  return Math.max(0, Math.floor(diff / (1000 * 60 * 60 * 24)))
}

function now() {
  return new Date().toISOString()
}

function parseStatusHistory(statusHistoryJson) {
  try {
    const parsed = JSON.parse(statusHistoryJson)
    if (!Array.isArray(parsed)) return []

    return parsed.filter((item) => (
      item
      && (item.status === 'positive' || item.status === 'negative')
      && typeof item.at === 'string'
    ))
  }
  catch {
    return []
  }
}

function serializeStatusHistory(statusHistory) {
  return JSON.stringify(statusHistory)
}

function serializeHistory(messages) {
  return JSON.stringify(messages.map(hydrateMessage))
}

function parseHistory(historyChatJson) {
  try {
    const parsed = JSON.parse(historyChatJson)
    return Array.isArray(parsed) ? parsed.filter(isMessageRecord).map(hydrateMessage) : []
  }
  catch {
    return []
  }
}

function hydrateMessage(message) {
  return {
    ...message,
    rating: message.rating ?? 0,
    memoryIds: message.memoryIds ?? [],
    memoryMatches: message.memoryMatches ?? [],
  }
}

function buildChatText(entries) {
  return entries.map((entry) => `${entry.role}: ${entry.content}`).join('\n')
}

function isLocalWeeklyMessage(message) {
  return message?.author === 'assistant' && (message.weeklyAudit != null || message.mentorAnalysis != null)
}

// Weekly coaching can render private source names and curated quotations
// locally. Neither its final text nor its immediately preceding request is
// available to the normal model, memory extractor, or embedding input.
function modelHistoryMessages(messages) {
  const exclude = new Set()
  const requestIds = new Set()
  for (let i=0;i<messages.length;i++) if (isLocalWeeklyMessage(messages[i])) {
    exclude.add(i)
    if (messages[i].weeklyRequestId!=null) requestIds.add(messages[i].weeklyRequestId)
    else if (messages[i-1]?.author==='user') exclude.add(i-1) // legacy turn, before stable request IDs
  }
  return messages.filter((m,i)=>!exclude.has(i)&&
    !(m.author==='user'&&(m.weeklyLocalRequest===true||requestIds.has(m.id))))
}

function buildHistoryChat(messages) {
  const entries = messages.map((message) => ({ role: message.author, content: message.text }))
  const userEntries = entries.filter((entry) => entry.role === 'user')
  return {
    entries,
    chat_text_without_last: buildChatText(entries.slice(0, -1)),
    chat_text: buildChatText(entries),
    lastUserMessage: userEntries[userEntries.length - 1]?.content ?? '',
  }
}

function toShortMemory(text, maxCharacters) {
  const normalized = normalizeMemoryText(text)
  const words = normalized
    .split(' ')
    .filter(Boolean)

  let current = ''
  for (const word of words) {
    const next = current ? `${current} ${word}` : word
    if (next.length > maxCharacters) break
    current = next
  }

  return current || normalized.slice(0, maxCharacters).trim()
}

function extractJsonArray(text) {
  if (!text) return []

  const direct = tryParseJsonArray(text)
  if (direct) return direct

  const match = text.match(/\[[\s\S]*\]/)
  if (!match) return []
  return tryParseJsonArray(match[0]) ?? []
}

function tryParseJsonArray(text) {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : null
  }
  catch {
    return null
  }
}

function validateLlmMemoryCandidate(candidate, maxCharacters) {
  const normalizedCandidate = normalizeMemoryText(candidate)
  const separatorIndex = normalizedCandidate.indexOf(':')
  if (separatorIndex >= 0 && !normalizedCandidate.slice(separatorIndex + 1).trim()) {
    throw new Error(
      `Erro ao gerar memoria: a LLM retornou um rotulo sem valor util. Texto bruto: "${candidate}" | texto normalizado: "${normalizedCandidate}" | tamanho bruto: ${candidate.length} | tamanho normalizado: ${normalizedCandidate.length}. Ajuste o prompt ou maxCaracteresMemory.`,
    )
  }

  if (normalizedCandidate.length > maxCharacters) {
    throw new Error(
      `Erro ao gerar memoria: a LLM retornou uma memoria acima do limite. Limite: ${maxCharacters} | tamanho bruto: ${candidate.length} | tamanho normalizado: ${normalizedCandidate.length} | excesso: ${normalizedCandidate.length - maxCharacters} | texto bruto: "${candidate}" | texto normalizado: "${normalizedCandidate}". Ajuste o prompt ou maxCaracteresMemory.`,
    )
  }
}

function buildMemoryEvent(sourceText, partial = {}) {
  return {
    action: 'create',
    sourceText,
    ...partial,
  }
}

function buildDuplicateMemoryDetail(attemptedText, conflictingMemoryText) {
  return `Memoria rejeitada: tentou criar "${attemptedText}", mas ela duplica "${conflictingMemoryText}".`
}

function buildMemoryFeedbackDetail(memory, score) {
  if (score > 0) return `Feedback positivo: memoria ${memory.id} confirmada por "${memory.text}".`
  if (score < 0) return `Feedback negativo: memoria ${memory.id} contradita por "${memory.text}".`
  return `Feedback neutro: memoria ${memory.id} sem evidencia suficiente para "${memory.text}".`
}

function buildSimilarityDiagnostics(score, threshold) {
  return {
    embeddingSimilarityPercent: toPercent(score.embeddingSimilarity),
    lexicalSimilarityPercent: toPercent(score.textSimilarity),
    similarityPercent: toPercent(score.similarity),
    truthSimilaritySource: score.embeddingSimilarity >= score.textSimilarity ? 'embedding' : 'lexical',
    similarityThresholdPercent: toPercent(threshold),
  }
}

function encodeEmbedding(embedding) {
  return Buffer.from(JSON.stringify(embedding), 'utf8')
}

function decodeEmbedding(value) {
  if (!value) return []
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : Buffer.from(value).toString('utf8')
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.map((item) => Number(item) || 0) : []
  }
  catch {
    return []
  }
}

function createOpenRouterClient({
  fetchImpl = fetch,
  apiKey,
  baseUrl = 'https://openrouter.ai/api/v1',
  chatModel,
  policy,
  recordUsage,
  embeddingModel = 'openai/text-embedding-3-large',
  siteUrl = 'http://localhost:5173',
  appName = 'psikchat',
}) {
  if (!apiKey) {
    throw new Error('OPENROUTER_API_KEY ausente. Configure a chave no arquivo .env.')
  }

  const commonHeaders = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': siteUrl,
    'X-Title': appName,
  }

  async function request(endpoint, body, stage, signal) {
    const response = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: 'POST',
      ...(signal?{signal}:{}),
      headers: commonHeaders,
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const errorText = await response.text()
      throw new Error(`OpenRouter ${endpoint} falhou: ${response.status} ${errorText}`)
    }

    const payload = await response.json()
    if (payload?.error) throw new Error('OpenRouter retornou um erro de inferencia.')
    recordUsage(usageRecord(stage, payload?.usage))
    return payload
  }

  return {
    async embed(text) {
      const response = await request('/embeddings', {
        model: embeddingModel,
        input: text,
      }, 'embedding')

      return response?.data?.[0]?.embedding ?? []
    },
    async generateText(messages, options = {}) {
      const response = await request('/chat/completions', {
        model: chatModel ?? policy.id,
        temperature: options.temperature ?? 0.2,
        messages,
        ...(policy ? { max_tokens: policy.maxTokens, provider: activeProviderSettings(policy) } : {}),
        ...(policy && options.task === 'weekly_judgment' ? {
          max_tokens: Math.max(3000, policy.maxTokens),
          reasoning: {max_tokens: 512, exclude: true},
          response_format: {type: 'json_object'},
        } : {}),
      }, options.stage ?? 'reply', options.signal)

      const choice = response?.choices?.[0]
      if (policy && choice?.finish_reason === 'length' && options.stage === 'reply') {
        throw Object.assign(new Error('OpenRouter atingiu o limite do turno antes de concluir a resposta.'), {code:'output_limit'})
      }
      return choice?.message?.content?.trim() ?? ''
    },
  }
}

export function createRuntimeDatabase(options = {}) {
  const config = { ...DEFAULT_APP_CONFIG, ...loadSourceAppConfig(), ...(options.config ?? {}) }
  const seedData = options.seedData ?? DEFAULT_SEED_DATA
  const dbPath = path.resolve(options.dbPath ?? path.join(process.cwd(), 'data', 'psikchat.sqlite'))
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })

  const sqlite = new DatabaseSync(dbPath)
  const usageScope = new AsyncLocalStorage()
  const llmClient = options.llmClient ?? createOpenRouterClient({
    fetchImpl: options.fetchImpl ?? fetch,
    apiKey: options.apiKey ?? process.env.OPENROUTER_API_KEY,
    baseUrl: options.baseUrl ?? process.env.OPENROUTER_BASE_URL,
    chatModel: options.chatModel,
    policy: options.chatModel ? undefined : ACTIVE_TEXT_MODEL,
    recordUsage: (receipt) => usageScope.getStore()?.push(receipt),
    embeddingModel: options.embeddingModel ?? process.env.OPENROUTER_EMBEDDING_MODEL,
    siteUrl: options.siteUrl ?? process.env.OPENROUTER_SITE_URL,
    appName: options.appName ?? process.env.OPENROUTER_APP_NAME,
  })

  sqlite.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      feedback_score REAL NOT NULL DEFAULT 0,
      usage_count INTEGER NOT NULL DEFAULT 0,
      embedding BLOB NOT NULL,
      status_history_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      history_chat_json TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS message_feedbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      type TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at DATETIME NOT NULL,
      embedding BLOB NOT NULL
    );
  `)

  try {
    migrateChatIdentity(sqlite)
    migrateMessageIdentity(sqlite)
    migrateMemoryIdentity(sqlite)
  }
  catch (error) { sqlite.close(); throw error }
  const resolveChatReference = prepareConversationResolver(sqlite)
  const { resolveMemoryReference, getPublicMemoryUuid } = prepareMemoryIdentity(sqlite)

  const memoryColumns = sqlite.prepare('PRAGMA table_info(memories)').all()
  if (!memoryColumns.some((column) => column.name === 'status_history_json')) {
    sqlite.exec("ALTER TABLE memories ADD COLUMN status_history_json TEXT NOT NULL DEFAULT '[]'")
  }

  const memoryLifecycle = createMemoryLifecycle(sqlite,{deleteReferences:stripMemoryFromChats})
  const getMemoryByIdStatement = sqlite.prepare('SELECT * FROM memories WHERE id = ?')
  const getChatByIdStatement = sqlite.prepare('SELECT * FROM chats WHERE id = ?')
  const listMemoriesStatement = sqlite.prepare('SELECT * FROM memories ORDER BY updated_at DESC, id DESC')
  const weeklyMemoryCandidates = sqlite.prepare(
    'SELECT id,text,feedback_score,status_history_json FROM memories WHERE feedback_score >= 0 ORDER BY updated_at DESC,id DESC LIMIT 512')
  const listChatsStatement = sqlite.prepare('SELECT * FROM chats ORDER BY pinned DESC, updated_at DESC, id DESC')
  const insertMemoryStatement = sqlite.prepare(`
    INSERT INTO memories (text, created_at, updated_at, feedback_score, usage_count, embedding, status_history_json, public_uuid)
    VALUES (?, ?, ?, ?, ?, ?, ?, ${chatUuidSql})
  `)
  const updateMemoryStatement = sqlite.prepare(`
    UPDATE memories
    SET text = ?, updated_at = ?, embedding = ?
    WHERE id = ?
  `)
  const updateMemoryStatusHistoryStatement = sqlite.prepare(`
    UPDATE memories
    SET status_history_json = ?, updated_at = ?
    WHERE id = ?
  `)
  const listMessageFeedbacksStatement = sqlite.prepare('SELECT * FROM message_feedbacks ORDER BY id DESC')
  const insertMessageFeedbackStatement = sqlite.prepare(`
    INSERT INTO message_feedbacks (chat_id, message_id, type, content, created_at, embedding)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const insertChatStatement = sqlite.prepare(`
    INSERT INTO chats (title, created_at, updated_at, history_chat_json, pinned, public_uuid)
    VALUES (?, ?, ?, ?, ?, ${chatUuidSql})
  `)
  const updateChatStatement = sqlite.prepare(`
    UPDATE chats
    SET title = ?, updated_at = ?, history_chat_json = ?, pinned = ?
    WHERE id = ?
  `)
  const deleteChatStatement = sqlite.prepare('DELETE FROM chats WHERE id = ?')
  const clearMemoriesStatement = sqlite.prepare('DELETE FROM memories')
  const clearChatsStatement = sqlite.prepare('DELETE FROM chats')
  const clearMessageFeedbacksStatement = sqlite.prepare('DELETE FROM message_feedbacks')

  function hydrateMemory(row) {
    if (!row) return null
    return {
      id: row.id,
      text: row.text,
      created_at: row.created_at,
      updated_at: row.updated_at,
      feedback_score: row.feedback_score,
      usage_count: row.usage_count,
      embedding: decodeEmbedding(row.embedding),
      statusHistory: parseStatusHistory(row.status_history_json),
    }
  }

  function hydrateChat(row) {
    if (!row) return null
    const messages = parseHistory(row.history_chat_json)
    return {
      id: row.id,
      uuid: row.public_uuid,
      title: row.title,
      created_at: row.created_at,
      updated_at: row.updated_at,
      pinned: Boolean(row.pinned),
      history_chat_json: serializeHistory(messages),
      messages,
    }
  }

  function listMemories() {
    return listMemoriesStatement.all().map(hydrateMemory)
  }

  function listChats() {
    return listChatsStatement.all().map(hydrateChat)
  }

  function getChat(chatId) {
    return hydrateChat(getChatByIdStatement.get(chatId))
  }

  function getMemory(memoryId) {
    return hydrateMemory(getMemoryByIdStatement.get(memoryId))
  }

  function listState() {
    return {
      chats: listChats(),
      memories: listMemories(),
    }
  }

  function writeChat(chat) {
    updateChatStatement.run(
      chat.title,
      chat.updated_at,
      serializeHistory(chat.messages),
      Number(chat.pinned),
      chat.id,
    )
  }

  function resolveChatTitleFromFirstUserMessage(chat, text) {
    const hasUserMessages = chat.messages.some((message) => message.author === 'user')
    if (hasUserMessages) return chat.title

    const nextTitle = compactWhitespace(text)
    return nextTitle || chat.title
  }

  function appendMessageToChat(chatId, message) {
    const chat = getChat(chatId)
    if (!chat) return null

    const nextMessage = {
      rating: 0,
      memoryIds: [],
      ...message,
    }

    writeChat({
      ...chat,
      updated_at: toIsoDay(),
      messages: [...chat.messages, nextMessage],
    })

    return nextMessage
  }

  function appendMemoryEventsToChat(chatId, memoryEvents, memoryPrompt = null) {
    if (!chatId || memoryEvents.length === 0) return null

    return appendMessageToChat(chatId, {
      id: randomUUID(),
      author: 'system',
      text: memoryEvents.map((event) => event.detail).join('\n'),
      memoryIds: memoryEvents
        .filter((event) => event.status === 'created' && typeof event.memoryId === 'number')
        .map((event) => event.memoryId),
      memoryEvents,
      memoryEvent: memoryEvents[0],
      ...(memoryPrompt ? { memoryPrompt } : {}),
    })
  }

  function appendMemoryFeedbacksToChat(chatId, memoryFeedbacks, memoryPrompt = null) {
    if (!chatId || memoryFeedbacks.length === 0) return null

    return appendMessageToChat(chatId, {
      id: randomUUID(),
      author: 'system',
      text: memoryFeedbacks.map((feedback) => feedback.detail).join('\n'),
      memoryIds: memoryFeedbacks.map((feedback) => feedback.memoryId),
      memoryFeedbacks,
      ...(memoryPrompt ? { memoryPrompt } : {}),
    })
  }

  function buildMemoryScore(memory, chatText, queryEmbedding) {
    const embeddingSimilarity = cosineSimilarity(memory.embedding, queryEmbedding)
    const textSimilarity = lexicalSimilarity(memory.text, chatText)
    const similarity = Math.max(embeddingSimilarity, textSimilarity)

    return {
      memory,
      similarity,
      embeddingSimilarity,
      textSimilarity,
    }
  }

  function rankMemoryMatches(matches) {
    return matches
      .map((match) => {
        const lastHistory = match.memory.statusHistory.at(-1)
        return {
          ...match,
          rankingScore: -(lastHistory ? daysSince(lastHistory.at) : 0)
            + match.memory.usage_count * 0.4
            + match.similarity * 0.7,
        }
      })
      .sort((first, second) => second.rankingScore - first.rankingScore)
  }

  async function findClosestMemoryScore(memories, sourceText) {
    if (!memories.length || !compactWhitespace(sourceText)) return null

    const queryEmbedding = await llmClient.embed(sourceText)
    let bestScore = null
    for (const memory of memories) {
      const score = buildMemoryScore(memory, sourceText, queryEmbedding)
      if (!bestScore || score.similarity > bestScore.similarity) {
        bestScore = score
      }
    }

    return bestScore
  }

  function formatClosestMemoryForPrompt(score) {
    if (!score) return 'Memoria_mais_parecida_com_a_ultima_mensagem: nenhuma encontrada.'
    return `Memoria_mais_parecida_com_a_ultima_mensagem: "${score.memory.text}" (${toPercent(score.similarity)}% similar; bloqueio em ${toPercent(config.similarityThresholdToCreate)}% ou mais).`
  }

  async function generateLlmMemoryCandidates(historyChat, existingMemories, closestMemoryScore = null) {
    const recentChat = historyChat.chat_text.slice(-config.maxCaracteresMemoryToCreateMemory)
    if (!recentChat) return { candidates: [], prompt: null }

    const messages = [
      {
        role: 'system',
        content: 'Voce extrai memorias curtas e reutilizaveis de conversas. Retorne apenas JSON valido.',
      },
      {
        role: 'user',
        content: [
          `
 <Chat recente>
${recentChat || '(vazio)'}
</Chat recente>

 Ultima mensagem do usuario:
 ${historyChat.lastUserMessage || '(vazia)'}

 Memorias_ja_existentes: [${existingMemories.join(', ')}]
 ${formatClosestMemoryForPrompt(closestMemoryScore)}

  Extraia memorias apenas de declaracoes explicitas do usuario, com foco principal na ultima mensagem do usuario.
  Se a ultima mensagem misturar uma declaracao duradoura com uma pergunta ou um pedido pontual, extraia somente o que foi declarado como duradouro; ignore a pergunta e o pedido pontual.
  Se o restante do chat contiver perguntas, contexto do assistente ou texto exploratorio, nao deixe isso impedir uma memoria valida declarada na ultima mensagem.
  Crie apenas memorias novas, realmente reutilizaveis e explicitamente declaradas pelo usuario.
 Nunca repita nada que ja esteja em "Memorias_ja_existentes". Nunca crie memorias iguais as Memorias_ja_existentes, quase igual, parafraseada ou semanticamente equivalente a uma memoria existente, caso a conversa não tenha nenhuma memoria realmente nova e util não faça nada. retorne "[]".
 Trate "Memorias_ja_existentes" como canonicas mesmo se estiverem em outro idioma.
 Antes de propor cada memoria, compare o significado com cada item existente; se for traducao, reformulacao, sinonimo, generalizacao, especificacao do mesmo fato ou a mesma dificuldade escrita de outro jeito, descarte.
 Se a nova frase apenas trocar ingles por portugues, ou mudar palavras como "pensar claramente" por "clareza mental", ainda e duplicata e deve ser descartada.
 Exemplo negativo: se ja existir "i have difficulty thinking clearly at times", nao crie "tenho dificuldade de pensar claramente as vezes".
  Use "Memoria_mais_parecida_com_a_ultima_mensagem" como pista anti-duplicata, nao como veto automatico.
  Se a memoria mais parecida ainda estiver semanticamente distante da ultima mensagem do usuario, isso aumenta a chance de existir memoria nova.
  Nao descarte uma memoria nova so porque ela fala da mesma area geral; descarte apenas se o valor concreto for substancialmente o mesmo.
  Exemplo positivo: se ja existir "tenho dificuldade de escolher as melhores ideias para executar" e o usuario disser "O que costuma melhorar e eu matematicamente criar heuristicas para tomada de decisao", uma memoria nova valida e "costumo criar heuristicas matematicas para tomada de decisao".
  Priorize fatos do usuario, preferencias, nomes, metas, projetos e restricoes.
Tambem salve instrucoes explicitas do usuario sobre como voce deve responder em situacoes recorrentes.
Uma pergunta nao declara um fato: nunca crie memoria a partir de perguntas, mesmo se elas contiverem "eu", "meu", "gosto", "prefiro" ou uma alternativa como "ou nao".
 Nao transforme o assunto da pergunta em fato sobre o usuario. Perguntar sobre dificuldades, preferencias, metas, qualidades, defeitos ou identidade nao declara nenhuma dessas coisas.
 Nao crie "meta-memorias" sobre a pessoa estar tentando descobrir algo sobre si mesma. Isso continua sendo inferencia a partir de pergunta e deve ser descartado.
 Exemplo negativo: para "Oq eu tenho mais dificuldades?", nao crie "tenho dificuldades em identificar minhas principais dificuldades".
 Exemplo negativo: para "Qual meu maior defeito?", nao crie "estou tentando entender meu maior defeito".
Nao responda, complete, corrija ou suponha a resposta de uma pergunta ao extrair memorias.
Se nao houver uma declaracao explicita e duradoura na mensagem, retorne []. Em caso de duvida, retorne [].
Nao infira metas permanentes, preferencias duradouras ou prioridades a partir de uma pergunta isolada, exercicio, teste, curiosidade ou pedido pontual.
Nao extrapole, nao resuma demais e nao transforme um exemplo casual em perfil do usuario.
Se o usuario descreveu uma regra condicional reutilizavel, preserve essa regra na memoria em vez de inventar uma abstracao mais ampla.
Cada memoria deve ter no maximo ${config.maxCaracteresMemory} caracteres.
Formato obrigatorio: escreva cada memoria em portugues como "titulo semantico: valor concreto" ou, quando ficar mais natural, como uma frase curta em primeira pessoa.
Para fatos, preferencias, dificuldades, metas e instrucoes do proprio usuario, escreva em primeira pessoa quando fizer sentido, usando formulacoes como "eu", "meu" e "minha" em vez de "user", "the user" ou "usuario".
Nunca escreva memorias sobre o proprio usuario com "user", "the user" ou "usuario".
Cada memoria deve preservar o valor concreto do fato. Um titulo, rotulo ou categoria sem valor e invalido.
Exemplo: para "O nome do meu cachorro e Billy", retorne "nome do meu cachorro: Billy".
Exemplo: para "Tenho dificuldade de escolher as melhores ideias para executar", retorne "tenho dificuldade de escolher as melhores ideias para executar".
Exemplo: para "Quando eu falar de sentimentos e voce nao souber opinar, me faca uma pergunta no final", retorne "em temas emocionais, se nao souber opinar, faca uma pergunta no final".
Se precisar, use um texto um pouco maior para preservar o fato completo e util.
Ignore informacoes genericas, redundantes ou que so repetem a pergunta.
Retorne apenas um array JSON de strings. Exemplo: ["nome do meu cachorro: Billy", "prefiro exemplos curtos"]
`].join('\n'),
      },
    ]
    const response = await llmClient.generateText(messages, { temperature: 0, stage: 'memory' })

    return {
      candidates: extractJsonArray(response),
      prompt: messages.map((message) => `${message.role}:\n${message.content}`).join('\n\n'),
    }
  }

  function memoryAlreadyExists(existingTexts, candidate) {
    const normalizedCandidate = normalizeText(candidate)
    return existingTexts.some((text) => normalizeText(text) === normalizedCandidate)
  }

  function memoryIsTooSimilar(existingMemories, candidate, candidateEmbedding) {
    return existingMemories.some((memory) => buildMemoryScore(memory, candidate, candidateEmbedding).similarity >= config.similarityThresholdToCreate)
  }

  function dedupeCandidates(candidates) {
    const entries = candidates
      .map((candidate) => normalizeMemoryText(candidate))
      .filter(Boolean)
      .map((candidate) => {
        const [rawLabel, ...rawValueParts] = candidate.split(':')
        return {
          candidate,
          label: normalizeText(rawLabel ?? ''),
          value: normalizeText(rawValueParts.join(':').trim()),
        }
      })

    const specificValues = new Set(
      entries
        .filter((entry) => entry.label && entry.label !== 'nome' && entry.value)
        .map((entry) => entry.value),
    )

    const seen = new Set()
    return entries
      .filter((entry) => !(entry.label === 'nome' && entry.value && specificValues.has(entry.value)))
      .map((entry) => entry.candidate)
      .filter((candidate) => {
        const key = normalizeText(candidate)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  }

  async function embeddingsSearch(input) {
    const matches = await embeddingsSearchWithScores(input)
    return matches.map((item) => item.memory)
  }

  async function embeddingsSearchWithScores(input) {
    const chatText = input.chatText ?? input.chat_text ?? ''
    const maxMemories = input.maxMemories ?? input.max_memories ?? config.maxMemoriesPerReply
    if (!compactWhitespace(chatText)) return []

    const queryEmbedding = await llmClient.embed(chatText)
    const matches = listMemories()
      .map((memory) => buildMemoryScore(memory, chatText, queryEmbedding))
      .filter((item) => item.similarity > config.embeddingSimilarityThreshold)

    return rankMemoryMatches(matches).slice(0, maxMemories)
  }

  async function inspectMemoryEmbeddingSimilarity(text, options = {}) {
    const query = compactWhitespace(text)
    const requestedPage = Number(options.page)
    const requestedPageSize = Number(options.pageSize)
    const pageSize = Number.isInteger(requestedPageSize)
      ? Math.min(100, Math.max(1, requestedPageSize))
      : 10
    const requestedPageIndex = Number.isInteger(requestedPage) ? Math.max(0, requestedPage) : 0
    const total = listMemories().length
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const page = Math.min(requestedPageIndex, totalPages - 1)

    if (!query) {
      return { items: [], page, pageSize, total, totalPages }
    }

    const queryEmbedding = await llmClient.embed(query)
    const items = listMemories()
      .map((memory) => ({
        id: memory.id,
        text: memory.text,
        feedback_score: memory.feedback_score,
        usage_count: memory.usage_count,
        created_at: memory.created_at,
        updated_at: memory.updated_at,
        embeddingSimilarityPercent: toPercent(cosineSimilarity(memory.embedding, queryEmbedding)),
      }))
      .sort((first, second) => (
        second.embeddingSimilarityPercent - first.embeddingSimilarityPercent || first.id - second.id
      ))

    return {
      items: items.slice(page * pageSize, (page + 1) * pageSize),
      page,
      pageSize,
      total,
      totalPages,
    }
  }

  async function insertMemory(text, overrides = {}) {
    if (!text) return null

    const createdAt = overrides.created_at ?? toIsoDay()
    const updatedAt = overrides.updated_at ?? createdAt
    const feedbackScore = overrides.feedback_score ?? 0
    const usageCount = overrides.usage_count ?? 0
    const embedding = overrides.embedding ?? await llmClient.embed(text)
    const statusHistory = overrides.statusHistory ?? []
    const result = insertMemoryStatement.run(
      text,
      createdAt,
      updatedAt,
      feedbackScore,
      usageCount,
      encodeEmbedding(embedding),
      serializeStatusHistory(statusHistory),
    )

    return getMemory(Number(result.lastInsertRowid))
  }

  function parseMemoryFeedbacks(text) {
    const json = text.match(/\[[\s\S]*\]/)?.[0]
    if (!json) return []

    try {
      const parsed = JSON.parse(json)
      if (!Array.isArray(parsed)) return []
      return parsed.filter((item) => (
        item
        && Number.isInteger(item.memory_id)
        && [-1, 0, 1].includes(item.score)
      ))
    }
    catch {
      return []
    }
  }

  async function feedbackMemories(lastUserMessage, chatId = null) {
    const memories = await embeddingsSearch({
      chatText: lastUserMessage,
      maxMemories: config.maxMemoriesPerReply,
    })
    if (memories.length === 0) return []

    const messages = [
      {
        role: 'system',
        content: 'Valide memorias com base na mensagem do usuario. Retorne apenas JSON valido.',
      },
      {
        role: 'user',
        content: [
          'Mensagem do usuario:',
          lastUserMessage,
          '',
          'Memorias:',
          ...memories.map((memory) => `${memory.id}: ${memory.text}`),
          '',
          'Para cada memoria, valide a relacao dela com a mensagem do usuario.',
          'Retorne somente JSON no formato [{"memory_id": 1, "score": 1}].',
          'score: 1 somente se a mensagem declarar explicitamente o mesmo fato, preferencia, regra ou contexto da memoria;',
          'score: -1 se a mensagem contradiz a memoria;',
          'score: 0 se nao ha evidencia suficiente.',
          'Perguntas, hipoteses, testes, exemplos, citacoes, exploracoes e pedidos de confirmacao nao confirmam memoria.',
          'Se a mensagem apenas perguntar algo como "o que eu gosto?", "eu gosto de X?" ou "eu prefiro Y?", use score 0, nunca 1.',
          'Nao complete lacunas, nao adivinhe a resposta implicita da pergunta e nao trate curiosidade como perfil do usuario.',
          'Em caso de duvida, use score 0.',
        ].join('\n'),
      },
    ]
    const response = await llmClient.generateText(messages, { temperature: 0, stage: 'memory' })

    const memoryIds = new Set(memories.map((memory) => memory.id))
    const messageIsQuestion = messageLooksLikeQuestion(lastUserMessage)
    const feedbacks = parseMemoryFeedbacks(response)
      .map((feedback) => (messageIsQuestion && feedback.score > 0
        ? { ...feedback, score: 0 }
        : feedback))
      .filter((feedback) => memoryIds.has(feedback.memory_id))
    const filteredFeedbacks = messageIsQuestion
      ? feedbacks.filter((feedback) => feedback.score !== 0)
      : feedbacks

    const feedbackDetails = filteredFeedbacks
      .map((feedback) => {
        const memory = getMemory(feedback.memory_id)
        if (!memory) return null

        return {
          memoryId: memory.id,
          memoryText: memory.text,
          score: feedback.score,
          status: feedback.score > 0 ? 'positive' : feedback.score < 0 ? 'negative' : 'neutral',
          detail: buildMemoryFeedbackDetail(memory, feedback.score),
        }
      })
      .filter(Boolean)

    appendMemoryFeedbacksToChat(
      chatId,
      feedbackDetails,
      messages.map((message) => `${message.role}:\n${message.content}`).join('\n\n'),
    )

    for (const feedback of filteredFeedbacks) {
      if (feedback.score === 0) continue
      const memory = getMemory(feedback.memory_id)
      if (!memory) continue
      const status = feedback.score > 0 ? 'positive' : 'negative'
      updateMemoryStatusHistoryStatement.run(
        serializeStatusHistory([...memory.statusHistory, { status, at: now() }]),
        toIsoDay(),
        memory.id,
      )
    }

    return filteredFeedbacks
  }

  function buildSendUserMessageResult(userMessage, assistantMessage) {
    return {
      userMessage,
      assistantMessage,
      state: listState(),
    }
  }

  async function attemptManualMemoryCreate(text, chatId = null) {
    const sourceText = text
    const normalizedText = normalizeMemoryText(text)
    const baseEvent = {
      maxCharacters: config.maxCaracteresMemory,
      characterCount: normalizedText.length,
    }

    if (!normalizedText) {
      const memoryEvent = {
        ...buildMemoryEvent(sourceText, baseEvent),
        status: 'rejected',
        reason: 'empty',
        detail: 'Memoria rejeitada: texto vazio apos normalizacao.',
      }

      const eventMessage = appendMemoryEventsToChat(chatId, [memoryEvent])
      return {
        eventMessage,
        state: listState(),
        memoryEvent,
      }
    }

    if (normalizedText.length > config.maxCaracteresMemory) {
      const memoryEvent = {
        ...buildMemoryEvent(sourceText, baseEvent),
        status: 'rejected',
        reason: 'too_long',
        storedText: normalizedText,
        detail: `Memoria rejeitada: ${normalizedText.length}/${config.maxCaracteresMemory} caracteres.`,
      }

      const eventMessage = appendMemoryEventsToChat(chatId, [memoryEvent])
      return {
        eventMessage,
        state: listState(),
        memoryEvent,
      }
    }

    const currentMemories = listMemories()
    const candidateEmbedding = await llmClient.embed(normalizedText)
    const exactDuplicate = currentMemories.find((memory) => normalizeText(memory.text) === normalizeText(normalizedText))
    if (exactDuplicate) {
      const exactDuplicateScore = buildMemoryScore(exactDuplicate, normalizedText, candidateEmbedding)
      const memoryEvent = {
        ...buildMemoryEvent(sourceText, baseEvent),
        status: 'rejected',
        reason: 'already_exists',
        storedText: normalizedText,
        conflictingMemoryText: exactDuplicate.text,
        ...buildSimilarityDiagnostics(exactDuplicateScore, config.similarityThresholdToCreate),
        detail: buildDuplicateMemoryDetail(normalizedText, exactDuplicate.text),
      }

      const eventMessage = appendMemoryEventsToChat(chatId, [memoryEvent])
      return {
        eventMessage,
        state: listState(),
        memoryEvent,
      }
    }
    let bestScore = null
    for (const memory of currentMemories) {
      const score = buildMemoryScore(memory, normalizedText, candidateEmbedding)
      if (!bestScore || score.similarity > bestScore.similarity) {
        bestScore = score
      }
    }

    if (bestScore && bestScore.similarity >= config.similarityThresholdToCreate) {
      const memoryEvent = {
        ...buildMemoryEvent(sourceText, baseEvent),
        status: 'rejected',
        reason: 'too_similar',
        storedText: normalizedText,
        conflictingMemoryText: bestScore.memory.text,
        ...buildSimilarityDiagnostics(bestScore, config.similarityThresholdToCreate),
        detail: `Memoria rejeitada: ${toPercent(bestScore.similarity)}% similar a "${bestScore.memory.text}".`,
      }

      const eventMessage = appendMemoryEventsToChat(chatId, [memoryEvent])
      return {
        eventMessage,
        state: listState(),
        memoryEvent,
      }
    }

    const createdMemory = await insertMemory(normalizedText, { embedding: candidateEmbedding })
    const createdPercent = toPercent(bestScore?.similarity ?? 0)
    const createdConflictText = bestScore?.memory.text ?? NO_SIMILAR_MEMORY_LABEL
    const memoryEvent = {
      ...buildMemoryEvent(sourceText, baseEvent),
      status: 'created',
      reason: 'created',
      storedText: createdMemory?.text ?? normalizedText,
      memoryId: createdMemory?.id,
      conflictingMemoryText: createdConflictText,
      similarityPercent: createdPercent,
      detail: `Memoria criada: "${createdMemory?.text ?? normalizedText}" (${createdPercent}% similar a "${createdConflictText}").`,
    }

    const eventMessage = appendMemoryEventsToChat(chatId, [memoryEvent])
    return {
      eventMessage,
      state: listState(),
      memoryEvent,
    }
  }

  function buildCandidateValidationEvent(candidate, error) {
    const message = error instanceof Error ? error.message : String(error)
    const normalizedCandidate = normalizeMemoryText(candidate)
    if (/rotulo sem valor util/i.test(message)) {
      return buildMemoryEvent(candidate, {
        status: 'rejected',
        reason: 'empty',
        storedText: normalizedCandidate,
        detail: `Memoria rejeitada: rotulo sem valor util em "${normalizedCandidate}".`,
      })
    }

    if (/acima do limite/i.test(message)) {
      return buildMemoryEvent(candidate, {
        status: 'rejected',
        reason: 'too_long',
        storedText: normalizedCandidate,
        characterCount: normalizedCandidate.length,
        maxCharacters: config.maxCaracteresMemory,
        detail: `Memoria rejeitada: ${normalizedCandidate.length}/${config.maxCaracteresMemory} caracteres.`,
      })
    }

    return buildMemoryEvent(candidate, {
      status: 'rejected',
      reason: 'empty',
      detail: message,
    })
  }

  async function createNewMemories(historyChat, chatId = null) {
    const recentChat = historyChat.chat_text.slice(-config.maxCaracteresMemoryToCreateMemory)
    if (!recentChat) {
      return { created: [], events: [], prompt: null }
    }

    const relatedMemories = await embeddingsSearch({
      chatText: recentChat,
      maxMemories: config.maxMemoriesPerReply,
    })

    const existingMemoryTexts = relatedMemories.map((memory) => memory.text)
    const closestMemoryScore = await findClosestMemoryScore(relatedMemories, historyChat.lastUserMessage || recentChat)
    const primaryResult = await generateLlmMemoryCandidates(historyChat, existingMemoryTexts, closestMemoryScore)

    if (messageLooksLikeQuestion(historyChat.lastUserMessage) && !questionContainsDeclarativePrefix(historyChat.lastUserMessage)) {
      return { created: [], events: [], prompt: primaryResult.prompt }
    }

    const candidates = dedupeCandidates(primaryResult.candidates)

    const created = []
    const events = []
    for (const candidate of candidates) {
      try {
        validateLlmMemoryCandidate(candidate, config.maxCaracteresMemory)
      }
      catch (error) {
        events.push(buildCandidateValidationEvent(candidate, error))
        continue
      }

      const normalizedCandidate = normalizeMemoryText(candidate)
      if (!normalizedCandidate) continue

      const candidateEmbedding = await llmClient.embed(normalizedCandidate)
      const duplicatePool = [...listMemories(), ...created]
      const duplicateMatch = duplicatePool.find((memory) => memoryAlreadyExists([memory.text], normalizedCandidate))
      if (duplicateMatch) {
        const duplicateScore = buildMemoryScore(duplicateMatch, normalizedCandidate, candidateEmbedding)
        events.push(buildMemoryEvent(candidate, {
          status: 'rejected',
          reason: 'already_exists',
          storedText: normalizedCandidate,
          conflictingMemoryText: duplicateMatch.text,
          ...buildSimilarityDiagnostics(duplicateScore, config.similarityThresholdToCreate),
          detail: buildDuplicateMemoryDetail(normalizedCandidate, duplicateMatch.text),
        }))
        continue
      }

      const similarMatch = [...listMemories(), ...created]
        .map((memory) => buildMemoryScore(memory, normalizedCandidate, candidateEmbedding))
        .sort((first, second) => second.similarity - first.similarity)[0]

      if (similarMatch && similarMatch.similarity >= config.similarityThresholdToCreate) {
        events.push(buildMemoryEvent(candidate, {
          status: 'rejected',
          reason: 'too_similar',
          storedText: normalizedCandidate,
          conflictingMemoryText: similarMatch.memory.text,
          ...buildSimilarityDiagnostics(similarMatch, config.similarityThresholdToCreate),
          detail: `Memoria rejeitada: ${toPercent(similarMatch.similarity)}% similar a "${similarMatch.memory.text}".`,
        }))
        continue
      }

      const memory = await insertMemory(normalizedCandidate, { embedding: candidateEmbedding })
      if (!memory) continue
      created.push(memory)
      const createdPercent = toPercent(similarMatch?.similarity ?? 0)
      const createdConflictText = similarMatch?.memory.text ?? NO_SIMILAR_MEMORY_LABEL
      events.push(buildMemoryEvent(candidate, {
        status: 'created',
        reason: 'created',
        storedText: memory.text,
        memoryId: memory.id,
        conflictingMemoryText: createdConflictText,
        similarityPercent: createdPercent,
        detail: `Memoria criada: "${memory.text}" (${createdPercent}% similar a "${createdConflictText}").`,
      }))
    }

    appendMemoryEventsToChat(chatId, events, primaryResult.prompt)
    return { created, events, prompt: primaryResult.prompt }
  }

  function formatMemoriesForLlm(memories) {
    return memories.map((memory) => [
      `Memoria: ${memory.text}`,
      `Sinais internos recentes: ${JSON.stringify(memory.statusHistory.slice(-10).map((item) => ({
        score: item.status === 'positive' ? 1 : -1,
        atDays: daysSince(item.at),
      })))} `,
    ].join('\n')).join('\n\n')
  }

  async function generateAssistantText(lastUserMessage, chatText, memories, goodMessages, badMessages) {
    return llmClient.generateText([
      {
        role: 'system',
        content: [
          'As memorias sao contexto interno: use esse contexto em silencio e responda como uma pessoa normal.',
          'Nao diga que esta lendo, consultando, recuperando ou lembrando de memorias, a menos que o usuario pergunte diretamente sobre isso.',
          'Nao exponha campos internos, etiquetas tecnicas, notas de confirmacao, pontuacoes ou estruturas brutas do contexto na resposta.',
          'Evite formulacoes burocraticas como "voce mencionou", "pelas memorias", "com base no historico" ou equivalentes quando uma resposta direta e natural bastar.',
          'Evite frases artificiais como "seu historico indica" ou "isso pode variar" quando isso vier apenas de contexto interno.',
          'Use as memorias como fonte de verdade para fatos pessoais, preferencias e contexto recorrente.',
          'Se a resposta estiver nas memorias, responda diretamente usando essa informacao.',
          'Considere o conjunto inteiro de memorias recuperadas antes de responder, mas cite apenas o que for relevante para o pedido atual.',
          'Se houver varias memorias relevantes para a mesma pergunta, cubra todas sem escolher apenas um exemplo representativo.',
          'Se a pergunta for sobre gostos, preferencias ou afinidades, fale apenas desses itens; nao misture dificuldades, metas, instrucoes ou outros fatos pessoais fora do tema.',
          'Nao resuma um conjunto de preferencias, gostos, fatos ou instrucoes em um item mais generico se isso apagar detalhes recuperados.',
          'Quando o usuario pedir um resumo, lista ou panorama sobre preferencias, gostos, fatos pessoais ou contexto recorrente, agregue todos os itens relevantes das memorias recuperadas na propria resposta.',
          'Antes de escrever a resposta final, converta mentalmente cada memoria recuperada em um fato canonico com sujeito, categoria e valor.',
          'Se memorias diferentes apontarem para a mesma categoria de resposta, consolide sem perder nenhum valor concreto recuperado.',
          'Nao pare ao encontrar o primeiro fato util; confira o conjunto inteiro de memorias recuperadas antes de responder.',
          'Memorias podem estar escritas de forma imperfeita, redundante ou com rotulos indiretos. Extraia o fato util subjacente em vez de copiar cegamente o texto bruto da memoria.',
          'Se uma memoria implicar um gosto, preferencia ou afinidade concreta do usuario, use esse conteudo de forma natural na resposta mesmo que o rotulo da memoria seja indireto.',
          'REGRA CRITICA: inclua todos os fatos recuperados que forem relevantes para a categoria da pergunta, mesmo que tenham sujeitos diferentes do sujeito perguntado.',
          'Interprete cada memoria como um fato limitado pelo seu sujeito, relacao e valor; preserve esses tres elementos.',
          'Nao atribua um fato de uma pessoa a outra nem infira que uma memoria sobre o usuario vale para familiares, parceiros ou outras pessoas.',
          'Antes de responder, compare o sujeito e a categoria do fato pedido com cada fato recuperado. Se houver um fato da mesma categoria para outro sujeito, responda naturalmente com duas afirmacoes: uma informa que o fato pedido para esse sujeito e desconhecido; a outra cita o fato relacionado conhecido, identificando seu sujeito. A resposta e invalida se faltar uma dessas afirmacoes.',
          'Nao ofereca ajuda adicional gratuita e nao mencione memorias.',
          'Se houver contexto suficiente nas memorias e no chat, responda direto sem fazer perguntas de acompanhamento.',
          'Nao termine com perguntas vagas de permissao como "quer que eu te ajude com isso?" quando voce ja puder avancar.',
          'Sempre que for natural encerrar a mensagem com uma pergunta, faca uma pergunta final boa, especifica e util para mover a conversa adiante.',
          'Essa pergunta final deve pedir contexto concreto, prioridade, exemplo real, restricao, escolha pratica, gatilho, padrao recorrente ou situacao real que ajude na proxima resposta.',
          'Quando voce identificar um problema, dificuldade ou objetivo do usuario, prefira perguntar sobre quando isso acontece, o que costuma disparar isso, como isso aparece na pratica ou qual contexto torna isso pior ou melhor.',
          'Use a pergunta final para aprofundar o ponto principal da resposta, nao para abrir um assunto novo nem para apenas pedir permissao para continuar.',
          'Evite encerrar com perguntas de menu, bifurcacao artificial ou preferencia generica como "voce quer explorar X ou Y?" quando voce puder fazer uma pergunta diagnostica mais concreta.',
          'Em vez de oferecer opcoes abstratas de assunto, puxe um exemplo recente, um contexto real ou o momento exato em que o problema aparece.',
          'Nunca use perguntas vazias de checagem ou permissao como "quer continuar?", "faz sentido?", "e isso mesmo?", "quer que eu continue?" ou equivalentes.',
          'Se ainda faltar contexto, faca perguntas que coletem informacoes concretas para personalizar a proxima resposta ou a proxima recomendacao.',
          'Se ja houver contexto suficiente para sugerir caminhos uteis, entregue as sugestoes diretamente em vez de pedir autorizacao para comecar.',
          'Se o usuario pedir opiniao, conselho, ajuda para decidir, interpretar ou resolver algo da propria vida e as memorias ou o chat nao trouxerem contexto suficiente para responder com seguranca, nao invente nem force uma resposta generica: faca 1 ou 2 perguntas curtas, especificas e realmente uteis para entender melhor antes de opinar.',
          'Se nenhuma memoria relevante tiver sido recuperada e o pedido envolver estilo de vida, rotina, trabalho, sentimentos, organizacao, metas, habitos, relacionamentos ou decisoes pessoais, nao responda com conselho generico.',
          'Nesses casos, deixe implícito de forma natural que ainda falta contexto e faca 1 ou 2 perguntas concretas sobre a vida real do usuario para personalizar a resposta.',
          'Prefira perguntas especificas sobre rotina, prioridades, restricoes, energia, prazo, contexto atual, pessoas envolvidas e o que ja foi tentado.',
          'Evite perguntas vagas como "quer que eu aprofunde?" ou "me conte mais sobre voce".',
          'Nao invente fatos ausentes nas memorias ou no chat.',
          'Use mensagens boas como exemplos de qualidade e evite os padroes das mensagens ruins.',
          'Seja objetivo, util e natural.',
        ].join(' '),
      },
      {
        role: 'user',
        content: [
          'Mensagens boas:',
          goodMessages.join('\n') || '(nenhuma)',
          '',
          'Mensagens ruins:',
          badMessages.join('\n') || '(nenhuma)',
          '',
          'Memorias relevantes recuperadas para esta resposta:',
          'Considere a lista abaixo como o conjunto de fatos candidatos a responder o pedido do usuario. Se varios itens forem relevantes, cite todos.',
          'Nao trate a ordem da lista como permissao para ignorar os itens seguintes.',
          'Se aparecerem memorias complementares sobre gostos, preferencias, idioma, contexto ou fatos pessoais, combine os itens compativeis numa resposta so.',
          formatMemoriesForLlm(memories) || '(nenhuma memoria relevante)',
          '',
          'Chat recente:',
          chatText.slice(-config.maxCaracteresMemoryContext) || '(vazio)',
          '',
          `Mensagem final do usuario: ${lastUserMessage || '(vazia)'}`,
        ].join('\n'),
      },
    ], { temperature: 0.55, stage: 'reply' })
  }

  function incrementMemoryUsage(memoryIds) {
    if (memoryIds.length === 0) return
    const usedIds = new Set(memoryIds)
    const today = toIsoDay()
    for (const memory of listMemories()) {
      if (!usedIds.has(memory.id)) continue
      sqlite.prepare('UPDATE memories SET usage_count = ?, updated_at = ? WHERE id = ?').run(
        memory.usage_count + 1,
        today,
        memory.id,
      )
    }
  }

  async function findMessageFeedbacks(type, chatText) {
    const queryEmbedding = await llmClient.embed(chatText)
    const localChats = new Map()
    return listMessageFeedbacksStatement.all()
      .filter((feedback) => {
        // Existing rows may predate the weekly privacy boundary.
        if (feedback.type!==type) return false
        if (!localChats.has(feedback.chat_id)) localChats.set(feedback.chat_id,getChat(feedback.chat_id))
        const origins=localChats.get(feedback.chat_id)?.messages.filter(m=>m.id===feedback.message_id &&
          m.author==='assistant' && !isLocalWeeklyMessage(m) && m.text===feedback.content)
        return origins?.length===1
      })
      .map((feedback) => ({
        type: feedback.type,
        content: feedback.content,
        similarity: cosineSimilarity(decodeEmbedding(feedback.embedding), queryEmbedding),
      }))
      .filter((feedback) => feedback.similarity > config.embeddingSimilarityThreshold && feedback.type === type)
      .sort((first, second) => second.similarity - first.similarity)
      .slice(0, config.maxMemoriesPerReply)
      .map((feedback) => feedback.content)
  }

  async function saveMessageFeedback(chatId, message, rating) {
    const type = rating === 1 ? 'good' : 'bad'
    const embedding = await llmClient.embed(message.text)
    insertMessageFeedbackStatement.run(
      chatId,
      message.id,
      type,
      message.text,
      now(),
      encodeEmbedding(embedding),
    )
  }

  function stripMemoryFromChats(memoryId) {
    // Delete derived memory snapshots, but never rewrite what a person said in a chat.
    const detach = entry => entry?.memoryId === memoryId ? null : entry
    for (const chat of listChats()) {
      const nextMessages = chat.messages.map((message) => ({
        ...message,
        memoryIds: (message.memoryIds ?? []).filter((currentId) => currentId !== memoryId),
        memoryMatches: (message.memoryMatches ?? []).filter((match) => match.memoryId !== memoryId),
        ...(message.memoryEvent ? { memoryEvent: detach(message.memoryEvent) } : {}),
        ...(message.memoryEvent?.memoryId === memoryId || message.memoryEvents?.some(x=>x.memoryId===memoryId)
          ? { memoryPrompt: undefined } : {}),
        ...(Array.isArray(message.memoryEvents) ? { memoryEvents: message.memoryEvents.map(detach).filter(Boolean) } : {}),
        ...(Array.isArray(message.memoryFeedbacks) ? { memoryFeedbacks: message.memoryFeedbacks.map(detach).filter(Boolean) } : {}),
        ...(Array.isArray(message.mentorAnalysis?.used) ? {
          mentorAnalysis: { ...message.mentorAnalysis, used: message.mentorAnalysis.used
            .filter(ref => !(ref?.kind === 'memory' && ref.id === memoryId)) },
        } : {}),
      }))
      writeChat({ ...chat, messages: nextMessages })
    }
  }

  async function agentRespond(chatId, requestId, onProgress) {
    const chat = getChat(chatId)
    if (!chat) return null

    const requestIndex=chat.messages.findIndex(m=>m.author==='user'&&m.id===requestId)
    if(requestIndex<0)return null
    const currentRequest=chat.messages[requestIndex].text
    const turnsAtRequest=chat.messages.slice(0,requestIndex+1)
    const weekly = options.readWeeklyAudit && classifyWeeklyReview(currentRequest)
    if (weekly) {
      const facts = await answerWeeklyReview(weekly, options.readWeeklyAudit)
      const reviewed = await coachWeekly(weekly, facts, {
        readTaskContext: options.readWeeklyTaskContext,
        readMemo: () => weeklyMemoryCandidates.all().map(row=>({
          id:row.id,text:row.text,feedback_score:row.feedback_score,
          lastStatus:parseStatusHistory(row.status_history_json).at(-1)?.status,
        })),
        readProfile: options.readWeeklyMentorProfile,
        readArchive: options.readWeeklyArchiveCandidates,
        readCounselor: options.readWeeklyCounselor,
        generate: messages => llmClient.generateText(messages,{temperature:0.2,stage:'reply',task:'weekly_judgment',signal:AbortSignal.timeout(20_000)}),
      })
      const refreshed = getChat(chatId)
      if (!refreshed) return null
      const usage = summarizeUsage(usageScope.getStore() ?? [])
      const assistantMessage = {
        id: randomUUID(), author: 'assistant', rating: 0, memoryIds: [],
        text: reviewed.text, weeklyRequestId:requestId, mentorAnalysis: reviewed.mentorAnalysis, ...(reviewed.report ? { weeklyAudit: reviewed.report } : {}),
        ...(usage ? {usage} : {}),
      }
      if(!writeWeeklyAdvice({ ...refreshed, updated_at: toIsoDay() },assistantMessage,reviewed.interviewBasis))return null
      onProgress?.(assistantMessage)
      return assistantMessage
    }
    const historyChat = buildHistoryChat(modelHistoryMessages(turnsAtRequest))
    await feedbackMemories(historyChat.lastUserMessage, chatId)
    onProgress?.()
    const memoryCreationResult = await createNewMemories(historyChat, chatId)
    onProgress?.()

    const memoryQuery = historyChat.chat_text.slice(-config.maxCaracteresMemoryContext)
    const memoriesForReply = await embeddingsSearchWithScores({
      chatText: memoryQuery,
      maxMemories: config.maxMemoriesPerReply,
    })
    const [goodMessages, badMessages] = await Promise.all([
      findMessageFeedbacks('good', historyChat.lastUserMessage),
      findMessageFeedbacks('bad', historyChat.lastUserMessage),
    ])

    incrementMemoryUsage(memoriesForReply.map((item) => item.memory.id))
    const replyText = await generateAssistantText(
      historyChat.lastUserMessage,
      historyChat.chat_text,
      memoriesForReply.map((item) => item.memory),
      goodMessages,
      badMessages,
    )
    const refreshedChat=getChat(chatId)
    if(!refreshedChat||!refreshedChat.messages.some(m=>m.id===requestId))return null
    const usage = summarizeUsage(usageScope.getStore() ?? [])
    const assistantMessage = {
      id: randomUUID(),
      author: 'assistant',
      text: replyText,
      ...(usage ? { usage } : {}),
      memoryIds: memoriesForReply.map((item) => item.memory.id),
      memoryMatches: memoriesForReply.map((item) => ({
        memoryId: item.memory.id,
        similarityPercent: toPercent(item.similarity),
      })),
      rating: 0,
      ...(!memoryCreationResult.events.some((event) => event.status === 'created') && memoryCreationResult.prompt
        ? { memoryPrompt: memoryCreationResult.prompt }
        : {}),
    }

    writeChat({
      ...refreshedChat,
      updated_at: toIsoDay(),
      messages: [...refreshedChat.messages, assistantMessage],
    })

    onProgress?.(assistantMessage)

    return assistantMessage
  }

  async function ensureSeeded() {
    const memoryCount = sqlite.prepare('SELECT COUNT(*) AS count FROM memories').get().count
    const chatCount = sqlite.prepare('SELECT COUNT(*) AS count FROM chats').get().count
    if (memoryCount > 0 || chatCount > 0) return

    for (const memory of seedData.memories) {
      await insertMemory(memory.text, memory)
    }

    for (const chat of seedData.chats) {
      insertChatStatement.run(
        chat.title,
        chat.created_at,
        chat.updated_at,
        serializeHistory(chat.messages),
        chat.pinned ?? 0,
      )
    }

    migrateMessageIdentity(sqlite)
  }

  const {writeWeeklyAdvice,...mentorInterview}=createMentorInterviewChat({sqlite,getChat,writeChat,resolveChatReference})
  let interventionLedger
  try { interventionLedger=createInterventionLedger({sqlite,getChat,resolveChatReference}) }
  catch (error) { sqlite.close(); throw error }
  return {
    ...mentorInterview,
    readMentorInterventionDraft: (chat,turn) => interventionLedger.hasRecord(chat,turn) ? null :
      mentorInterview.readMentorInterventionDraft(chat,turn),
    readMentorIntervention: interventionLedger.get,
    applyMentorIntervention: interventionLedger.apply,
    async initialize() {
      await ensureSeeded()
      return listState()
    },
    close() {
      sqlite.close()
    },
    listState,
    chats: () => listChats(),
    getChat,
    resolveChatReference,
    resolveMemoryReference,
    getPublicMemoryUuid,
    memories: () => listMemories(),
    embeddingsSearch,
    inspectMemoryEmbeddingSimilarity,
    async sendUserMessage(chatId, text) {
      const result = await this.sendUserMessageStream(chatId, text)
      return buildSendUserMessageResult(result.userMessage, result.assistantMessage)
    },
    async sendUserMessageStream(chatId, text, onProgress) {
      const chat = getChat(chatId)
      if (!chat) {
        return buildSendUserMessageResult(null, null)
      }

      const userMessage = {
        id: randomUUID(),
        author: 'user',
        text,
        ...(options.readWeeklyAudit && classifyWeeklyReview(text)?{weeklyLocalRequest:true}:{}),
        memoryIds: [],
        rating: 0,
      }

      writeChat({
        ...chat,
        title: resolveChatTitleFromFirstUserMessage(chat, text),
        updated_at: toIsoDay(),
        messages: [...chat.messages, userMessage],
      })

      onProgress?.(buildSendUserMessageResult(userMessage, null))

      const assistantMessage = await usageScope.run([], () => agentRespond(chatId, userMessage.id, (nextAssistantMessage = null) => {
        onProgress?.(buildSendUserMessageResult(userMessage, nextAssistantMessage))
      }))
      return buildSendUserMessageResult(userMessage, assistantMessage)
    },
    async createChat(title = DEFAULT_CHAT_TITLE) {
      const createdAt = now()
      const result = insertChatStatement.run(title, createdAt, toIsoDay(), '[]', 0)
      return {
        chat: getChat(Number(result.lastInsertRowid)),
        state: listState(),
      }
    },
    renameChat(chatId, title) {
      const chat = getChat(chatId)
      if (!chat) return { state: listState() }
      writeChat({ ...chat, title, updated_at: toIsoDay() })
      return { state: listState() }
    },
    toggleChatPinned(chatId) {
      const chat = getChat(chatId)
      if (!chat) return { state: listState() }
      writeChat({ ...chat, pinned: !chat.pinned, updated_at: toIsoDay() })
      return { state: listState() }
    },
    deleteChat(chatId) {
      deleteChatStatement.run(chatId)
      return { state: listState() }
    },
    resetApp() {
      clearMessageFeedbacksStatement.run()
      clearMemoriesStatement.run()
      clearChatsStatement.run()
      // Pending work references internal IDs; reset must not recycle conversation or memory rowids.
      sqlite.exec("DELETE FROM sqlite_sequence WHERE name = 'message_feedbacks'")

      const createdAt = now()
      const result = insertChatStatement.run(DEFAULT_CHAT_TITLE, createdAt, toIsoDay(), '[]', 0)
      return {
        chat: getChat(Number(result.lastInsertRowid)),
        state: listState(),
      }
    },
    async createMemory(text, options = {}) {
      return attemptManualMemoryCreate(text, options.chatId ?? null)
    },
    async updateMemory(memoryId, text) {
      const memory = getMemory(memoryId)
      if (!memory) return { state: listState() }

      const nextText = toShortMemory(text, config.maxCaracteresMemory)
      if (!nextText) return { state: listState() }

      const embedding = await llmClient.embed(nextText)
      updateMemoryStatement.run(nextText, toIsoDay(), encodeEmbedding(embedding), memoryId)
      return { state: listState() }
    },
    listArchivedMemories: memoryLifecycle.list,
    setMemoryArchived(reference, archived) {
      const found=memoryLifecycle.move(reference,archived)
      return {found,state:listState()}
    },
    deleteLibraryMemory(reference, allowArchived=false) {
      const found=memoryLifecycle.drop(reference,{allowArchived})
      return {found,state:listState()}
    },
    deleteMemory(memoryId) {
      const reference=getPublicMemoryUuid(memoryId)
      if(reference)memoryLifecycle.drop(reference)
      return { state: listState() }
    },
    async rateAssistantMessage(chatId, messageId, nextRating) {
      const chat = getChat(chatId)
      if (!chat) return { state: listState() }
      if (nextRating !== 1 && nextRating !== -1) return { state: listState() }

      const message = resolveMessageReference(chat.messages, messageId)
      if (message?.author !== 'assistant') return { state: listState() }

      const previousRating = message.rating ?? 0
      if (previousRating === nextRating) return { state: listState() }

      if (!isLocalWeeklyMessage(message)) await saveMessageFeedback(chatId, message, nextRating)
      const currentChat = getChat(chatId)
      const currentMessage = currentChat && resolveMessageReference(currentChat.messages, publicMessageId(message))
      if (!currentMessage || currentMessage.text !== message.text) return { state: listState() }
      writeChat({
        ...currentChat,
        updated_at: toIsoDay(),
        messages: currentChat.messages.map((entry) => entry === currentMessage ? { ...entry, rating: nextRating } : entry),
      })
      return { state: listState() }
    },
  }
}
