import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const peer = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const host = new Set(['127.0.0.1', 'localhost', '[::1]', 'psikchat.localhost', 'psikchat-fixture.localhost'])
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const maxResponseSourceBytes = 4 * 1024 * 1024
const headers = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
}
const reply = (response, status, body, extra) =>
  response.writeHead(status, { ...headers, ...extra }).end(JSON.stringify(body))

// The native export is line-oriented. Preserve exact text and delimiters, not
// guessed facts or hard-wrapped character chunks. Empty separators have no row.
export function splitMemoryArchiveBytes(payload) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload)
  return (text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [])
    .map(segment => {
      const ending = segment.match(/(?:\r\n|\r|\n)$/)?.[0] ?? ''
      return { text: segment.slice(0, segment.length - ending.length), ending }
    })
}


const maxPackageBytes = 256 * 1024
const maxEditableBytes = 16 * 1024
const lifecycleTriggerName = 'memory_imports_no_managed_duplicate'
const lifecycleTrigger = "CREATE TRIGGER " + lifecycleTriggerName +
  " BEFORE INSERT ON memory_imports WHEN EXISTS" +
  " (SELECT 1 FROM memory_import_origins WHERE source_digest = NEW.digest)" +
  " BEGIN SELECT RAISE(ABORT, 'Original package is already managed'); END"
const tableExists = (db, name) => !!db.prepare(
  "SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?").get(name)
const actions = new Set(['edit', 'archive', 'restore', 'delete'])
const payloadFromLines = lines => Buffer.from(lines.map(line => line.text + line.ending).join(''), 'utf8')

function hasEntryLifecycle(db) {
  const origins = tableExists(db, 'memory_import_origins')
  if (origins !== tableExists(db, 'memory_import_entry_changes'))
    throw new Error('Incomplete local archive lifecycle schema')
  return origins
}

export function assertLocalMemoryImportTriggers(db) {
  const triggers = db.prepare("SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger'" +
    " AND tbl_name IN ('memory_imports', 'memory_import_origins', 'memory_import_entry_changes')").all()
  if (triggers.some(row => row.name !== lifecycleTriggerName || row.sql !== lifecycleTrigger) ||
      triggers.length !== Number(hasEntryLifecycle(db)))
    throw new Error('Unexpected import-table trigger')
}

function ensureEntryLifecycle(db) {
  assertLocalMemoryImportTriggers(db)
  if (hasEntryLifecycle(db)) return
  db.exec([
    'CREATE TABLE main.memory_import_origins (',
    ' package_id INTEGER PRIMARY KEY REFERENCES memory_imports(id),',
    ' source_digest TEXT NOT NULL UNIQUE,',
    ' padding_bytes INTEGER NOT NULL DEFAULT 0 CHECK(padding_bytes BETWEEN 0 AND 257)',
    ') STRICT;',
    'CREATE TABLE main.memory_import_entry_changes (',
    ' package_id INTEGER NOT NULL REFERENCES memory_import_origins(package_id),',
    ' ordinal INTEGER NOT NULL CHECK(ordinal > 0),',
    " state TEXT NOT NULL CHECK(state IN ('active', 'archived', 'deleted')),",
    ' revision INTEGER NOT NULL CHECK(revision > 0),',
    ' archive_text BLOB, archive_ending TEXT,',
    ' PRIMARY KEY(package_id, ordinal),',
    " CHECK((state = 'archived') = (archive_text IS NOT NULL AND archive_ending IS NOT NULL)),",
    " CHECK(state = 'archived' OR (archive_text IS NULL AND archive_ending IS NULL)),",
    " CHECK(archive_ending IS NULL OR archive_ending IN ('', char(10), char(13), char(13,10)))",
    ') STRICT;',
    lifecycleTrigger,
  ].join('\n'))
}

function validatedLines(row) {
  if (row.encoding !== 'utf-8' || !Number.isSafeInteger(row.byte_count) ||
      row.byte_count < 1 || row.byte_count > maxPackageBytes ||
      row.payload?.length !== row.byte_count || digest(row.payload) !== row.digest)
    throw new Error('Local archive integrity or size check failed')
  const paddingBytes = row.padding_bytes ?? 0
  const raw = Buffer.from(row.payload)
  if (paddingBytes >= raw.length || (paddingBytes && !/^\n? +$/.test(raw.subarray(-paddingBytes).toString('latin1'))))
    throw new Error('Local archive padding is inconsistent')
  const source = paddingBytes ? raw.subarray(0, -paddingBytes) : raw
  const lines = splitMemoryArchiveBytes(source)
  if (!payloadFromLines(lines).equals(source))
    throw new Error('Local archive round trip failed')
  return lines
}

