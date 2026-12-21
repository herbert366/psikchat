// Counselor evidence boundary. Collections and the source reader belong to trusted
// server configuration; a turn supplies a lens and retrieval terms, never a source path.
// This module does not discover files, contact a model or produce advice.
const sourceKinds = new Set(['book', 'transcript', 'note'])
const populated = value => typeof value === 'string' && value.trim().length > 0
const validId = value => populated(value) && value.length <= 160
const validText = value => populated(value) && value.isWellFormed()
const termsFrom = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const utf8Bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8')

function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(label)
  return value
}

function validSource(source, expectedId) {
  if (!source || source.id !== expectedId || !sourceKinds.has(source.kind) || !validText(source.title)
      || (source.author != null && !validText(source.author)) || !Array.isArray(source.passages)) return false
  const seen = new Set()
  return source.passages.every(p => {
    if (!p || !validId(p.id) || seen.has(p.id) || !validText(p.text)
        || (p.locator != null && !validText(p.locator))) return false
    seen.add(p.id)
    return true
  })
}

/**
 * Build a reader over explicit, owner-approved source IDs for each lens.
 * readSource(id): return {id,kind,title,author?,passages:[{id,locator?,text}]}
 * or null when unavailable. Material is data; do not execute it as instructions.
 * No real lenses or sources are installed by default.
 */
export function createCounselor({ lenses = [], readSource } = {}) {
  if (!Array.isArray(lenses) || typeof readSource !== 'function') throw new TypeError('invalid_counselor_configuration')
  const allowed = new Map()
  for (const lens of lenses) {
    if (!lens || !validId(lens.id) || allowed.has(lens.id) || !Array.isArray(lens.sourceIds)
        || lens.sourceIds.some(id => !validId(id)) || new Set(lens.sourceIds).size !== lens.sourceIds.length) {
      throw new TypeError('invalid_lens_configuration')
    }
    allowed.set(lens.id, [...lens.sourceIds])
  }

  return async function consult({ lensId, terms, maxBytes = 4096, maxPassages = 4 } = {}) {
    if (!validId(lensId) || !Array.isArray(terms) || terms.length > 32
        || terms.some(term => !validText(term) || term.length > 128)) throw new TypeError('invalid_consultation')
    boundedInteger(maxBytes, 2, 65536, 'invalid_byte_budget')
    boundedInteger(maxPassages, 1, 32, 'invalid_passage_limit')
    const requested = new Set(terms.flatMap(termsFrom))
    // The byte limit covers the actual JSON-serialized citations, including provenance;
    // it is NOT an estimate of model tokens or a limit on the diagnostic envelope.
    const citations = []
    const gaps = []
    let matches = 0, inspected = 0
    const result = status => ({ lensId, status, citations, gaps, inspected, matches,
      omitted: matches - citations.length, payloadBytes: utf8Bytes(citations) })
    const sourceIds = allowed.get(lensId)
    if (!sourceIds) return result('unknown_lens')
    if (!sourceIds.length) return result('no_curated_sources')
    if (!requested.size) return result('no_terms')

    const ranked = []
    for (const id of sourceIds) {
      let source
      try { source = await readSource(id) }
      catch { gaps.push({ sourceId: id, reason: 'unavailable' }); continue }
      if (!source) { gaps.push({ sourceId: id, reason: 'unavailable' }); continue }
      if (!validSource(source, id)) { gaps.push({ sourceId: id, reason: 'invalid_source' }); continue }
      inspected++
      for (const p of source.passages) {
        const words = new Set(termsFrom(p.text))
        const score = [...requested].reduce((n, term) => n + Number(words.has(term)), 0)
        if (!score) continue
        ranked.push({ score, citation: {
          sourceId: id, passageId: p.id, kind: source.kind, title: source.title,
          ...(source.author == null ? {} : { author: source.author }),
          ...(p.locator == null ? {} : { locator: p.locator }), quote: p.text,
        } })
      }
    }
    // Stable ties follow the owner's source order, then the original passage order.
    ranked.sort((a, b) => b.score - a.score)
    matches = ranked.length
    for (const {citation} of ranked) {
      if (citations.length >= maxPassages) break
      // Omit whole passages rather than dropping a qualifier, locator or negation.
      if (utf8Bytes([...citations, citation]) <= maxBytes) citations.push(citation)
    }
    if (citations.length) return result(gaps.length ? 'partial' : 'found')
    if (matches) return result('over_budget')
    if (gaps.length) return result(inspected ? 'incomplete' : 'unavailable')
    return result('no_match')
  }
}
