import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { importLocalMemoryPackage, listLocalMemoryImports } from '../server/localMemoryImport.mjs'
import { listLocalMemoryEntries, manageLocalMemoryEntry, manageLocalMemoryEntriesBatch } from '../server/localMemoryEntries.mjs'
import { readWeeklyArchiveCandidates } from '../server/weeklyLocalAdapters.mjs'
import { createRuntimeDatabase } from '../server/runtimeDatabase.mjs'

const tag = 'PRIVATE_ARCHIVE_SENTINEL'
const text = '\uFEFF' + tag + '\r\npt-br: a\u00e7\u00e3o \u4e2d e\u0301 \u{1f680} "quote" \\slash\n'
const sha = b => createHash('sha256').update(b).digest('hex')
const cli = new URL('../scripts/import-local-memory.mjs', import.meta.url)
const make = (t, raw = Buffer.from(text)) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'psikchat-memory-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sourcePath = path.join(dir, 'sample.txt')
  const dbPath = path.join(dir, 'fixture.sqlite')
  writeFileSync(sourcePath, raw)
  return { dbPath, sourcePath, expectedDigest: sha(raw), version: 'fixture-v1', title: 'Fixtures', raw }
}
const llm = { embed: async () => [], generateText: async () => '' }
const bootstrap = dbPath => createRuntimeDatabase({ dbPath, llmClient: llm }).close()

test('local CLI, idempotent receipt and exact reopened UTF-8 payload', t => {
  const p = make(t)
  bootstrap(p.dbPath)
  const first = JSON.parse(execFileSync(process.execPath, [fileURLToPath(cli), p.dbPath, p.sourcePath, p.expectedDigest, p.version, p.title]))
  const second = importLocalMemoryPackage(p)
  assert.deepEqual(second, { ...first, inserted: false })
  assert.equal(first.inserted, true)
  assert.equal(first.characters, [...text].length)
  const db = new DatabaseSync(p.dbPath, { readOnly: true })
  try {
    const metadata = listLocalMemoryImports(db)
    assert.equal(metadata.length, 1)
    assert.deepEqual(Object.keys(metadata[0]), ['id','version','title','digest','characters','imported_at'])
    const stored = db.prepare('SELECT payload, source_name, encoding FROM memory_imports').get()
    assert.deepEqual(Buffer.from(stored.payload), p.raw)
    assert.equal(stored.source_name, 'sample.txt')
    assert.equal(stored.encoding, 'utf-8')
    assert.equal(JSON.stringify(metadata).includes(tag), false)
  } finally { db.close() }
})

test('existing runtime does not list, retrieve or send package material to model stubs', async t => {
  const p = make(t)
  bootstrap(p.dbPath)
  importLocalMemoryPackage(p)
  const calls = []
  const runtime = createRuntimeDatabase({ dbPath: p.dbPath, llmClient: {
    embed: async input => { calls.push(JSON.stringify(input)); return [] },
    generateText: async input => { calls.push(JSON.stringify(input)); return '' },
  } })
  try {
    assert.deepEqual(runtime.listState().memories, [])
    assert.deepEqual(await runtime.embeddingsSearch({ chatText: 'a choice I remember' }), [])
    const created = await runtime.createChat()
    await runtime.sendUserMessage(created.chat.id, 'Which choice should I consider now?')
    assert(calls.length > 0)
    assert(calls.every(body => !body.includes(tag)))
  } finally { runtime.close() }
})

test('missing/wrong database or invalid source fails closed', t => {
  const p = make(t, Buffer.from([0xa9, 0xff]))
  assert.throws(() => importLocalMemoryPackage(p), /ENOENT/)
  assert.equal(existsSync(p.dbPath), false)
  const other = new DatabaseSync(p.dbPath)
  other.close()
  assert.throws(() => importLocalMemoryPackage(p), /UTF-8/)
  const q = make(t)
  assert.throws(() => importLocalMemoryPackage({ ...q, dbPath: p.dbPath }), /Not a supported/)
  bootstrap(q.dbPath)
  assert.throws(() => importLocalMemoryPackage({ ...q, expectedDigest: '0'.repeat(64) }), /fingerprint/)
  const db = new DatabaseSync(q.dbPath, { readOnly: true })
  try { assert.deepEqual(listLocalMemoryImports(db), []) } finally { db.close() }
})

