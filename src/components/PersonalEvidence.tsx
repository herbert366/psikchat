import { useEffect, useState } from 'react'
import type { PersonalAxis, PersonalEvidence, PersonalObservation as Observation } from '../appTypes'

type Loader = (signal?: AbortSignal) => Promise<{ evidence: PersonalEvidence }>

const categories = [
  ['earnMs', 'Categoria que gera crédito'],
  ['neutralMs', 'Categoria neutra'],
  ['spendMs', 'Categoria que usa crédito'],
  ['unclassifiedMs', 'Sem categoria'],
] as const
const formatter = new Intl.NumberFormat('pt-BR')
function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}
function duration(seconds: number | null): string {
  if (seconds === null) return 'Sem registro'
  if (seconds > 0 && seconds < 1) return 'Menos de 1 s'
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds / 60) % 60
  const s = Math.floor(seconds) % 60
  return [h && h + ' h', m && m + ' min', (s || !h && !m) && s + ' s'].filter(value => value !== false && value !== 0).join(' ')
}

function displayDate(value: string, exclusiveEnd = false) {
  const date = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(value)
  if (!date) return null
  if (!exclusiveEnd) return [date[3], date[2], date[1]].join('/')
  const previous = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]) - 1))
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'UTC', dateStyle: 'short' }).format(previous)
}

function sourceLink(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.origin === 'http://pyxis.localhost' && !parsed.username && !parsed.password ? parsed.href : null
  } catch { return null }
}

function Focus({ observation }: { observation: Observation }) {
  const values = categories.map(([key, label]) => ({ label, value: count(observation.facts[key]) }))
  const max = Math.max(0, ...values.map(({ value }) => value ?? 0))
  if (observation.status === 'unavailable' || observation.status === 'no_observed_activity' || !values.some(({ value }) => value !== null)) {
    return <p>{observation.status === 'no_observed_activity' ? 'Nenhuma atividade observada neste recorte.' : 'Sem dados para mostrar a distribuição de tempo.'}</p>
  }
  return <figure className="personal-evidence-chart">
    <figcaption>Tempo observado por categoria · duração</figcaption>
    <dl>{values.map(({ label, value }) => <div key={label}>
      <dt>{label}</dt><dd>{duration(value === null ? null : value / 1000)}</dd>
      {value !== null && max > 0 && <meter aria-hidden="true" min={0} max={max} value={value}/>}
    </div>)}</dl>
  </figure>
}

function Goals({ observation }: { observation: Observation }) {
  const n = count(observation.facts.goalCount)
  const linked = count(observation.facts.linkedCompletions)
  const excluded = count(observation.facts.excludedLaterGoalChange)
  if (observation.status === 'unavailable' || (n === null && linked === null)) return <p>Sem dados de vínculos neste recorte.</p>
  const list = Array.isArray(observation.facts.goals) ? observation.facts.goals.flatMap(value => {
    if (!value || typeof value.label !== 'string') return []
    return [{ label: value.label, tasks: count(value.linkedTasks), completions: count(value.linkedCompletions) }]
  }) : []
  return <>
    <dl className="personal-evidence-stats">
      <div><dt>Objetivos no recorte de vínculos</dt><dd>{n === null ? 'Sem registro' : formatter.format(n)}</dd></div>
      <div><dt>Conclusões com vínculo reconhecido</dt><dd>{linked === null ? 'Sem registro' : formatter.format(linked)}</dd></div>
      {excluded !== null && excluded > 0 && <div><dt>Conclusões excluídas por mudança posterior de objetivo</dt><dd>{formatter.format(excluded)}</dd></div>}
    </dl>
    {list.length > 0 && <ul>{list.map(({ label, tasks, completions }, i) => <li key={i}><strong>{label}</strong> — {tasks === null ? 'Tarefas vinculadas sem registro' : formatter.format(tasks) + ' tarefas vinculadas'}; {completions === null ? 'conclusões sem registro' : formatter.format(completions) + ' conclusões reconhecidas'}</li>)}</ul>}
    <p>Vínculo atual não mede o avanço de um objetivo. A ausência de vínculo não prova falta de avanço.</p>
  </>
}

function vaultLink(value: unknown) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    const keys = [...url.searchParams.keys()]
    if (url.protocol === 'obsidian:' && url.hostname === 'open' && !url.port &&
      !url.username && !url.password && !url.pathname && !url.hash &&
      keys.length === 2 && url.searchParams.get('vault') && url.searchParams.get('file')) return url.href
  } catch { /* Missing or invalid desktop link: keep the title as text. */ }
  return null
}

