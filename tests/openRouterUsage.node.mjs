import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntimeDatabase } from '../server/runtimeDatabase.mjs'
import { ACTIVE_TEXT_MODEL } from '../server/modelPolicy.mjs'
import { summarizeUsage, usageRecord } from '../server/openRouterUsage.mjs'

test('bills only reported cost, retains real zero and unaudited totals stay null', () => {
  const rows = [
    usageRecord('memory', { prompt_tokens: 10, completion_tokens: 2, cost: 0 }),
    usageRecord('reply', { prompt_tokens: 20, completion_tokens: 7, cost: 0.00000123456 }),
    usageRecord('embedding', { prompt_tokens: 5, cost: 0.0000001 }),
  ]
  const usage = summarizeUsage(rows)
  assert.equal(usage.costUsd, 0.00000133456)
  assert.equal(usage.inputTokens, 35)
  assert.equal(usage.outputTokens, 9)
  assert.equal(usage.byStage.memory.costUsd, 0)
  assert.equal(usage.byStage.embedding.outputTokens, 0)
  const partial = summarizeUsage([...rows, usageRecord('memory', { cost: -0.02 })])
  assert.equal(partial.costUsd, null)
  assert.equal(partial.inputTokens, null)
  assert.equal(partial.outputTokens, null)
  assert.equal(partial.byStage.reply.costUsd, rows[1].costUsd)
  assert.equal(summarizeUsage([]), undefined)
})

test('enforces the reviewed model and route; turn-scoped usage survives SQLite reopen', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'PsykChat-usage-')), 'isolated.sqlite')
  const seen = []
  const fetchImpl = async (url, request) => {
    const body = JSON.parse(request.body)
    if (url.endsWith('/embeddings')) {
      seen.push('embedding')
      return Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 3, cost: 0.0000003 } })
    }
    assert.equal(body.model, ACTIVE_TEXT_MODEL.id)
    assert.deepEqual(body.provider.only, ['relace'])
    assert.equal(body.provider.zdr, true)
    assert.equal(body.provider.data_collection, 'deny')
    assert.equal(body.provider.allow_fallbacks, false)
    assert.equal(body.provider.max_price.request, 0)
    assert.equal(body.max_tokens, ACTIVE_TEXT_MODEL.maxTokens)
    const reply = body.messages[0].content.includes('As memorias sao contexto interno')
    seen.push(reply ? 'reply' : 'memory')
    return Response.json({
      choices: [{ message: { content: reply ? 'Resposta preservada, com acentua\u00e7\u00e3o.' : '[]' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, cost: reply ? 0.00008 : 0.00002 },
    })
  }
  const opt = { dbPath: file, apiKey: 'fixture-not-real', fetchImpl, baseUrl: 'https://no-network.invalid' }
  let db = createRuntimeDatabase(opt)
  try {
    await db.initialize()
    const [a, b] = await Promise.all([db.createChat(), db.createChat()])
    const res = await Promise.all([
      db.sendUserMessage(a.chat.id, 'Qual hor\u00e1rio voc\u00eas esperam?'),
      db.sendUserMessage(b.chat.id, 'Onde fica a se\u00e7\u00e3o de ajustes?'),
    ])
    const turns = seen.reduce((n, e) => n + Number(e === 'embedding'), 0)
    assert.equal(seen.filter(x => x === 'memory').length, 2)
    assert.equal(seen.filter(x => x === 'reply').length, 2)
    for (const { userMessage, assistantMessage } of res) {
      assert.equal(userMessage.usage, undefined)
      assert.equal(assistantMessage.usage.byStage.memory.costUsd, 0.00002)
      assert.equal(assistantMessage.usage.byStage.reply.costUsd, 0.00008)
      assert.equal(assistantMessage.usage.byStage.embedding.inputTokens, turns / 2 * 3)
      assert.equal(assistantMessage.usage.outputTokens, 10)
    }
    db.close()
    db = createRuntimeDatabase(opt)
    const saved = db.chats().find(c => c.id === a.chat.id).messages.at(-1)
    assert.equal(saved.text, 'Resposta preservada, com acentua\u00e7\u00e3o.')
    assert.deepEqual(saved.usage, res[0].assistantMessage.usage)
  } finally { db.close() }
})