test('corrupt duplicate and faulty transaction do not overwrite or add a package', t => {
  const p = make(t)
  bootstrap(p.dbPath)
  importLocalMemoryPackage(p)
  const db = new DatabaseSync(p.dbPath)
  try {
    db.prepare('UPDATE memory_imports SET payload = zeroblob(byte_count)').run()
    assert.throws(() => importLocalMemoryPackage(p), /integrity/)
    assert.deepEqual(Buffer.from(db.prepare('SELECT payload FROM memory_imports').get().payload), Buffer.alloc(p.raw.length))
    const q = make(t, Buffer.from('another package'))
    db.exec(`CREATE TRIGGER blocked_import AFTER INSERT ON memory_imports
      BEGIN SELECT RAISE(ABORT, 'blocked'); END`)
    assert.throws(() => importLocalMemoryPackage({ ...q, dbPath:p.dbPath }), /Unexpected import-table trigger/)
    assert.equal(listLocalMemoryImports(db).length, 1)
  } finally { db.close() }
})

const archiveEntry = 'Nicho bananeira \u00e7 \u4e2d e\u0301 \u{1f680}'
const editedEntry = 'Nicho bananeira \u884c e\u0301 \u{1f3af} "x" \\y'

test('archive edits survive reopen with stable origin/ordinal and exact UTF-8; CAS rejects stale or malformed edits', t => {
  const p = make(t, Buffer.from('\uFEFFlinha\r' + archiveEntry + '\n\nFinal \u{1f680}'))
  bootstrap(p.dbPath)
  const imported = importLocalMemoryPackage(p)
  const db = new DatabaseSync(p.dbPath)
  const original = listLocalMemoryEntries(db)
  const target = original[1]
  assert.equal(target.id, 'archive:' + p.expectedDigest + ':2')
  try {
    assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'edit', text: editedEntry, expectedRevision: 0 }),
      { status: 'updated', entry: { ...target, text: editedEntry, revision: 1 } })
    for (const malformed of [' ', 'two\nlines', '\ud800', 'has\0null', 'X'.repeat(16 * 1024 + 1)])
      assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'edit', text: malformed }), { status: 'invalid' })
    assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'archive', expectedRevision: 0 }),
      { status: 'conflict' })
    const other = new DatabaseSync(p.dbPath)
    try {
      const reloaded = listLocalMemoryEntries(other)
      assert.deepEqual(reloaded, [original[0], { ...target, text: editedEntry, revision: 1 }, original[2]])
      assert.deepEqual(manageLocalMemoryEntry(other, target.id, { action: 'archive', expectedRevision: 0 }),
        { status: 'conflict' })
    } finally { other.close() }
    assert.deepEqual(readWeeklyArchiveCandidates({ dbPath: p.dbPath, terms: ['nicho', 'bananeira'] }),
      [{ id: target.id, sourceId: p.version, text: editedEntry }])
    const row = db.prepare('SELECT payload, digest FROM memory_imports WHERE id = ?').get(imported.id)
    const expected = Buffer.from('\uFEFFlinha\r' + editedEntry + '\n\nFinal \u{1f680}')
    assert.deepEqual(Buffer.from(row.payload), expected)
    assert.equal(row.digest, sha(expected))
    assert.deepEqual(readFileSync(p.sourcePath), p.raw)
  } finally { db.close() }
})

test('archive removes content from weekly and legacy BLOB, restores exact bytes, and delete does not reintroduce content on reimport', t => {
  const p = make(t, Buffer.from('first\r' + archiveEntry + '\n\nFinal'))
  bootstrap(p.dbPath)
  importLocalMemoryPackage(p)
  const db = new DatabaseSync(p.dbPath)
  const query = () => readWeeklyArchiveCandidates({ dbPath: p.dbPath, terms: ['nicho', 'bananeira'] })
  const raw = () => Buffer.from(db.prepare('SELECT payload FROM memory_imports').get().payload)
  try {
    const original = listLocalMemoryEntries(db)
    const target = original[1]
    assert.equal(query().length, 1)
    assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'archive', expectedRevision: 0 }),
      { status: 'updated', entry: { ...target, status: 'archived', revision: 1 } })
    assert.deepEqual(listLocalMemoryEntries(db, { includeArchived: false }), [original[0], original[2]])
    assert.deepEqual(query(), [])
    assert.deepEqual(raw(), Buffer.from('first\r \n\nFinal'))
    assert.equal(manageLocalMemoryEntry(db, target.id, { action: 'edit', text: editedEntry, expectedRevision: 1 })
      .entry.status, 'archived')
    assert.deepEqual(query(), [])
    assert.equal(manageLocalMemoryEntry(db, target.id, { action: 'restore', expectedRevision: 2 }).entry.text, editedEntry)
    assert.equal(query()[0]?.text, editedEntry)
    assert.equal(manageLocalMemoryEntry(db, target.id, { action: 'archive', expectedRevision: 3 }).entry.revision, 4)
    assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'delete', expectedRevision: 4 }), { status: 'updated' })
    assert.deepEqual(listLocalMemoryEntries(db), [original[0], original[2]])
    assert.deepEqual(query(), [])
    assert.deepEqual(raw(), Buffer.from('first\r \n\nFinal'))
    const marker = db.prepare('SELECT state, archive_text, archive_ending FROM memory_import_entry_changes').get()
    assert.deepEqual({ ...marker }, { state: 'deleted', archive_text: null, archive_ending: null })
    assert.deepEqual(manageLocalMemoryEntry(db, target.id, { action: 'restore' }), { status: 'not_found' })
    const receipt = importLocalMemoryPackage(p)
    assert.equal(receipt.inserted, false)
    assert.equal(receipt.digest, p.expectedDigest)
    assert.equal(receipt.modified, true)
    assert.equal(db.prepare('SELECT count(*) n FROM memory_imports').get().n, 1)
    assert.deepEqual(query(), [])
    assert.deepEqual(readFileSync(p.sourcePath), p.raw)
    assert.throws(() => db.prepare('INSERT INTO memory_imports (version,title,digest,characters,imported_at,source_name,encoding,byte_count,payload)' +
      " VALUES ('fixture','fixture',?,1,'fixture','fixture','utf-8',?,?)").run(p.expectedDigest, p.raw.length, p.raw), /already managed/)
  } finally { db.close() }
})