function VaultNotes({ observation }: { observation: Observation }) {
  if (observation.status === 'unavailable') return <p>Mind Vault indisponível para este período.</p>
  const { facts } = observation
  const created = count(facts.createdCount)
  const modified = count(facts.modifiedCount)
  const notes = Array.isArray(facts.notes) ? facts.notes : []
  const themes = Array.isArray(facts.themes) ? facts.themes : []
  return <>
    <dl className="personal-evidence-stats">
      <div><dt>Criadas no período</dt><dd>{created === null ? 'Sem registro' : formatter.format(created)}</dd></div>
      <div><dt>Modificadas no período</dt><dd>{modified === null ? 'Sem registro' : formatter.format(modified)}</dd></div>
    </dl>
    {observation.status === 'partial' && <p>O inventário da Vault está parcial.</p>}
    {created === 0 && modified === 0 && <p>Nenhuma nota criada ou modificada neste recorte.</p>}
    {notes.length > 0 && <details>
      <summary>Ver notas observadas</summary>
      {themes.length > 0 && <p><strong>Temas pelas tags:</strong> {themes.map(theme => theme.label).join(' · ')}.</p>}
      <ul>{notes.map((note, index) => {
        const href = vaultLink(note.url)
        const date = typeof note.date === 'string' ? displayDate(note.date) : null
        return <li key={index}>
          {href ? <a href={href}>{note.title}</a> : <strong>{note.title}</strong>}
          {' · '}{note.created ? 'Criada no recorte' : 'Modificada no recorte'}{date ? ' · Data na nota: ' + date : ''}
          {note.description && <p>{note.description}</p>}
        </li>
      })}</ul>
      <p>Até 12 notas do período. Pode haver sobreposição entre criadas e modificadas. Exibimos títulos e metadados registrados, sem deduzir traços de personalidade.</p>
    </details>}
  </>
}

export function PersonalEvidencePanel({ axes, load }: { axes: PersonalAxis[]; load?: Loader }) {
  const [result, setResult] = useState<PersonalEvidence>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!load) return
    const controller = new AbortController()
    void load(controller.signal).then(value => {
      if (controller.signal.aborted) return
      if (!value.evidence || !Array.isArray(value.evidence.observations)) throw new Error('Invalid observations')
      setResult(value.evidence)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [load])
  const declared = axes.filter(axis => axis.source === 'declared' || axis.source === 'corrected')
  const hypotheses = axes.filter(axis => axis.source === 'inferred' && axis.text)
  const windowStart = result?.window && displayDate(result.window.from)
  const windowEnd = result?.window && displayDate(result.window.to, true)
  const focus = result?.observations.find(item => item.id === 'focus_categories')
  const timer = result?.observations.find(item => item.id === 'work_timer_closed')
  const vault = result?.observations.find(item => item.id === 'vault_notes')
  const goals = result?.observations.find(item => item.id === 'pyxis_goal_links')
  return <div className="personal-evidence">
    <section aria-labelledby="personal-said">
      <h3 id="personal-said">Você disse</h3>
      {declared.length ? <ul>{declared.map(axis => <li key={axis.id}><strong>{axis.label}:</strong> {axis.text ?? (axis.weeklyTaskAction ? 'Preferência registrada no eixo.' : axis.source === 'corrected' ? 'Registro corrigido, sem descrição.' : 'Sem descrição registrada.')}</li>)}</ul> : <p>Nenhuma descrição declarada ou corrigida por você.</p>}
    </section>
    <section aria-labelledby="personal-observed">
      <h3 id="personal-observed" tabIndex={-1}>Foi observado</h3>
      <p>{windowStart && windowEnd ? <>Período semanal: <strong>{windowStart} a {windowEnd}</strong>{result?.status === 'previous' ? ' · relatório anterior' : result?.status === 'partial' ? ' · cobertura parcial' : ''}.</> : 'Sem período semanal disponível.'} Os registros descrevem atividade, não dão notas de personalidade.</p>
      {!result ? <p role="status">{failed || !load ? 'Observações indisponíveis. O perfil continua editável.' : 'Carregando observações…'}</p> : !focus && !timer && !goals && !vault ? <p>Nenhuma observação disponível para este recorte.</p> : (
        <div className="personal-evidence-observations">
          {vault && <div><h4>Mind Vault</h4><VaultNotes observation={vault}/></div>}
          {focus && <div><h4>Focus Blocker</h4>{focus.status === 'partial' && <p>Cobertura parcial.</p>}<Focus observation={focus}/></div>}
          {timer && <div><h4>Work Timer</h4>{timer.status === 'partial' && <p>Cobertura parcial.</p>}<p>{timer.status === 'no_confirmed_intervals' ? 'Nenhum intervalo confirmado.' : timer.status === 'unavailable' ? 'Tempo de trabalho indisponível.' : 'Tempo confirmado: ' + duration(count(timer.facts.confirmedSeconds)) + '.'} O timer e o Focus Blocker podem cobrir o mesmo tempo.</p></div>}
          {goals && <div><h4>Pyxis</h4><p>{goals.status === 'partial' ? 'Cobertura parcial. ' : ''}{goals.period === 'current_links' ? 'Vínculos atuais, consultados separadamente da semana.' : 'Vínculos registrados no período semanal.'}</p><Goals observation={goals}/>
            {Array.isArray(goals.links) && goals.links.flatMap((link, i) => { const href = sourceLink(link.url); return href ? [<a key={i} href={href}>{link.label}</a>] : [] })}
          </div>}
        </div>
      )}
    </section>
    <section aria-labelledby="personal-hypotheses">
      <h3 id="personal-hypotheses">Hipóteses a conferir</h3>
      <p>São interpretações que você pode corrigir ou refutar no eixo correspondente.</p>
      {hypotheses.length ? <ul>{hypotheses.map(axis => <li key={axis.id}><strong>{axis.label}:</strong> {axis.text}</li>)}</ul> : <p>Nenhuma hipótese ativa.</p>}
    </section>
  </div>
}
