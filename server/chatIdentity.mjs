import { randomUUID } from 'node:crypto'

// Public random UUIDs are independent of SQLite rowid and are not credentials.
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export const isPublicChatUuid = value => typeof value === 'string' && uuidPattern.test(value)
const legacyPattern = /^[1-9][0-9]{0,15}$/
export const chatUuidSql = "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || " +
  "substr(hex(randomblob(2)), 2) || '-' || substr('89ab', (random() & 3) + 1, 1) || " +
  "substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))"

export function migrateChatIdentity(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const legacy = !db.prepare('PRAGMA table_info(chats)').all().some(row => row.name === 'public_uuid')
    if (legacy) db.exec("ALTER TABLE chats ADD COLUMN public_uuid TEXT CHECK (public_uuid IS NULL OR (" +
      "length(public_uuid)=36 AND substr(public_uuid,9,1)='-' AND substr(public_uuid,14,1)='-' " +
      "AND substr(public_uuid,19,1)='-' AND substr(public_uuid,24,1)='-' AND substr(public_uuid,15,1)='4' " +
      "AND substr(public_uuid,20,1) IN ('8','9','a','b') AND length(replace(public_uuid,'-',''))=32 " +
      "AND replace(public_uuid,'-','') NOT GLOB '*[^0-9a-f]*'))")
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS chats_public_uuid ON chats(public_uuid);" +
      "CREATE TABLE IF NOT EXISTS chat_legacy_aliases (legacy_id INTEGER PRIMARY KEY CHECK(legacy_id>0), " +
      "public_uuid TEXT NOT NULL UNIQUE);")
    if (legacy) {
      db.exec('UPDATE chats SET public_uuid = ' + chatUuidSql +
        '; INSERT INTO chat_legacy_aliases (legacy_id, public_uuid) SELECT id,public_uuid FROM chats')
    }
    if (db.prepare('SELECT 1 FROM chats WHERE public_uuid IS NULL LIMIT 1').get()) {
      throw new Error('Invalid conversation identity set')
    }
    // Previously shipped INSERT statements did not give a UUID. Keep them
    // working during rollback and capture only numbers exposed by that client.
    // Keep old aliases as tombstones even after DELETE/reset; numbers cannot be rebound.
    db.exec("CREATE TRIGGER IF NOT EXISTS chats_identity_legacy_insert AFTER INSERT ON chats " +
      "WHEN NEW.public_uuid IS NULL BEGIN UPDATE chats SET public_uuid = " + chatUuidSql + " WHERE id = NEW.id; " +
      "INSERT INTO chat_legacy_aliases (legacy_id, public_uuid) SELECT id, public_uuid FROM chats WHERE id=NEW.id " +
      "ON CONFLICT(legacy_id) DO NOTHING; END;" +
      "CREATE TRIGGER IF NOT EXISTS chats_identity_stable BEFORE UPDATE OF public_uuid ON chats " +
      "WHEN OLD.public_uuid IS NOT NULL AND NEW.public_uuid IS NOT OLD.public_uuid " +
      "BEGIN SELECT RAISE(ABORT, 'conversation UUID is immutable'); END;")
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function prepareConversationResolver(db) {
  const direct = db.prepare('SELECT id FROM chats WHERE public_uuid = ?')
  const legacy = db.prepare('SELECT c.id FROM chat_legacy_aliases a JOIN chats c ON c.public_uuid=a.public_uuid WHERE a.legacy_id=?')
  return reference => {
    if (typeof reference === 'number' && Number.isSafeInteger(reference) && reference > 0) reference = String(reference)
    if (typeof reference !== 'string') return null
    if (uuidPattern.test(reference)) return direct.get(reference.toLowerCase())?.id ?? null
    if (!legacyPattern.test(reference) || !Number.isSafeInteger(Number(reference))) return null
    return legacy.get(Number(reference))?.id ?? null
  }
}


// Chats keep canonical messages in SQLite JSON. An additive public UUID keeps
// internal legacy IDs and feedback references readable by a rollback build.
export function publicMessageId(message) {
  const id = message?.publicUuid ?? message?.id
  if (typeof id !== 'string' || !uuidPattern.test(id)) return null
  return id.toLowerCase()
}

