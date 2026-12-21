import { statSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const PERSONAL_PROFILE_AXES = Object.freeze([
  Object.freeze({ id: 'work_style', label: 'Estilo de trabalho' }),
  Object.freeze({ id: 'decision', label: 'Decisão' }),
  Object.freeze({ id: 'communication', label: 'Comunicação' }),
  Object.freeze({ id: 'learning', label: 'Aprendizado' }),
  Object.freeze({ id: 'goals', label: 'Objetivos' }),
  Object.freeze({ id: 'routine', label: 'Rotina' }),
])

const catalog = new Map(PERSONAL_PROFILE_AXES.map(axis => [axis.id, axis]))
const actions = new Set(['declare', 'correct', 'refute'])
const weeklyTaskActions = new Set(['define_done', 'protect_or_reschedule'])
const historyLimit = 20
const table = 'personal_profile_revisions'
const own = (value, key) => Object.hasOwn(value, key)
const absent = axis => ({
  ...axis, text: null, textSource: null, rating: null, ratingSource: null, evidence: [], evidenceSource: null,
  source: 'no_data', revision: 0, updatedAt: null, coverage: { evidenceCount: 0, hasEvidence: false },
  ...(axis.id === 'decision' ? { weeklyTaskAction: null, weeklyTaskActionSource: null } : {}),
})

export class PersonalProfileError extends Error {
  constructor(code, status = 400, current) {
    super(code)
    this.code = code
    this.status = status
    if (current) this.current = current
  }
}

function fail(code) {
  throw new PersonalProfileError(code)
}

function ensureAxis(axis) {
  if (!catalog.has(axis)) fail('invalid_axis')
  return catalog.get(axis)
}

function open(dbPath, readOnly) {
  if (typeof dbPath !== 'string' || !dbPath) throw new TypeError('profile_db_path_required')
  const file = path.resolve(dbPath)
  // The caller supplies the canonical SQLite path. Do not create a second database by typo.
  if (!statSync(file).isFile()) throw new TypeError('profile_db_file_required')
  const database = new DatabaseSync(file, { readOnly })
  try {
    database.exec('PRAGMA busy_timeout = 350')
    return database
  } catch (error) {
    database.close()
    throw error
  }
}

function withDatabase(dbPath, readOnly, run) {
  const db = open(dbPath, readOnly)
  try { return run(db) }
  finally { db.close() }
}

function tablePresent(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table))
}

function weeklyActionColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(personal_profile_revisions)').all().map(row => row.name))
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS personal_profile_revisions (
      axis TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      source TEXT NOT NULL CHECK (source IN ('declared','inferred','corrected')),
      action TEXT NOT NULL CHECK (action IN ('declare','hypothesize','correct','refute')),
      text TEXT,
      text_source TEXT CHECK (text_source IN ('declared','inferred','corrected')),
      rating REAL CHECK (rating BETWEEN 0 AND 10),
      rating_source TEXT CHECK (rating_source IN ('declared','corrected')),
      evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
      evidence_source TEXT CHECK (evidence_source IN ('declared','inferred','corrected')),
      updated_at TEXT NOT NULL,
      weekly_task_action TEXT CHECK (weekly_task_action IS NULL OR (axis = 'decision' AND weekly_task_action IN ('define_done','protect_or_reschedule'))),
      weekly_task_action_source TEXT CHECK (weekly_task_action_source IN ('declared','corrected')),
      PRIMARY KEY(axis, revision)
    ) STRICT
  `)
  // Upgrade an older profile only during a successful write's transaction.
  // GET and the Mentor never apply schema changes.
  const columns = weeklyActionColumns(db)
  if (!columns.has('weekly_task_action')) {
    db.exec(`ALTER TABLE personal_profile_revisions ADD COLUMN weekly_task_action TEXT
      CHECK (weekly_task_action IS NULL OR (axis = 'decision' AND weekly_task_action IN ('define_done','protect_or_reschedule')))`)
  }
  if (!columns.has('weekly_task_action_source')) {
    db.exec(`ALTER TABLE personal_profile_revisions ADD COLUMN weekly_task_action_source TEXT
      CHECK (weekly_task_action_source IN ('declared','corrected'))`)
  }
}

function toAxis(axis, row) {
  if (!row) return absent(axis)
  const evidence = JSON.parse(row.evidence_json)
  return {
    ...axis, text: row.text, textSource: row.text_source, rating: row.rating, ratingSource: row.rating_source,
    evidence, evidenceSource: row.evidence_source, source: row.source, revision: row.revision,
    updatedAt: row.updated_at, coverage: { evidenceCount: evidence.length, hasEvidence: evidence.length > 0 },
    ...(axis.id === 'decision' ? {
      weeklyTaskAction: row.weekly_task_action ?? null,
      weeklyTaskActionSource: row.weekly_task_action_source ?? null,
    } : {}),
  }
}

function readOne(db, axis) {
  const row = db.prepare('SELECT * FROM personal_profile_revisions WHERE axis = ? ORDER BY revision DESC LIMIT 1').get(axis.id)
  return toAxis(axis, row)
}

function snapshot(db, run) {
  db.exec('BEGIN')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function readPersonalProfile({ dbPath, historyAxis } = {}) {
  const historyOf = historyAxis === undefined ? undefined : ensureAxis(historyAxis)
  return withDatabase(dbPath, true, db => snapshot(db, () => {
    const ready = tablePresent(db)
    const axes = PERSONAL_PROFILE_AXES.map(axis => ready ? readOne(db, axis) : absent(axis))
    const result = { version: 1, axes }
    if (historyOf) {
      const rows = ready ? db.prepare(
        'SELECT * FROM personal_profile_revisions WHERE axis = ? ORDER BY revision DESC LIMIT ?',
      ).all(historyOf.id, historyLimit) : []
      result.history = rows.map(row => ({ ...toAxis(historyOf, row), action: row.action }))
    }
    return result
  }))
}

function checkString(value, limit, code) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit ||
      !value.isWellFormed() || value.includes('\0')) fail(code)
}

function validateChange(input, hypothesis) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_change')
  const allowed = hypothesis
    ? ['axis', 'expectedRevision', 'text', 'evidence']
    : ['axis', 'expectedRevision', 'action', 'text', 'rating', 'evidence', 'weeklyTaskAction']
  if (Object.keys(input).some(key => !allowed.includes(key))) fail('invalid_field')
  const axis = ensureAxis(input.axis)
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
      input.expectedRevision >= Number.MAX_SAFE_INTEGER) fail('invalid_revision')
  if (hypothesis && !own(input, 'text')) fail('invalid_text')
  const action = hypothesis ? 'hypothesize' : input.action
  if (!hypothesis && !actions.has(action)) fail('invalid_action')
  const fields = ['text', 'rating', 'evidence', 'weeklyTaskAction']
  const hasContent = fields.some(key => own(input, key))
  if (own(input, 'weeklyTaskAction') && (axis.id !== 'decision' ||
      !(input.weeklyTaskAction === null || weeklyTaskActions.has(input.weeklyTaskAction)))) {
    fail('invalid_weekly_task_action')
  }
  if (action === 'refute' ? hasContent : !hasContent) fail('invalid_fields_for_action')
  if (own(input, 'text') && (hypothesis || input.text !== null)) checkString(input.text, 1600, 'invalid_text')
  if (own(input, 'rating') && input.rating !== null &&
      (typeof input.rating !== 'number' || !Number.isFinite(input.rating) || input.rating < 0 ||
       input.rating > 10)) fail('invalid_rating')
  if (own(input, 'evidence')) {
    if (!Array.isArray(input.evidence) || input.evidence.length > 8) fail('invalid_evidence')
    for (const item of input.evidence) checkString(item, 256, 'invalid_evidence')
    if (new Set(input.evidence).size !== input.evidence.length) fail('duplicate_evidence')
  }
  // Do not create an inferred/declaration event that only empties a new axis;
  // explicit deletion of a proposal has its own reversible refutation action.
  if (action === 'declare' && !fields.some(key =>
    own(input,key) && input[key] !== null && (!Array.isArray(input[key]) || input[key].length))) {
    fail('empty_declaration')
  }
  return { axis, action }
}

function appendChange({ dbPath, connection, input, now = () => new Date() }, hypothesis) {
  const { axis, action } = validateChange(input, hypothesis)
  const apply = db => {
    const nested = db.isTransaction
    const savepoint = 'profile_revision_write'
    const finish = () => db.exec(nested ? 'RELEASE '+savepoint : 'COMMIT')
    db.exec(nested ? 'SAVEPOINT '+savepoint : 'BEGIN IMMEDIATE')
    try {
      const current = tablePresent(db) ? readOne(db, axis) : absent(axis)
      if (hypothesis && (current.source === 'declared' || current.source === 'corrected')) {
        finish()
        return { applied: false, axis: current, reason: 'human_value_preserved' }
      }
      if (current.revision !== input.expectedRevision) {
        throw new PersonalProfileError('revision_conflict', 409, current)
      }
      const source = hypothesis ? 'inferred'
        : action === 'declare' && current.source !== 'corrected' ? 'declared' : 'corrected'
      const replacing = action === 'refute'
      const text = replacing ? null : own(input,'text') ? input.text : current.text
      const textSource = text === null ? null : own(input,'text') ? source : current.textSource
      const rating = replacing ? null : own(input,'rating') ? input.rating : current.rating
      const ratingSource = rating === null ? null : own(input,'rating') ? source : current.ratingSource
      const evidence = replacing ? [] : own(input,'evidence') ? input.evidence : current.evidence
      const evidenceSource = evidence.length === 0 ? null : own(input,'evidence') ? source : current.evidenceSource
      const weeklyTaskAction = replacing ? null
        : own(input,'weeklyTaskAction') ? input.weeklyTaskAction : current.weeklyTaskAction ?? null
      const weeklyTaskActionSource = weeklyTaskAction === null ? null
        : own(input,'weeklyTaskAction') ? source : current.weeklyTaskActionSource
      const updatedAt = now().toISOString()
      const revision = current.revision + 1
      migrate(db)
      db.prepare(`INSERT INTO personal_profile_revisions
        (axis, revision, source, action, text, text_source, rating, rating_source, evidence_json, evidence_source, updated_at,
         weekly_task_action, weekly_task_action_source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        axis.id, revision, source, action, text, textSource, rating, ratingSource, JSON.stringify(evidence), evidenceSource, updatedAt,
        weeklyTaskAction, weeklyTaskActionSource,
      )
      const next = readOne(db, axis)
      finish()
      return { applied: true, axis: next }
    } catch (error) {
      db.exec(nested ? 'ROLLBACK TO '+savepoint+'; RELEASE '+savepoint : 'ROLLBACK')
      throw error
    }
  }
  if (!connection) return withDatabase(dbPath, false, apply)
  // Only internal participants inside the canonical application's write
  // transaction may compose a profile revision with another persisted effect.
  if (!connection.isTransaction) throw new TypeError('profile_transaction_required')
  return apply(connection)
}

