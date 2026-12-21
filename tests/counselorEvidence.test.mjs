import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCounselor } from '../server/counselorEvidence.mjs'

const book = { id: 'alpha', kind: 'book', title: 'Livro de exemplo', author: 'Autora A',
  passages: [{ id: 'p1', locator: 'Cap. 1', text: 'Planejar a revisão com café 🧭.' }] }
const video = { id: 'beta', kind: 'transcript', title: 'Vídeo de exemplo',
  passages: [{ id: 't1', locator: '00:42', text: 'Revisão em dupla.' }] }
const note = { id: 'gamma', kind: 'note', title: 'Ficha aprovada',
  passages: [{ id: 'n1', text: 'Revisão.' }] }
const entries = new Map([book, video, note].map(s => [s.id, s]))
const req = { lensId: 'one', terms: ['revisao'] }
const make = (ids = ['alpha'], read = vi.fn(async id => entries.get(id))) => ({
  read, consult: createCounselor({ lenses: [{ id: 'one', sourceIds: ids },
    { id: 'two', sourceIds: ['beta'] }, { id: 'empty', sourceIds: [] }], readSource: read }),
})
afterEach(() => vi.unstubAllGlobals())

describe('curated counselor evidence per lens', () => {
  it('only reads allowed IDs, even under a turn-level override; supports distinct lenses without a network call', async () => {
    const fetch = vi.fn(() => { throw new Error('unexpected inference/network') })
    vi.stubGlobal('fetch', fetch)
    const ids = ['alpha']
    const { read, consult } = make(ids)
    ids.push('beta')
    const a = await consult({ ...req, sourceIds: ['beta'], path: 'not-a-source' })
    expect(read.mock.calls).toEqual([['alpha']])
    expect(a.citations).toEqual([{ sourceId: 'alpha', passageId: 'p1', kind: 'book',
      title: book.title, author: book.author, locator: 'Cap. 1', quote: book.passages[0].text }])
    const b = await consult({ ...req, lensId: 'two' })
    expect(read.mock.calls).toEqual([['alpha'], ['beta']])
    expect(b.citations).toEqual([{ sourceId: 'beta', passageId: 't1', kind: 'transcript',
      title: video.title, locator: '00:42', quote: video.passages[0].text }])
    expect(fetch).not.toHaveBeenCalled()
  })
  it('does not open any source for unknown/empty collections or empty terms', async () => {
    const { read, consult } = make()
    for (const [query, expected] of [
      [{ ...req, lensId: 'unknown' }, 'unknown_lens'], [{ ...req, lensId: 'empty' }, 'no_curated_sources'],
      [{ ...req, terms: [] }, 'no_terms'], [{ ...req, terms: ['!?'] }, 'no_terms'],
    ]) {
      expect(await consult(query)).toMatchObject({ status: expected, citations: [], inspected: 0, payloadBytes: 2 })
    }
    expect(read).not.toHaveBeenCalled()
  })
  it('returns no fabricated citation when no passage matches or every source is missing', async () => {
    expect(await make().consult({ ...req, terms: ['zzz'] })).toMatchObject({ status: 'no_match', inspected: 1, citations: [] })
    const miss = await make(['absent']).consult(req)
    expect(miss).toMatchObject({ status: 'unavailable', citations: [], gaps: [{ sourceId: 'absent', reason: 'unavailable' }] })
    const failing = await make(['alpha'], vi.fn(async () => { throw new Error('sensitive-path') })).consult(req)
    expect(failing.status).toBe('unavailable')
    expect(JSON.stringify(failing)).not.toContain('sensitive-path')
  })
  it('rejects a reader returning the wrong source without disclosing its text', async () => {
    const read = vi.fn(async () => video)
    const invalid = await make(['alpha'], read).consult(req)
    expect(invalid).toMatchObject({ status: 'unavailable', citations: [], gaps: [{ sourceId: 'alpha', reason: 'invalid_source' }] })
    expect(JSON.stringify(invalid)).not.toContain(video.title)
  })
  it('keeps a partial result explicit; distinguishes inconclusive retrieval from no match', async () => {
    const { consult } = make(['gamma', 'absent'])
    const r = await consult(req)
    expect(r).toMatchObject({ status: 'partial', inspected: 1, matches: 1, omitted: 0,
      citations: [{ sourceId: 'gamma', passageId: 'n1', kind: 'note', quote: 'Revisão.' }] })
    expect(r.citations[0]).not.toHaveProperty('author')
    expect(r.citations[0]).not.toHaveProperty('locator')
    expect(await consult({ ...req, terms: ['zzz'] })).toMatchObject({ status: 'incomplete', citations: [] })
  })
  it('budgets the exact UTF-8 citations with provenance, never slices or changes a quote', async () => {
    const { consult } = make()
    const full = await consult(req)
    const bytes = new TextEncoder().encode(JSON.stringify(full.citations)).length
    expect(full.payloadBytes).toBe(bytes)
    expect(await consult({ ...req, maxBytes: bytes })).toEqual(full)
    expect(await consult({ ...req, maxBytes: bytes - 1 })).toMatchObject({ status: 'over_budget', citations: [], omitted: 1 })
    const small = await make(['gamma']).consult(req)
    const next = await make(['alpha', 'gamma']).consult({ ...req, maxBytes: small.payloadBytes })
    expect(next.citations).toEqual(small.citations)
    expect(next.omitted).toBe(1)
  })
  it('ranks distinct matching terms; ties preserve curatorial order, with a repeatable ceiling', async () => {
    const { consult } = make(['gamma', 'beta', 'alpha'])
    const limit = { ...req, terms: ['revisão', 'planejar'], maxPassages: 2 }
    const a = await consult(limit)
    expect(a.citations.map(c => c.sourceId)).toEqual(['alpha', 'gamma'])
    expect(a).toMatchObject({ status: 'found', inspected: 3, matches: 3, omitted: 1 })
    expect(await consult(limit)).toEqual(a)
  })
  it('rejects ambiguous/invalid configuration and bad budgets before touching sources', async () => {
    const { read, consult } = make()
    expect(() => make(['a', 'a'])).toThrow('invalid_lens_configuration')
    expect(() => createCounselor({ lenses: [], readSource: null })).toThrow('invalid_counselor_configuration')
    await expect(consult({ ...req, maxBytes: 1 })).rejects.toThrow('invalid_byte_budget')
    await expect(consult({ ...req, maxPassages: 1.5 })).rejects.toThrow('invalid_passage_limit')
    await expect(consult({ ...req, terms: [' '] })).rejects.toThrow('invalid_consultation')
    expect(read).not.toHaveBeenCalled()
  })
})
