import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { assertLocalMemoryImportTriggers, findManagedMemoryImport } from './localMemoryEntries.mjs'

const LIMIT = 256 * 1024
const PROJECTION = 'id, version, title, digest, characters, imported_at'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const label = (s, max) => typeof s === 'string' && s === s.trim() && s.length >= 1 && s.length <= max && !/[\u0000-\u001f\u007f]/u.test(s)
const hasArchive = db => Boolean(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'memory_imports'").get())

// No load/migration and no payload, file path, or embeddings on this surface.
export function listLocalMemoryImports(db) {
  if (!hasArchive(db)) return []
  return db.prepare(`SELECT ${PROJECTION} FROM main.memory_imports ORDER BY id DESC`).all().map(row => ({ ...row }))
}

function readPackage(source) {
  const fd = openSync(source, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > LIMIT) throw new Error('Invalid package size or type')
    const data = Buffer.alloc(stat.size)
    let pos = 0
    while (pos < data.length) {
      const count = readSync(fd, data, pos, data.length - pos, null)
      if (count < 1) throw new Error('Package changed during read')
      pos += count
    }
    if (readSync(fd, Buffer.alloc(1), 0, 1, null)) throw new Error('Package changed during read')
    return data
  } finally { closeSync(fd) }
}

function assertPsykChat(db) {
  const expected = {
    memories: ['id', 'text', 'embedding', 'status_history_json', 'usage_count'],
    chats: ['id', 'history_chat_json', 'created_at', 'updated_at'],
    message_feedbacks: ['chat_id', 'message_id', 'embedding'],
  }
  for (const [table, required] of Object.entries(expected)) {
    const kind = db.prepare("SELECT type FROM main.sqlite_schema WHERE name = ?").get(table)
    const columns = db.prepare('SELECT name FROM pragma_table_info(?, ?)').all(table, 'main')
    if (kind?.type !== 'table' || !required.every(key => columns.some(col => col.name === key)))
      throw new Error('Not a supported PsykChat database')
  }
}

export function importLocalMemoryPackage({ dbPath, sourcePath, expectedDigest, version, title }) {
  if (![dbPath, sourcePath].every(p => typeof p === 'string' && path.isAbsolute(p)) ||
      !/^[0-9a-f]{64}$/i.test(expectedDigest) || !label(version, 32) || !label(title, 120))
    throw new Error('Invalid import arguments')
  const source = realpathSync(sourcePath)
  const target = realpathSync(dbPath)
  const sourceName = path.basename(source)
  if (source === target || !label(sourceName, 160)) throw new Error('Invalid import source')
  const raw = readPackage(source)
  const digest = hash(raw)
  if (digest !== expectedDigest.toLowerCase()) throw new Error('Package fingerprint did not match')
  let text
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw) }
  catch { throw new Error('Package is not valid UTF-8') }
  if (!text.trim()) throw new Error('Package has no non-whitespace text')

  const db = new DatabaseSync(pathToFileURL(target).href + '?mode=rw', { timeout: 2000 })
  try {
    // Validate before any mutation; recheck inside the writer lock.
    assertPsykChat(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      assertPsykChat(db)
      db.exec(`CREATE TABLE IF NOT EXISTS main.memory_imports (
        id INTEGER PRIMARY KEY, version TEXT NOT NULL, title TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE, characters INTEGER NOT NULL CHECK(characters > 0),
        imported_at TEXT NOT NULL, source_name TEXT NOT NULL,
        encoding TEXT NOT NULL CHECK(encoding = 'utf-8'),
        byte_count INTEGER NOT NULL CHECK(byte_count BETWEEN 1 AND ${LIMIT}),
        payload BLOB NOT NULL CHECK(length(payload) = byte_count)
      ) STRICT`)
      assertLocalMemoryImportTriggers(db)
      const existing = findManagedMemoryImport(db, digest)
      if (existing) {
        db.exec('COMMIT')
        return existing
      }
      const characters = [...text].length
      const result = db.prepare(`INSERT INTO main.memory_imports
        (version, title, digest, characters, imported_at, source_name, encoding, byte_count, payload)
        VALUES (?, ?, ?, ?, ?, ?, 'utf-8', ?, ?) ON CONFLICT(digest) DO NOTHING`)
        .run(version, title, digest, characters, new Date().toISOString(), sourceName, raw.length, raw)
      const row = db.prepare(`SELECT ${PROJECTION}, payload, byte_count, encoding
        FROM main.memory_imports WHERE digest = ?`).get(digest)
      if (!row || row.encoding !== 'utf-8' || row.characters !== characters || row.byte_count !== raw.length ||
          !Buffer.from(row.payload).equals(raw) || hash(row.payload) !== digest)
        throw new Error('Stored package integrity check failed')
      const { payload, byte_count, encoding, ...metadata } = row
      db.exec('COMMIT')
      return { ...metadata, bytes: byte_count, inserted: result.changes === 1 }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  } finally { db.close() }
}