export const updatePersonalProfile = options => appendChange(options, false)

// Internal and deliberate. There is no scheduled ingestion or HTTP inference endpoint.
export const recordHypothesis = options => appendChange(options, true)

export function readMentorProfileSignals({ dbPath, axes } = {}) {
  if (!Array.isArray(axes) || axes.length === 0 || axes.length > 3 ||
      new Set(axes).size !== axes.length || axes.some(axis => !catalog.has(axis))) fail('invalid_mentor_axes')
  return withDatabase(dbPath, true, db => snapshot(db, () => {
    if (!tablePresent(db)) return []
    // Only projections, including SQL selection. Do not load text, raw evidence, rating,
    // history, or V49/memory data before serializing this purpose-limited view.
    const select = db.prepare(`SELECT source,
      (text IS NOT NULL AND text_source IN ('declared','corrected')) AS has_text,
      (rating IS NOT NULL AND rating_source IN ('declared','corrected')) AS has_rating,
      CASE WHEN evidence_source IN ('declared','corrected') THEN json_array_length(evidence_json) ELSE 0 END AS evidence_count
      FROM personal_profile_revisions
      WHERE axis = ? ORDER BY revision DESC LIMIT 1`)
    return axes.flatMap(axis => {
      const row = select.get(axis)
      if (!row || !['declared','corrected'].includes(row.source) ||
          !(row.has_text || row.has_rating || row.evidence_count)) return []
      return [{ axis, source: row.source, coverage: {
        evidenceCount: row.evidence_count, hasEvidence: row.evidence_count > 0,
      }, explicitRatingPresent: Boolean(row.has_rating) }]
    })
  }))
}

export function readWeeklyMentorDecision({ dbPath, connection } = {}) {
  const read = db => {
    if (!tablePresent(db)) return {revision:0,choice:null,source:null}
    const columns = weeklyActionColumns(db)
    const fields = columns.has('weekly_task_action') && columns.has('weekly_task_action_source') ?
      ', weekly_task_action AS value, weekly_task_action_source AS source' : ''
    // Use only the active revision, never a historical non-null value, prose,
    // rating or list of evidence. Supports the pre-option schema without migration.
    const row = db.prepare("SELECT revision"+fields+
      " FROM personal_profile_revisions WHERE axis = 'decision' ORDER BY revision DESC LIMIT 1").get()
    const known = weeklyTaskActions.has(row?.value) && ['declared','corrected'].includes(row?.source)
    return {revision:row?.revision??0,choice:known?row.value:null,source:known?row.source:null}
  }
  return connection ? read(connection) : withDatabase(dbPath, true, db => snapshot(db, () => read(db)))
}

export function readWeeklyMentorPreferences(options) {
  const {revision,choice,source}=readWeeklyMentorDecision(options)
  return choice===null?[]:[{id:'profile:decision:weekly_task_action:v'+revision,source,kind:'weekly_task_action',value:choice}]
}
