// OpenRouter supplies the charged USD amount; never derive it from price lists.
const FIELDS = ['inputTokens', 'outputTokens', 'costUsd']
const numeric = (v, integer = false) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && (!integer || Number.isSafeInteger(v)) ? v : null

export function usageRecord(stage, value) {
  return {
    stage,
    inputTokens: numeric(value?.prompt_tokens, true),
    outputTokens: stage === 'embedding' ? 0 : numeric(value?.completion_tokens, true),
    costUsd: numeric(value?.cost),
  }
}

function sum(rows, field) {
  if (rows.some(row => row[field] === null)) return null
  if (field === 'costUsd') return rows.reduce((total, row) => total + Math.round(row[field] * 1e12), 0) / 1e12
  return rows.reduce((total, row) => total + row[field], 0)
}

export function summarizeUsage(rows) {
  if (!rows.length) return undefined
  const totals = list => Object.fromEntries(FIELDS.map(field => [field, sum(list, field)]))
  return {
    ...totals(rows),
    byStage: Object.fromEntries([...new Set(rows.map(row => row.stage))]
      .map(stage => [stage, totals(rows.filter(row => row.stage === stage))])),
  }
}