// Prevent a fresh import of the source reviving edited/archived/deleted rows.
export function findManagedMemoryImport(db, sourceDigest) {
  if (!hasEntryLifecycle(db)) return null
  const row = db.prepare('SELECT p.*, o.source_digest, o.padding_bytes FROM main.memory_import_origins o' +
    ' LEFT JOIN main.memory_imports p ON p.id = o.package_id WHERE o.source_digest = ?').get(sourceDigest)
  if (!row) {
    // The same bytes can be a different package's current edited state.
    // Never silently give that package's identity to an unrelated source.
    const occupied = db.prepare('SELECT 1 FROM main.memory_imports p JOIN main.memory_import_origins o' +
      ' ON o.package_id = p.id WHERE p.digest = ?').get(sourceDigest)
    if (occupied) throw new Error('Source matches another managed package version')
    return null
  }
  validatedLines(row)
  return { id: row.id, version: row.version, title: row.title, digest: row.source_digest,
    characters: row.characters, imported_at: row.imported_at, bytes: row.byte_count,
    currentDigest: row.digest, modified: row.source_digest !== row.digest, inserted: false }
}

function readChanges(db, row, managed, includeArchived = true) {
  if (!managed) return new Map()
  const fields = includeArchived ? ', archive_text, archive_ending' : ''
  const rows = db.prepare('SELECT ordinal, state, revision' + fields + ' FROM' +
    ' main.memory_import_entry_changes WHERE package_id = ?').all(row.id)
  return new Map(rows.map(change => [change.ordinal, change]))
}

function decodeArchivedText(change) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(change.archive_text)
}

function describeEntry(row, ordinal, text, state, revision) {
  return { id: 'archive:' + row.origin_digest + ':' + ordinal, version: row.version,
    title: row.title, text, status: state === 'archived' ? 'archived' : 'local_archive',
    imported_at: row.imported_at, revision }
}

function withSnapshot(db, read) {
  if (db.isTransaction) return read()
  db.exec('BEGIN')
  try {
    const result = read()
    db.exec('COMMIT')
    return result
  } catch (err) { db.exec('ROLLBACK'); throw err }
}

export function listLocalMemoryEntries(db, { includeArchived = true } = {}) {
  return withSnapshot(db, () => {
    if (!tableExists(db, 'memory_imports')) return []
    const managed = hasEntryLifecycle(db)
    const packages = db.prepare(managed
      ? 'SELECT p.*, coalesce(o.source_digest, p.digest) AS origin_digest, o.padding_bytes FROM main.memory_imports p' +
        ' LEFT JOIN main.memory_import_origins o ON o.package_id = p.id ORDER BY p.id DESC'
      : 'SELECT *, digest AS origin_digest FROM main.memory_imports ORDER BY id DESC')
    const entries = []
    let totalBytes = 0
    for (const row of packages.iterate()) {
      totalBytes += row.byte_count
      const changes = readChanges(db, row, managed, includeArchived)
      const lines = validatedLines(row)
      if (changes.size > lines.length) throw new Error('Local archive entry metadata is inconsistent')
      for (const [i, line] of lines.entries()) {
        const ordinal = i + 1
        const change = changes.get(ordinal)
        if (change?.state === 'deleted' || (change?.state === 'archived' && !includeArchived)) continue
        if (change?.state !== 'archived' && !line.text.trim()) continue
        const value = change?.state === 'archived' ? decodeArchivedText(change) : line.text
        if (change?.state === 'archived') totalBytes += change.archive_text.length
        entries.push(describeEntry(row, ordinal, value, change?.state, change?.revision ?? 0))
      }
      if (totalBytes > maxResponseSourceBytes) throw new Error('Local archive response size check failed')
    }
    return entries
  })
}

