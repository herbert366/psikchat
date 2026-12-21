import type { TurnUsage, UsageAmounts } from '../appTypes'

const integer = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 })
const dollars = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 8 })
const stages = new Map([['reply', 'Resposta'], ['memory', 'Extração de memória'], ['embedding', 'Busca por similaridade']])

function validTokens(value: number | null): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function formatTokens(value: number | null) {
  return validTokens(value) ? integer.format(value) : 'Não informado'
}

function formatUsd(value: number | null) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 'Não informado'
  if (value > 0 && value < 0.00000001) return '< US$ 0,00000001'
  return 'US$ ' + dollars.format(value)
}

function UsageRow({ label, amounts }: { label: string; amounts: UsageAmounts }) {
  const { inputTokens, outputTokens, costUsd } = amounts
  const total = validTokens(inputTokens) && validTokens(outputTokens) ? inputTokens + outputTokens : null
  return (
    <div className="turn-usage-row">
      <dt>{label}</dt>
      <dd>
        <strong>{formatUsd(costUsd)}</strong>
        <small>{validTokens(total) ? `${formatTokens(total)} tokens` : 'Total de tokens não informado'}</small>
        <small>Entrada: {formatTokens(inputTokens)} · Saída: {formatTokens(outputTokens)}</small>
      </dd>
    </div>
  )
}

export function TurnUsageDetails({ usage }: { usage: TurnUsage }) {
  return (
    <section className="turn-usage" aria-label="Uso neste turno">
      <h3>Uso neste turno</h3>
      <dl>
        <UsageRow label="Total" amounts={usage} />
        {Object.entries(usage.byStage).map(([stage, amounts]) => (
          <UsageRow key={stage} label={stages.get(stage) ?? 'Outra etapa'} amounts={amounts} />
        ))}
      </dl>
      <small>Valores reportados pelo OpenRouter.</small>
    </section>
  )
}