test('all-or-nothing batch checks every revision and composes with an outer transaction', t => {
  const p = make(t, Buffer.from('first\nsecond\nthird'))
  bootstrap(p.dbPath)
  importLocalMemoryPackage(p)
  const db = new DatabaseSync(p.dbPath)
  try {
    const original = listLocalMemoryEntries(db)
    const plan = original.map(x => ({ id: x.id, action: 'archive', expectedRevision: 0 }))
    assert.deepEqual(manageLocalMemoryEntriesBatch(db, [plan[0], { ...plan[1], expectedRevision: 1 }]),
      { status: 'conflict', index: 1 })
    assert.deepEqual(listLocalMemoryEntries(db), original)
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='memory_import_origins'").get().n, 0)
    db.exec('BEGIN IMMEDIATE')
    assert.equal(manageLocalMemoryEntriesBatch(db, plan).status, 'updated')
    assert.deepEqual(listLocalMemoryEntries(db, { includeArchived: false }), [])
    db.exec('ROLLBACK')
    assert.deepEqual(listLocalMemoryEntries(db), original)
    assert.equal(manageLocalMemoryEntriesBatch(db, plan).status, 'updated')
    assert.deepEqual(listLocalMemoryEntries(db).map(x => x.status), ['archived','archived','archived'])
    assert.deepEqual(listLocalMemoryEntries(db, { includeArchived: false }), [])
    assert.equal(manageLocalMemoryEntriesBatch(db,
      original.map(x => ({ id: x.id, action: 'restore', expectedRevision: 1 }))).status, 'updated')
    assert.deepEqual(Buffer.from(db.prepare('SELECT payload FROM memory_imports').get().payload), p.raw)
  } finally { db.close() }
})

test('entry mutation retains identities when equal sanitized payloads need a separator', t => {
  const p = make(t, Buffer.from('primeiro'))
  const q = make(t, Buffer.from('segundo'))
  bootstrap(p.dbPath)
  const first = importLocalMemoryPackage(p)
  const second = importLocalMemoryPackage({ ...q, dbPath: p.dbPath })
  const db = new DatabaseSync(p.dbPath)
  const entryId = x => 'archive:' + x.expectedDigest + ':1'
  try {
    const archive = x => manageLocalMemoryEntry(db, entryId(x), { action: 'archive' })
    assert.equal(archive(p).entry.status, 'archived')
    assert.equal(archive(q).entry.status, 'archived')
    const raw = id => Buffer.from(db.prepare('SELECT payload FROM memory_imports WHERE id = ?').get(id).payload)
    assert.equal(raw(first.id).toString(), ' ')
    assert.equal(raw(second.id).toString(), ' \n ')
    assert.equal(manageLocalMemoryEntry(db, entryId(q), { action: 'restore' }).entry.text, 'segundo')
    assert.deepEqual(raw(second.id), q.raw)
    assert.equal(manageLocalMemoryEntry(db, entryId(p), { action: 'delete' }).status, 'updated')
    assert.deepEqual(listLocalMemoryEntries(db).map(x => x.id), [entryId(q)])
    assert.deepEqual(raw(second.id), q.raw)
  } finally { db.close() }
})
