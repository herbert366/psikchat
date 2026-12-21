import { chatUuidSql } from './chatIdentity.mjs'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const legacyPattern = /^[1-9][0-9]{0,15}$/

// Row IDs remain private to retrieval, feedback and stored chat history.
// Only identifiers previously exposed as numbers get an unchanging alias.
export function migrateMemoryIdentity(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const legacy = !db.prepare('PRAGMA table_info(memories)').all().some(row => row.name === 'public_uuid')
    if (legacy) db.exec("ALTER TABLE memories ADD COLUMN public_uuid TEXT CHECK (public_uuid IS NULL OR (" +
      "length(public_uuid)=36 AND substr(public_uuid,9,1)='-' AND substr(public_uuid,14,1)='-' " +
      "AND substr(public_uuid,19,1)='-' AND substr(public_uuid,24,1)='-' AND substr(public_uuid,15,1)='4' " +
      "AND substr(public_uuid,20,1) IN ('8','9','a','b') AND length(replace(public_uuid,'-',''))=32 " +
      "AND replace(public_uuid,'-','') NOT GLOB '*[^0-9a-f]*'))")
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS memories_public_uuid ON memories(public_uuid);" +
      "CREATE TABLE IF NOT EXISTS memory_legacy_aliases (legacy_id INTEGER PRIMARY KEY CHECK(legacy_id>0), " +
      "public_uuid TEXT NOT NULL UNIQUE);")
    if (legacy) {
      db.exec("UPDATE memories SET public_uuid = " + chatUuidSql +
        "; INSERT INTO memory_legacy_aliases (legacy_id,public_uuid) SELECT id,public_uuid FROM memories")
    }
    if (db.prepare('SELECT 1 FROM memories WHERE public_uuid IS NULL LIMIT 1').get()) {
      throw new Error('Invalid memory identity set')
    }
    // Legacy INSERTs still work after rollback. A reused rowid does not take
    // over the numeric link to a memory that no longer exists.
    db.exec("CREATE TRIGGER IF NOT EXISTS memories_identity_legacy_insert AFTER INSERT ON memories " +
      "WHEN NEW.public_uuid IS NULL BEGIN UPDATE memories SET public_uuid = " + chatUuidSql + " WHERE id=NEW.id; " +
      "INSERT INTO memory_legacy_aliases (legacy_id,public_uuid) SELECT id,public_uuid FROM memories WHERE id=NEW.id " +
      "ON CONFLICT(legacy_id) DO NOTHING; END;" +
      "CREATE TRIGGER IF NOT EXISTS memories_identity_stable BEFORE UPDATE OF public_uuid ON memories " +
      "WHEN OLD.public_uuid IS NOT NULL AND NEW.public_uuid IS NOT OLD.public_uuid " +
      "BEGIN SELECT RAISE(ABORT, 'memory UUID is immutable'); END;")
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function prepareMemoryIdentity(db) {
  const direct = db.prepare('SELECT id FROM memories WHERE public_uuid = ?')
  const legacy = db.prepare('SELECT m.id FROM memory_legacy_aliases a JOIN memories m ON m.public_uuid=a.public_uuid WHERE a.legacy_id=?')
  const publicLookup = db.prepare('SELECT public_uuid FROM memories WHERE id = ?')
  return {
    resolveMemoryReference(reference) {
      if (typeof reference !== 'string') return null
      if (uuidPattern.test(reference)) return direct.get(reference.toLowerCase())?.id ?? null
      if (!legacyPattern.test(reference) || !Number.isSafeInteger(Number(reference))) return null
      return legacy.get(Number(reference))?.id ?? null
    },
    getPublicMemoryUuid(id) {
      return Number.isSafeInteger(id) && id > 0 ? publicLookup.get(id)?.public_uuid ?? null : null
    },
  }
}

// Explicit transport fields only; archive, profile and external identifiers
// have their own authorities and can never be interpreted as memory row IDs.
export function createPublicMemoryProjection(getUuid) {
  const make = () => {
    // Cache per synchronous operation only; streaming can mutate the store.
    const cache = new Map()
    const idFor = id => {
      if (!cache.has(id)) cache.set(id, getUuid(id))
      return cache.get(id)
    }
    const memory = item => {
      const id = idFor(item.id)
      if (!id) throw new Error('Missing public memory identity')
      return { ...item, id }
    }
    const event = item => {
      if (!item || !Object.hasOwn(item, 'memoryId')) return item
      const { memoryId, ...fields } = item
      const id = idFor(memoryId)
      return id ? { ...fields, memoryId: id } : fields
    }
    const message = item => {
      if (item == null) return item
      return {
        ...item,
        ...(Array.isArray(item.memoryIds) ? { memoryIds: item.memoryIds.map(idFor).filter(Boolean) } : {}),
        ...(Array.isArray(item.memoryMatches) ? { memoryMatches: item.memoryMatches.map(event).filter(ref => ref?.memoryId) } : {}),
        ...(Object.hasOwn(item, 'memoryEvent') ? { memoryEvent: event(item.memoryEvent) } : {}),
        ...(Array.isArray(item.memoryEvents) ? { memoryEvents: item.memoryEvents.map(event) } : {}),
        ...(Array.isArray(item.memoryFeedbacks) ? { memoryFeedbacks: item.memoryFeedbacks.map(event) } : {}),
        ...(Array.isArray(item.mentorAnalysis?.used) ? {
          mentorAnalysis: { ...item.mentorAnalysis, used: item.mentorAnalysis.used.flatMap(ref => {
            if (ref?.kind !== 'memory') return [ref]
            const id = idFor(ref.id)
            return id ? [{ ...ref, id }] : []
          }) },
        } : {}),
      }
    }
    const chat = item => {
      if (item == null) return item
      const messages = item.messages.map(message)
      return { ...item, messages, history_chat_json: JSON.stringify(messages) }
    }
    const state = item => ({ ...item, memories: item.memories.map(memory), chats: item.chats.map(chat) })
    return { memory, message, event, chat, state }
  }
  return {
    operation(result) {
      const p = make()
      return {
        ...result,
        ...(result.state ? { state: p.state(result.state) } : {}),
        ...(Object.hasOwn(result, 'chat') ? { chat: p.chat(result.chat) } : {}),
        ...Object.fromEntries(['userMessage','assistantMessage','eventMessage']
          .filter(key => Object.hasOwn(result, key)).map(key => [key, p.message(result[key])])),
        ...(Object.hasOwn(result, 'memoryEvent') ? { memoryEvent: p.event(result.memoryEvent) } : {}),
      }
    },
    state: item => make().state(item),
    chat: item => make().chat(item),
    similarity(page) {
      const p = make()
      return { ...page, items: page.items.map(p.memory) }
    },
  }
}
