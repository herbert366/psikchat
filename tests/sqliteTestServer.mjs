import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'
import { createRuntimeDatabase } from '../server/runtimeDatabase.mjs'

function normalizeText(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function tokenize(value) {
  return normalizeText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 2)
}

function buildEmbedding(text) {
  const vector = Array.from({ length: 12 }, () => 0)

  for (const token of tokenize(text)) {
    const bucket = token.split('').reduce((sum, character) => sum + character.charCodeAt(0), 0) % vector.length
    vector[bucket] += 1 + token.length / 10
  }

  return vector
}

function buildMemoryCandidates(prompt) {
  const lastMessage = /Ultima mensagem do usuario:\s*([\s\S]*?)\n\s*Memorias_ja_existentes:/.exec(prompt)?.[1] ?? ''
  const normalizedPrompt = normalizeText(lastMessage)
  const candidates = []

  if (normalizedPrompt.includes('meu cachorro se chama bob')) {
    candidates.push('nome do meu cachorro: Bob')
  }

  if (normalizedPrompt.includes('o nome do meu cachorro e billy')) {
    candidates.push(
      prompt.includes('Formato obrigatorio: escreva cada memoria em portugues como "titulo semantico: valor concreto" ou, quando ficar mais natural, como uma frase curta em primeira pessoa.')
        ? 'nome do meu cachorro: Billy'
        : 'nome do meu cachorro:',
    )
  }

  if (normalizedPrompt.includes('prefiro mapas')) {
    candidates.push('Prefere mapas')
  }

  if (normalizedPrompt.includes('prefiro respostas curtas')) {
    candidates.push('Resposta curta')
  }

  if (normalizedPrompt.includes('prefiro listas')) {
    candidates.push('Prefere listas')
  }

  if (normalizedPrompt.includes('gosto de ferrari')) {
    candidates.push('gosto de Ferrari')
  }

  if (
    normalizedPrompt.includes('quando eu falar de sentimentos')
    && normalizedPrompt.includes('me faca uma pergunta no final')
  ) {
    candidates.push('em temas emocionais, se nao souber opinar, faca uma pergunta no final')
  }

  return JSON.stringify(candidates)
}

function buildAssistantReply(prompt) {
  const normalizedPrompt = normalizeText(prompt)
  const lastMessage = normalizeText(/Mensagem final do usuario:\s*([^\n]*)/.exec(prompt)?.[1] ?? '')

  if (lastMessage.includes('qual o nome do meu cachorro?') && normalizedPrompt.includes('nome do meu cachorro: bob')) {
    return 'O nome do seu cachorro e Bob.'
  }

  if (
    lastMessage.includes('qual o nome do meu cachorro?')
    && normalizedPrompt.includes('nome do meu cachorro: billy')
  ) {
    return 'O nome do seu cachorro e Billy.'
  }

  if (lastMessage.includes('meu cachorro se chama bob')) {
    return 'Vou guardar que o nome do seu cachorro e Bob.'
  }

  if (lastMessage.includes('o nome do meu cachorro e billy')) {
    return 'Vou guardar que o nome do seu cachorro e Billy.'
  }

  if (lastMessage.includes('gosto de ferrari')) {
    return 'Voce gosta de Ferrari.'
  }

  if (lastMessage.includes('rag')) {
    return [
      'RAG mistura busca com geracao.',
      '1. O sistema busca trechos relevantes em uma base.',
      '2. Esses trechos entram no contexto do modelo.',
      '3. O modelo responde usando esse material como apoio.',
    ].join('\n')
  }

  if (lastMessage.includes('compare') || lastMessage.includes('comparar')) {
    return [
      'Vale comparar por criterio.',
      '1. Objetivo.',
      '2. Custo.',
      '3. Risco.',
    ].join('\n')
  }

  return 'Resposta generica.'
}

function createTestLlmClient() {
  return {
    async embed(text) {
      return buildEmbedding(text)
    },
    async generateText(messages) {
      const prompt = messages.map((message) => message.content).join('\n')

      if (prompt.includes('Retorne apenas um array JSON de strings')) {
        return buildMemoryCandidates(prompt)
      }

      if (prompt.includes('Para cada memoria, valide a relacao dela com a mensagem do usuario.')) {
        const lines = prompt.split('\n')
        const userMessageLabelIndex = lines.findIndex((line) => line.trim() === 'Mensagem do usuario:')
        const userMessage = normalizeText(userMessageLabelIndex >= 0 ? (lines[userMessageLabelIndex + 1] ?? '') : '')
        const memoryLines = lines.filter((line) => /^\d+:\s+/.test(line))
        const feedbacks = memoryLines.map((line) => {
          const match = line.match(/^(\d+):\s+(.+)$/)
          if (!match) return null
          const memoryId = Number(match[1])
          const memoryText = normalizeText(match[2])
          const score = userMessage && memoryText && (userMessage.includes(memoryText) || memoryText.includes(userMessage)) ? 1 : 0
          return { memory_id: memoryId, score }
        }).filter(Boolean)

        return JSON.stringify(feedbacks)
      }

      return buildAssistantReply(prompt)
    },
  }
}

const port = Number(process.env.PORT)
const dbPath = process.env.TEST_DB_PATH
if (!dbPath) throw Error('TEST_DB_PATH must point to a disposable SQLite file.')
const seedData = JSON.parse(process.env.TEST_SEED_DATA_JSON ?? '{"chats":[],"memories":[]}')
// Seed only the disposable SQLite file through its canonical database factory,
// close it, then serve it using unmodified production HTTP routes.
const llmClient = createTestLlmClient()
const initialDb = createRuntimeDatabase({ dbPath, llmClient, seedData })
try {
  await initialDb.initialize()
} finally {
  initialDb.close()
}
const { server, runtimeDb } = await createPsykChatRuntime({
  dbPath,
  llmClient,
  collectAudit: async () => { throw Error('The SQLite fixture has no live auditor sources.') },
  taskContext: async () => { throw Error('The SQLite fixture has no live task context.') },
})
server.listen(port, '127.0.0.1')

function shutdown() {
  server.close(() => {
    runtimeDb.close()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
