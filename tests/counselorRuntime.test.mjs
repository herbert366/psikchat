// @vitest-environment node
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCounselor } from '../server/counselorEvidence.mjs'
import { createPsykChatRuntime } from '../server/runtimeHttp.mjs'

const closers = []
afterEach(async () => {
  while (closers.length) await closers.pop()()
})

async function createFixture(consultCounselor, collectAudit) {
  const dir = await mkdtemp(join(tmpdir(), 'psikchat-counselor-'))
  closers.push(() => rm(dir, { recursive: true, force: true }))
  const refuseInference = vi.fn(() => { throw new Error('unexpected_model_call') })
  const { server, runtimeDb } = await createPsykChatRuntime({ collectAudit, dbPath: join(dir, 'fixture.sqlite'), consultCounselor,
    llmClient: { embed: refuseInference, chat: refuseInference, chatStream: refuseInference } })
  closers.push(() => expect(refuseInference).not.toHaveBeenCalled())
  closers.push(() => runtimeDb.close())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  closers.push(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const base = 'http://127.0.0.1:' + server.address().port
  return { base, post: (body, headers = {}) => fetch(base + '/api/counselor/consult', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }) }
}

const input = { lensId: 'planning', terms: ['revisão'] }

describe('PsykChat counselor HTTP candidate', () => {
  it('serves Unicode citations with provenance in independent curated lenses through the real API', async () => {
    const quote = 'Revisão útil: café, e\u0301, 書 e 🧭.\n"Segunda linha"'
    const data = new Map([
      ['book', { id: 'book', kind: 'book', title: 'Livro aprovado A', author: 'Autora Á',
        passages: [{ id: 'p1', locator: 'Cap. 1', text: quote }] }],
      ['video', { id: 'video', kind: 'transcript', title: 'Transcrição aprovada B',
        passages: [{ id: 't1', locator: '00:43', text: 'Revisão em dupla.' }] }],
    ])
    const readSource = vi.fn(async id => data.get(id))
    const consultCounselor = createCounselor({ lenses: [
      { id: 'planning', sourceIds: ['book'] }, { id: 'feedback', sourceIds: ['video'] },
    ], readSource })
    const { post } = await createFixture(consultCounselor)
    const a = await post(input)
    expect(a.status).toBe(200)
    expect(a.headers.get('access-control-allow-origin')).toBeNull()
    expect(a.headers.get('cache-control')).toBe('no-store')
    const first = await a.json()
    expect(first).toMatchObject({ status: 'found', citations: [
      { sourceId: 'book', passageId: 'p1', kind: 'book', title: 'Livro aprovado A',
        author: 'Autora Á', locator: 'Cap. 1', quote },
    ] })
    expect(first.payloadBytes).toBe(Buffer.byteLength(JSON.stringify(first.citations)))
    const b = await post({ ...input, lensId: 'feedback' })
    expect(await b.json()).toMatchObject({ status: 'found', citations: [
      { sourceId: 'video', passageId: 't1', locator: '00:43', quote: 'Revisão em dupla.' },
    ] })
    const missing = await post({ ...input, lensId: 'missing' })
    expect(await missing.json()).toMatchObject({ status: 'unknown_lens', citations: [] })
    expect(readSource.mock.calls).toEqual([['book'], ['video']])
  })

  it('keeps the versioned weekly report and isolated counselor on the same runtime', async () => {
    const audit = vi.fn(async () => ({version:1, observation:{mode:'scheduled',checked_at:'2026-12-20T13:42:42Z'}}))
    const counsel = vi.fn(async () => ({status:'no_match',citations:[]}))
    const {base,post}=await createFixture(counsel,audit)
    const report=await fetch(base+'/api/auditor/semana')
    expect(report.status).toBe(200)
    expect(await report.json()).toEqual({version:1,observation:{mode:'scheduled',checked_at:'2026-12-20T13:42:42Z'}})
    expect((await post(input)).status).toBe(200)
    expect(audit).toHaveBeenCalledOnce()
    expect(counsel).toHaveBeenCalledExactlyOnceWith(input)
    expect((await fetch(base+'/api/auditor/semana',{headers:{'Sec-Fetch-Site':'cross-site'}})).status).toBe(403)
  })

  it('does not expose consultation or invent sources without owner configuration', async () => {
    const { base, post } = await createFixture()
    expect(await (await fetch(base + '/api/health')).json()).toEqual({ ok: true })
    expect((await post(input)).status).toBe(404)
  })

  it('rejects cross-origin, caller-supplied paths and oversize or malformed input without touching sources', async () => {
    const consult = vi.fn()
    const { base, post } = await createFixture(consult)
    expect((await post(input, { Origin: 'https://not-local.example' })).status).toBe(403)
    expect((await post(input, { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await post({ ...input, sourceIds: ['video'] })).status).toBe(400)
    expect((await post({ ...input, path: '../private' })).status).toBe(400)
    expect((await post({ ...input, terms: [' '] })).status).toBe(400)
    expect((await post({ ...input, terms: ['z'.repeat(25 * 1024)] })).status).toBe(413)
    expect((await fetch(base + '/api/counselor/consult')).status).toBe(405)
    const invalid = await fetch(base + '/api/counselor/consult', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: Buffer.from([0x22, 0xff, 0x22]),
    })
    expect(invalid.status).toBe(400)
    expect(consult).not.toHaveBeenCalled()
  })
})