function availablePayload(db, row, lines) {
  // A second package can become byte-identical after pruning. If it does,
  // append one inert separator (no entry) rather than overwrite the other row.
  const other = db.prepare('SELECT 1 FROM main.memory_imports WHERE digest = ? AND id <> ?' +
    ' UNION ALL SELECT 1 FROM main.memory_import_origins WHERE source_digest = ? AND package_id <> ?')
  let payload = payloadFromLines(lines)
  const originalLength = payload.length
  let checksum = digest(payload)
  for (let i = 0; other.get(checksum, row.id, checksum, row.id); i++) {
    if (i >= 256) return null
    const lastByte = payload[payload.length - 1]
    payload = Buffer.concat([payload, Buffer.from((i || lastByte === 10 || lastByte === 13) ? ' ' : '\n ')])
    checksum = digest(payload)
  }
  if (payload.length > maxPackageBytes) return null
  const characters = [...new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload)].length
  return { payload, checksum, characters, paddingBytes: payload.length - originalLength }
}

function mutateEntry(db, sourceDigest, ordinal, { action, text, expectedRevision }) {
  if (!tableExists(db, 'memory_imports')) return { status: 'not_found' }
  const managed = hasEntryLifecycle(db)
  const row = (managed
    ? db.prepare('SELECT p.*, coalesce(o.source_digest, p.digest) AS origin_digest, o.padding_bytes FROM main.memory_imports p' +
      ' LEFT JOIN main.memory_import_origins o ON o.package_id = p.id WHERE coalesce(o.source_digest, p.digest) = ?')
    : db.prepare('SELECT *, digest AS origin_digest FROM main.memory_imports WHERE digest = ?')).get(sourceDigest)
  if (!row) return { status: 'not_found' }
  const lines = validatedLines(row)
  const line = lines[ordinal - 1]
  const prior = readChanges(db, row, managed).get(ordinal)
  const state = prior?.state ?? 'active'
  if (!line || state === 'deleted' || (state === 'active' && !line.text.trim()))
    return { status: 'not_found' }
  const previousText = state === 'archived' ? decodeArchivedText(prior) : line.text
  const previousEnding = state === 'archived' ? prior.archive_ending : line.ending
  const priorRev = prior?.revision ?? 0
  const describe = (value, mode, rev) => describeEntry(row, ordinal, value, mode, rev)
  if (expectedRevision !== undefined && expectedRevision !== priorRev)
    return { status: 'conflict' }
  const next = action === 'edit' ? state : { archive: 'archived', restore: 'active', delete: 'deleted' }[action]
  const nextText = action === 'edit' ? text : previousText
  if (next === state && nextText === previousText)
    return { status: 'updated', entry: describe(previousText, state, priorRev) }
  ensureEntryLifecycle(db)
  const persistedLine = next === 'active' ? { text: nextText, ending: previousEnding }
    // Use whitespace, not an empty line: it prevents adjacent CR/LF records
    // from combining into a single CRLF and shifting existing ordinal IDs.
    : { text: ' ', ending: previousEnding }
  const revision = priorRev + 1
  let paddingBytes = row.padding_bytes ?? 0
  if (persistedLine.text !== line.text || persistedLine.ending !== line.ending) {
    lines[ordinal - 1] = persistedLine
    const change = availablePayload(db, row, lines)
    if (!change) return { status: 'invalid' }
    paddingBytes = change.paddingBytes
    db.prepare('UPDATE main.memory_imports SET digest = ?, characters = ?, byte_count = ?, payload = ? WHERE id = ?')
      .run(change.checksum, change.characters, change.payload.length, change.payload, row.id)
  }
  db.prepare('INSERT INTO main.memory_import_origins (package_id, source_digest, padding_bytes) VALUES (?, ?, ?)' +
    ' ON CONFLICT(package_id) DO UPDATE SET padding_bytes = excluded.padding_bytes')
    .run(row.id, sourceDigest, paddingBytes)
  db.prepare('INSERT INTO main.memory_import_entry_changes' +
    ' (package_id, ordinal, state, revision, archive_text, archive_ending) VALUES (?, ?, ?, ?, ?, ?)' +
    ' ON CONFLICT(package_id, ordinal) DO UPDATE SET state = excluded.state, revision = excluded.revision,' +
    ' archive_text = excluded.archive_text, archive_ending = excluded.archive_ending')
    .run(row.id, ordinal, next, revision, next === 'archived' ? Buffer.from(nextText, 'utf8') : null,
      next === 'archived' ? previousEnding : null)
  return next === 'deleted' ? { status: 'updated' } : { status: 'updated', entry: describe(nextText, next, revision) }
}

