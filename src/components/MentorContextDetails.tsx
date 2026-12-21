import type { MentorAnalysis, MentorContextState, MentorReferenceKind } from '../appTypes'

const labels = new Map<MentorReferenceKind, { label: string; href?: string }>([
  ['profile', { label: 'Personalidade', href: '/config/personalidade' }],
  ['memory', { label: 'Memória', href: '/config/memoria' }],
  ['archive_memory', { label: 'Memória importada', href: '/config/memoria' }],
  ['counselor', { label: 'Conselheiro' }],
  ['pyxis_completions', { label: 'Conclusões no Pyxis' }],
  ['pyxis_goal_links', { label: 'Vínculos com objetivos do Pyxis' }],
  ['focus', { label: 'Focus Blocker' }],
  ['work_timer', { label: 'Work Timer' }],
])
const stageLabels = { local_selection: 'Seleção local', local_render: 'Composição local' }
const contextKinds = [
  ['profile', 'profile'], ['memory', 'memory'], ['archiveMemory', 'archive_memory'], ['counselor', 'counselor'],
] as const
const states = new Map<MentorContextState, string>([
  ['unavailable', 'Indisponível no turno'],
  ['not_relevant', 'Nada relevante encontrado'],
  ['not_used', 'Disponível, mas não usada neste turno'],
  ['used', 'Sem referência específica registrada'],
])

export function MentorContextDetails({ analysis }: { analysis: MentorAnalysis }) {
  const references = (analysis.used ?? []).filter(ref =>
    labels.has(ref.kind) && (ref.stage === 'local_selection' || ref.stage === 'local_render')
  )
  const counter = new Map<string, { kind: MentorReferenceKind; stage: 'local_selection' | 'local_render'; count: number }>()
  const seen = new Set<string>()
  references.forEach(ref => {
    const key = ref.kind + ':' + ref.stage
    const identity = key + ':' + ref.id
    if (seen.has(identity)) return
    seen.add(identity)
    counter.set(key, { kind: ref.kind, stage: ref.stage, count: (counter.get(key)?.count ?? 0) + 1 })
  })
  const actual = [...counter.values()]
  const remainder = contextKinds.flatMap(([field, kind]) => {
    const state = analysis.context?.[field]
    if (!state || actual.some(ref => ref.kind === kind)) return []
    const label = labels.get(kind)?.label, description = states.get(state)
    return label && description ? [{ field, label, description }] : []
  })
  if (actual.length === 0 && remainder.length === 0 && !analysis.context) return null

  return (
    <section className="mentor-context" aria-label="Fontes usadas neste turno">
      <h4>Fontes usadas neste turno</h4>
      {actual.length > 0 ? (
        <ul>{actual.map(ref => {
          const source = labels.get(ref.kind)!
          return (
            <li key={ref.kind + ref.stage}>
              {source.href ? <a href={source.href}>{source.label}</a> : <strong>{source.label}</strong>}
              {' · ' + stageLabels[ref.stage] + (ref.count > 1 ? ' · ' + ref.count + ' referências' : '')}
              {ref.kind === 'counselor' && analysis.counselorCitation?.title && (
                <small>Referência: {analysis.counselorCitation.title}{analysis.counselorCitation.locator ? ' · ' + analysis.counselorCitation.locator : ''}</small>
              )}
            </li>
          )
        })}</ul>
      ) : <p>Nenhuma fonte específica foi registrada como usada.</p>}
      {remainder.length > 0 && (
        <details>
          <summary>Disponibilidade das outras fontes</summary>
          <ul>{remainder.map(item => <li key={item.field}><strong>{item.label}</strong>{' · ' + item.description}</li>)}</ul>
        </details>
      )}
    </section>
  )
}
