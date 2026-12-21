// Pure policy over the current profile snapshot. The caller classifies the task
// and supplies an authenticated explicit correction; no free-text classifier,
// inference call, implicit persistence, or second store belongs in this module.

const asserted = new Set(['declared', 'corrected'])
const attributable = new Set([...asserted, 'inferred', 'observed'])
const purposes = new Set(['advice', 'recall', 'observation'])
const usefulness = new Set(['none', 'conditional', 'direct'])
const identity = value => typeof value === 'string' && value.length <= 256 &&
  value.length > 0 && value === value.trim() && value.isWellFormed() && !value.includes('\0')
const claim = value => typeof value === 'string' && value.length <= 1600 &&
  value.trim().length > 0 && value.isWellFormed() && !value.includes('\0')
const sameField = (a, b) => a.scope === b.scope && a.field === b.field
const fieldValid = value => value && identity(value.scope) && identity(value.field)
const active = entry => entry?.active !== false && attributable.has(entry?.kind) &&
  identity(entry.id) && fieldValid(entry) && claim(entry.claim)
const fieldKey = value => JSON.stringify([value.scope, value.field])
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0

export function summarizeMentorEvidence(evidence, field) {
  const rows = evidence.filter(entry => active(entry) && sameField(entry, field))
  const superseded = new Set(rows.filter(row => row.kind === 'corrected' && Array.isArray(row.supersedes))
    .flatMap(row => row.supersedes.filter(identity).filter(id => id !== row.id)))
  const current = rows.filter(row => row.kind === 'observed' || !superseded.has(row.id))
  const origins = new Set()
  const confirmed = new Set()
  const observedIds = new Map()
  for (const row of current) {
    // Repeated copies count once by origin, including repeated observations.
    // Distinct explicit claims from one origin still conflict: never pick arbitrarily.
    const origin = identity(row.sourceKey) ? 'source:' + row.sourceKey : 'row:' + row.id
    origins.add(origin)
    if (asserted.has(row.kind)) confirmed.add(row.claim)
    if (row.kind === 'observed') {
      const existing = observedIds.get(origin)
      if (existing === undefined || compare(row.id, existing) < 0) observedIds.set(origin, row.id)
    }
  }
  return {
    status: confirmed.size > 1 ? 'conflict' : confirmed.size === 1 ? 'confirmed' : 'unconfirmed',
    originCount: origins.size,
    observedIds: [...observedIds.values()].sort(compare),
  }
}

// materialRevision is the caller's stable ID for decision-relevant change, not
// the clock, request ID, cache generation, or a count of duplicate sources.
function validQuestion(candidate) {
  return fieldValid(candidate) && identity(candidate.materialRevision) &&
    usefulness.has(candidate.usefulWithoutAnswer) && typeof candidate.changesNextStep === 'boolean' &&
    Number.isSafeInteger(candidate.priority) && candidate.priority >= 0
}

export function selectMentorQuestion({ purpose, evidence = [], candidates = [], deferred = [] } = {}) {
  if (!purposes.has(purpose)) throw new TypeError('invalid_mentor_question_purpose')
  const silent = (decision = 'no_question') => ({decision, asks:0, question:null, writesFact:false})
  if (purpose !== 'advice') return silent()
  if (!Array.isArray(candidates) || !Array.isArray(evidence) || !Array.isArray(deferred) ||
      candidates.some(candidate => !validQuestion(candidate))) {
    throw new TypeError('invalid_mentor_question_inputs')
  }
  let conditional = false
  let skipped = false
  const eligible = []
  for (const candidate of candidates) {
    if (!candidate.changesNextStep || candidate.usefulWithoutAnswer === 'direct') continue
    const summary = summarizeMentorEvidence(evidence, candidate)
    if (summary.status === 'confirmed') continue
    if (candidate.usefulWithoutAnswer === 'conditional') { conditional = true; continue }
    if (deferred.some(entry => fieldValid(entry) && sameField(entry, candidate) &&
      entry.materialRevision === candidate.materialRevision)) { skipped = true; continue }
    eligible.push({...candidate, reason:summary.status === 'conflict' ? 'conflict' : 'missing_confirmation'})
  }
  // Any helpful conditional answer takes precedence over asking for a prerequisite.
  if (conditional) return silent('conditional')
  eligible.sort((a,b) => b.priority - a.priority || compare(fieldKey(a),fieldKey(b)) ||
    compare(a.materialRevision,b.materialRevision))
  if (!eligible.length) return silent(skipped ? 'skipped' : 'no_question')
  const {scope,field,materialRevision,reason} = eligible[0]
  return {decision:'ask',asks:1,question:{scope,field,materialRevision,reason,canSkip:true},writesFact:false}
}

export function deferMentorQuestion(question) {
  if (!fieldValid(question) || !identity(question.materialRevision) || question.canSkip !== true) {
    throw new TypeError('invalid_mentor_question_deferral')
  }
  const {scope,field,materialRevision} = question
  return {scope,field,materialRevision}
}

export function planExplicitMentorCorrection({ evidence = [], correction } = {}) {
  const denied = reason => ({decision:'no_question',asks:0,writesFact:false,reason})
  // This discriminator must come from an explicitly confirmed correction
  // from a trusted caller; facts proposed by the model are not corrections.
  if (!fieldValid(correction) || correction.kind !== 'corrected' ||
      !claim(correction.claim) || !identity(correction.targetId) ||
      !identity(correction.id) || !identity(correction.sourceKey) ||
      !Number.isSafeInteger(correction.expectedRevision) || correction.expectedRevision < 1 ||
      correction.id === correction.targetId) return denied('unconfirmed_correction')
  const targets = evidence.filter(row => active(row) && row.id === correction.targetId)
  if (targets.length !== 1 || !sameField(targets[0], correction) || targets[0].kind === 'observed') {
    return denied('correction_target_mismatch')
  }
  const updated = evidence.find(row => active(row) && sameField(row, correction) &&
    row.kind === 'corrected' && Array.isArray(row.supersedes) && row.supersedes.includes(correction.targetId))
  if (updated || targets[0].revision !== correction.expectedRevision ||
      evidence.some(row => row?.id === correction.id)) return denied('correction_revision_conflict')
  const {id,scope,field,claim:text,sourceKey,expectedRevision,targetId} = correction
  return {decision:'apply_correction',asks:0,writesFact:true,expectedRevision,
    // Caller applies the plan with the canonical storage write gate and CAS.
    // Only the exact prior claim is superseded; independent fields are retained.
    entry:{id,scope,field,kind:'corrected',claim:text,sourceKey,supersedes:[targetId]},
  }
}