export const isMessageRecord = value => !!value && typeof value === 'object' && !Array.isArray(value)

export function migrateMessageIdentity(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const histories = db.prepare('SELECT id, history_chat_json FROM chats ORDER BY id').all().flatMap(row => {
      try {
        const messages = JSON.parse(row.history_chat_json)
        return Array.isArray(messages)
          ? [{ id: row.id, messages }] : []
      } catch { return [] } // Preserve unreadable legacy bytes; do not rewrite them as an empty chat.
    })
    const reserved = new Set()
    for (const { messages } of histories) for (const message of messages) {
      if (!isMessageRecord(message) || !Object.hasOwn(message, 'publicUuid')) continue
      const uuid = publicMessageId(message)
      if (!uuid || reserved.has(uuid)) throw new Error('Invalid saved public message identity')
      reserved.add(uuid)
    }
    const write = db.prepare('UPDATE chats SET history_chat_json = ? WHERE id = ?')
    for (const { id, messages } of histories) {
      let changed = false
      for (const message of messages) {
        if (!isMessageRecord(message) || Object.hasOwn(message, 'publicUuid')) continue
        const identity = publicMessageId(message)
        if (identity && !reserved.has(identity)) {
          reserved.add(identity)
          continue
        }
        let uuid = randomUUID()
        while (reserved.has(uuid)) uuid = randomUUID()
        message.publicUuid = uuid
        reserved.add(uuid)
        changed = true
      }
      if (changed) write.run(JSON.stringify(messages), id)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function publicMessage(message, relatedMessages) {
  if (message == null) return message
  const id = publicMessageId(message)
  if (!id) throw new Error('Missing public message identity')
  const { publicUuid: _privateAlias, weeklyRequestId, mentorInterview: _privateInterview, mentorInterviewBasis: _privateInterviewBasis, ...projected } = message
  const requestUuid = typeof weeklyRequestId === 'string' ? relatedMessages?.get(weeklyRequestId) : null
  return { ...projected, id, ...(requestUuid ? { weeklyRequestId: requestUuid } : {}) }
}

// Resolve a transported UUID or an existing exact legacy alias inside one chat.
// An ambiguous historical alias never chooses a message by position.
export function resolveMessageReference(messages, reference) {
  if (typeof reference !== 'string' || !reference) return null
  const canonical = uuidPattern.test(reference) ? reference.toLowerCase() : null
  const direct = canonical ? messages.filter(message => publicMessageId(message) === canonical) : []
  if (direct.length) return direct.length === 1 ? direct[0] : null
  const legacy = messages.filter(message => message.id === reference)
  return legacy.length === 1 ? legacy[0] : null
}

export function publicConversation(chat) {
  if (chat === null || chat === undefined) return null
  if (typeof chat.uuid !== 'string' || !uuidPattern.test(chat.uuid)) throw new Error('Missing public conversation identity')
  const userRequests = new Map()
  for (const message of chat.messages) if (message.author === 'user') {
    userRequests.set(message.id, userRequests.has(message.id) ? null : publicMessageId(message))
  }
  const messages = chat.messages.map(message => publicMessage(message, userRequests))
  const projected = { ...chat, id: chat.uuid, messages, history_chat_json: JSON.stringify(messages) }
  delete projected.uuid
  return projected
}

export const publicChatState = state => ({...state, chats: state.chats.map(publicConversation)})

export function publicChatOperation(result) {
  return {...result,
    ...(result.state ? {state: publicChatState(result.state)} : {}),
    ...(Object.hasOwn(result, 'chat') ? {chat: publicConversation(result.chat)} : {}),
    ...(Object.hasOwn(result, 'userMessage') ? {userMessage: publicMessage(result.userMessage)} : {}),
    ...(Object.hasOwn(result, 'assistantMessage') ? {assistantMessage: publicMessage(result.assistantMessage, new Map([[result.userMessage?.id, publicMessageId(result.userMessage)]]))} : {}),
  }
}