// Works alone or in a caller's BEGIN IMMEDIATE transaction. A savepoint makes
// failures atomic without committing or aborting the caller's other work.
export function manageLocalMemoryEntry(db, id, operation) {
  const match = typeof id === 'string' && /^archive:([0-9a-f]{64}):([1-9][0-9]*)$/.exec(id)
  const ordinal = Number(match?.[2])
  if (!match || !Number.isSafeInteger(ordinal) || !operation || !actions.has(operation.action) ||
      (operation.expectedRevision !== undefined &&
       (!Number.isSafeInteger(operation.expectedRevision) || operation.expectedRevision < 0)))
    return { status: 'invalid' }
  if (operation.action === 'edit' && (typeof operation.text !== 'string' ||
      !operation.text.trim() || !operation.text.isWellFormed() || /[\r\n\u0000]/u.test(operation.text) ||
      Buffer.byteLength(operation.text, 'utf8') > maxEditableBytes)) return { status: 'invalid' }
  // The database exposes no logical deleted text. Also ask SQLite to overwrite
  // freed bytes where possible; this does not rewrite historical WAL/backups.
  if (operation.action === 'delete') db.exec('PRAGMA main.secure_delete = ON')
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT local_memory_entry_operation' : 'BEGIN IMMEDIATE')
  const finish = ok => {
    if (!nested) return db.exec(ok ? 'COMMIT' : 'ROLLBACK')
    if (!ok) db.exec('ROLLBACK TO local_memory_entry_operation')
    db.exec('RELEASE local_memory_entry_operation')
  }
  try {
    const result = mutateEntry(db, match[1], ordinal, operation)
    finish(result.status === 'updated')
    return result
  } catch (error) {
    finish(false)
    throw error
  }
}

// Optional atomic batch for a reviewed archival/edit plan. Require a revision per
// entry and a single action per identity, so a stale plan never clobbers a newer edit.
export function manageLocalMemoryEntriesBatch(db, operations) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 256 ||
      operations.some(op => !op || typeof op.id !== 'string' || !Number.isSafeInteger(op.expectedRevision)) ||
      new Set(operations.map(op => op.id)).size !== operations.length) return { status: 'invalid' }
  const nested = db.isTransaction
  db.exec(nested ? 'SAVEPOINT local_memory_entry_batch' : 'BEGIN IMMEDIATE')
  const finish = ok => {
    if (!nested) return db.exec(ok ? 'COMMIT' : 'ROLLBACK')
    if (!ok) db.exec('ROLLBACK TO local_memory_entry_batch')
    db.exec('RELEASE local_memory_entry_batch')
  }
  try {
    const results = []
    for (const [index, op] of operations.entries()) {
      const result = manageLocalMemoryEntry(db, op.id, op)
      if (result.status !== 'updated') {
        finish(false)
        return { status: result.status, index }
      }
      results.push(result)
    }
    finish(true)
    return { status: 'updated', results }
  } catch (error) {
    finish(false)
    throw error
  }
}

export function handleLocalMemoryEntries(dbPath, request, response, url) {
  if (request.method !== 'GET') return reply(response, 405, { error: 'method_not_allowed' }, { Allow: 'GET' })
  const headers = request.headers
  const forwardedFor = headers['x-forwarded-for']
  if (!peer.has(request.socket.remoteAddress) || !host.has(url.hostname) ||
      headers.host?.toLowerCase() !== url.host.toLowerCase() ||
      headers['sec-fetch-site'] !== 'same-origin' ||
      headers['x-psykchat-surface'] !== 'memory-settings' ||
      (headers.origin !== undefined && headers.origin !== url.origin) ||
      (headers['x-forwarded-host'] !== undefined && headers['x-forwarded-host'].toLowerCase() !== headers.host.toLowerCase()) ||
      (forwardedFor !== undefined && !forwardedFor.split(',').every(address => peer.has(address.trim()))) ||
      headers.forwarded !== undefined) {
    return reply(response, 403, { error: 'local_memory_settings_required' })
  }
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try { return reply(response, 200, { entries: listLocalMemoryEntries(db) }) }
    finally { db.close() }
  } catch {
    return reply(response, 500, { error: 'local_memory_entries_unavailable' })
  }
}
