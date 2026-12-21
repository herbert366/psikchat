import type { WeeklyAuditEvidence } from '../appTypes'

const channelLabels = {
  verified_agent: 'Agente verificado', browser_channel: 'Navegador', unverified: 'Sem verificação',
} as const
const assignmentLabels = {
  dot_only: 'Dot', owner_only: 'Você', shared: 'Compartilhada', unassigned: 'Sem atribuição', unknown: 'Não informada',
} as const
const categoryLabels = { earn: 'Ganho', neutral: 'Neutro', spend: 'Gasto', unclassified: 'Sem categoria' } as const
const goalChanges = { created: 'Criado', updated: 'Atualizado', deleted: 'Removido' } as const

function formatCount(value: number | null | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : 'Não informado'
}
function countLabels<T extends string>(counts: Partial<Record<T, number | null>>, labels: Record<T, string>) {
  return (Object.keys(labels) as T[]).map(key => labels[key]+': '+formatCount(counts[key])).join(' · ')
}

function localLink(value: string | undefined, surface: 'pyxis' | 'vault') {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.username || url.password || url.hash) return null
    if (surface === 'pyxis' && url.origin === 'http://pyxis.localhost' && url.pathname === '/') {
      const screen = url.searchParams.get('tela')
      if ((screen === 'perfil' && url.searchParams.get('aba') === 'progresso') ||
          (screen === 'caixa' && /^[A-Za-z0-9-]{1,100}$/.test(url.searchParams.get('atividade') ?? ''))) return url.href
    }
    if (surface === 'vault' && url.protocol === 'obsidian:' && url.hostname === 'open' && !url.pathname &&
      url.searchParams.get('vault') && url.searchParams.get('file')) return url.href
  } catch { /* A malformed or foreign URL is shown as text only. */ }
  return null
}

function LocalEvidenceTitle({ title, value, surface }: { title: string; value?: string; surface: 'pyxis' | 'vault' }) {
  const link = localLink(value, surface)
  return link ? <a href={link}>{title}</a> : <>{title}</>
}

export function AuditEvidenceDepth({ report, formatDuration }: { report: WeeklyAuditEvidence; formatDuration: (seconds: number) => string }) {
  const focus = report.sources.focus.attention
  const knowledge = report.knowledge
  const done = knowledge?.completions
  const goals = knowledge?.goals
  const goalActivity = knowledge?.goalActivity
  const vault = knowledge?.vault
  const themes = vault?.themes
  const signals = focus?.status === 'observed' ? (focus.signals ?? [])
    .filter(item => item.kind !== 'idle' && Number.isFinite(item.duration_ms) && item.duration_ms > 0)
    .slice(0, 5) : []

  return (
    <div className="audit-evidence-depth">
      {focus && <details>
        <summary>Tempo observado no Focus Blocker</summary>
        {focus.status === 'partial' ? <p>Cobertura parcial: não há ranking confiável da semana.</p>
          : focus.status === 'unavailable' ? <p>Detalhamento indisponível.</p>
            : focus.status === 'no_observed_activity' ? <p>Nenhum período ativo foi confirmado.</p>
              : <>
                <p>Até 5 tempos dos registros ativos observados. O tempo ocioso não entra nesta lista.</p>
                {signals.length > 0 && <ol>{signals.map((item, index) => (
                  <li key={index}>
                    {item.kind === 'site' || item.kind === 'app' ? item.subject || (item.kind === 'site' ? 'Site sem domínio identificado' : 'App não identificado') : 'Atividade sem identificação'}
                    {' · '+(categoryLabels[item.category] ?? 'Sem categoria')+' · '+formatDuration(item.duration_ms/1000)}
                  </li>
                ))}</ol>}
              </>}
      </details>}
      {(done || goals?.linkedCompletions !== undefined || goalActivity) && <details>
        <summary>Conclusões e vínculos no Pyxis</summary>
        {done && <>
          <p><strong>Canal de registro:</strong> {countLabels(done.channels, channelLabels)}.</p>
          <p><strong>Atribuição atual:</strong> {countLabels(done.assignment, assignmentLabels)}. Atribuição não é autoria.</p>
          {(done.status === 'partial' || done.assignmentStatus === 'partial') && <p>Cobertura parcial dos registros.</p>}
          {done.items.length > 0 && <ul>{done.items.slice(0, 5).map((item, index) => (
            <li key={index}>
              <LocalEvidenceTitle title={item.title} value={item.url} surface="pyxis"/>
              {' · '+(item.channel ? channelLabels[item.channel] : 'Canal não informado')}
              {item.channel === 'verified_agent' && item.actorLabel ? ' ('+item.actorLabel+')' : ''}
              {' · Atribuição atual: '+(item.assignment ? assignmentLabels[item.assignment] : 'Não informada')}
            </li>
          ))}</ul>}
        </>}
        {goalActivity && <p><strong>Movimentos registrados:</strong> {countLabels(goalActivity, goalChanges)}.</p>}
        {goals && <div>
          <p><strong>Vínculos atuais:</strong> {formatCount(goals.linkedCompletions)} conclusão(ões) com vínculo atual. Isso não prova avanço no objetivo.
            {goals.status === 'partial' && ' Cobertura parcial.'}
          </p>
          {goals.items.length > 0 && <ul>{goals.items.slice(0,5).map((item,index) => (
            <li key={index}>{item.title} · {formatCount(item.linked)} tarefa(s) vinculada(s)
              {item.movements?.completed != null && ' · '+item.movements.completed+' conclusão(ões) no período'}
            </li>
          ))}</ul>}
          {localLink(goals.url, 'pyxis') && <LocalEvidenceTitle title="Abrir objetivos no Pyxis" value={goals.url} surface="pyxis"/>}
        </div>}
      </details>}
      {themes && <details>
        <summary>Temas explícitos da Vault</summary>
        <p>{themes.status === 'partial' ? 'Cobertura parcial. ' : ''}{formatCount(themes.taggedNotes)} nota(s) com tags · {formatCount(themes.descriptionCount)} com descrição registrada.</p>
        {themes.items.length > 0 && <ul>{themes.items.slice(0,5).map((item,index) => <li key={index}>{item.label} · {item.count} nota(s)</li>)}</ul>}
        {vault?.items.some(item => item.url) && <ul>{vault.items.filter(item => item.url).slice(0,3).map((item,index) => (
          <li key={index}><LocalEvidenceTitle title={item.title} value={item.url} surface="vault"/>{item.description ? ' · Descrição registrada' : ''}</li>
        ))}</ul>}
      </details>}
    </div>
  )
}
