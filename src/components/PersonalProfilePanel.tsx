import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { PersonalAxis, PersonalAxisEdit, PersonalProfile, WeeklyTaskAction } from '../appTypes'
import type { AppDataSource } from '../dataSource'
import { DesignModal } from './PsykChatDesign'
import { PersonalEvidencePanel } from './PersonalEvidence'
import { PersonalRadar } from './PersonalRadar'
import type { RadarMode } from './PersonalRadar'

const sources = {
  no_data: 'Ainda sem registro',
  declared: 'O que você disse',
  inferred: 'Hipótese do Mentor',
  corrected: 'Corrigido por você',
} as const

const weeklyChoices = {
  define_done: "Decidir o menor resultado para fechar",
  protect_or_reschedule: "Proteger ou remarcar a entrega",
} as const

function explicitWeeklyChoice(axis: PersonalAxis): WeeklyTaskAction | '' {
  if (axis.id !== 'decision' || (axis.weeklyTaskActionSource !== 'declared' && axis.weeklyTaskActionSource !== 'corrected')) return ''
  const choice = axis.weeklyTaskAction
  return choice === 'define_done' || choice === 'protect_or_reschedule' ? choice : ''
}

const number = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 })
type Editing = { axis: PersonalAxis; mode: 'edit' | 'refute' | 'sources' }
type ProfileDataSource = Pick<AppDataSource, 'loadPersonalProfile' | 'loadPersonalEvidence' | 'updatePersonalAxis'>

function Rating({ axis }: { axis: PersonalAxis }) {
  return axis.rating !== null && (axis.ratingSource === 'declared' || axis.ratingSource === 'corrected')
    ? <>{number.format(axis.rating)} / 10</>
    : <>Sem nota</>
}

function ProfileAxisDialog({ action, close, update, onChange }: {
  action: Editing
  close: () => void
  update?: ProfileDataSource['updatePersonalAxis']
  onChange: (axis: PersonalAxis, message?: string) => void
}) {
  const [description, setDescription] = useState(action.axis.text ?? '')
  const [rating, setRating] = useState(action.axis.rating === null ? '' : String(action.axis.rating))
  const [weeklyChoice, setWeeklyChoice] = useState<WeeklyTaskAction | ''>(explicitWeeklyChoice(action.axis))
  const [expectedRevision, setExpectedRevision] = useState(action.axis.revision)
  const [conflict, setConflict] = useState<PersonalAxis | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const { axis, mode } = action

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!update || saving || conflict) return
    const text = description.trim() || null
    const score = rating === '' ? null : Number(rating)
    if (score !== null && (!Number.isFinite(score) || score < 0 || score > 10)) {
      setError('A nota deve estar entre 0 e 10.')
      return
    }
    const change: PersonalAxisEdit = {
      axis: axis.id, expectedRevision,
      action: mode === 'refute' ? 'refute' : axis.source === 'no_data' && expectedRevision === 0 ? 'declare' : 'correct',
    }
    if (mode === 'edit') {
      if (text !== axis.text) change.text = text
      if (score !== axis.rating) change.rating = score
      if (axis.id === 'decision' && weeklyChoice !== explicitWeeklyChoice(axis)) change.weeklyTaskAction = weeklyChoice || null
      if (!('text' in change) && !('rating' in change) && !('weeklyTaskAction' in change)) {
        setError('Altere pelo menos um campo antes de salvar.')
        return
      }
    }
    setSaving(true)
    setError('')
    try {
      const result = await update(change)
      if (result.conflict) {
        setConflict(result.axis)
        onChange(result.axis)
        return
      }
      onChange(result.axis, mode === 'refute' ? 'Registro refutado.' : 'Personalidade atualizada.')
      close()
    } catch {
      setError('Não consegui confirmar a gravação. Confira a versão atual antes de tentar novamente.')
    } finally {
      setSaving(false)
    }
  }

  if (mode === 'sources') return (
    <DesignModal title={'Fontes de ' + axis.label} description="Referências locais deste registro. A lista não é uma nota de personalidade." close={close}>
      {axis.evidence.length ? (
        <ul className="personal-sources-list">{axis.evidence.map((item, i) => <li key={i}>{item}</li>)}</ul>
      ) : <p>Nenhuma fonte local vinculada.</p>}
      <div className="dialog-actions"><button type="button" className="plain-action" onClick={close}>Voltar</button></div>
    </DesignModal>
  )

  return (
    <DesignModal title={(mode === 'refute' ? 'Refutar: ' : 'Editar: ') + axis.label}
      description={mode === 'refute' ? 'A versão atual não vai descrever você. A correção ficará no histórico local.' : 'Descreva em suas próprias palavras. Só você pode atribuir uma nota.'}
      close={() => { if (!saving) close() }}>
      <form className="personal-editor" onSubmit={submit}>
        {mode === 'edit' ? (
          <>
            <label>Descrição
              <textarea data-initial-focus value={description} onChange={e => setDescription(e.target.value)} maxLength={600} rows={4}
                placeholder="O que você quer que eu entenda sobre este eixo?"/>
            </label>
            <label>Nota (opcional)
              <input type="number" min="0" max="10" step="any" value={rating} onChange={e => setRating(e.target.value)} placeholder="Sem nota"/>
            </label>
            <small>Deixe em branco para não atribuir uma nota de 0 a 10.</small>
            {axis.id === 'decision' && (
              <label>Quando uma entrega atrasa
                <select value={weeklyChoice} onChange={e => {
                  const value = e.target.value
                  setWeeklyChoice(value === 'define_done' || value === 'protect_or_reschedule' ? value : '')
                }}>
                  <option value="">Sem preferência</option>
                  <option value="define_done">{weeklyChoices.define_done}</option>
                  <option value="protect_or_reschedule">{weeklyChoices.protect_or_reschedule}</option>
                </select>
              </label>
            )}
          </>
        ) : <p>Isso remove a descrição, a nota e as referências atuais deste eixo. Nenhum outro eixo muda.</p>}
        {conflict && <div className="personal-conflict">
          <p role="alert">Este eixo mudou desde que você abriu o editor. Seu rascunho foi preservado.</p>
          <p>Versão atual: {conflict.text ?? 'Sem descrição'} · <Rating axis={conflict}/>.</p>
          <button type="button" className="plain-action" onClick={() => { setExpectedRevision(conflict.revision); setConflict(null) }}>Usar revisão atual</button>
        </div>}
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="plain-action" disabled={saving} onClick={close}>Cancelar</button>
          <button type="submit" className="primary-action" disabled={saving || Boolean(conflict) || !update}>
            {saving ? 'Salvando…' : mode === 'refute' ? 'Confirmar refutação' : 'Salvar alteração'}
          </button>
        </div>
      </form>
    </DesignModal>
  )
}

export function PersonalProfilePanel({ dataSource }: { dataSource: ProfileDataSource }) {
  const [profile, setProfile] = useState<PersonalProfile | null>(null)
  const [loadingError, setLoadingError] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [mode, setMode] = useState<RadarMode>('coverage')
  const [action, setAction] = useState<Editing | null>(null)
  const [feedback, setFeedback] = useState('')
  const { loadPersonalProfile, updatePersonalAxis } = dataSource

  useEffect(() => {
    if (!loadPersonalProfile) return
    const controller = new AbortController()
    void loadPersonalProfile(controller.signal).then(value => {
      if (controller.signal.aborted) return
      if (value.version !== 1 || !Array.isArray(value.axes)) throw new Error('Invalid profile')
      setProfile(value)
    }).catch(() => { if (!controller.signal.aborted) setLoadingError(true) })
    return () => controller.abort()
  }, [loadPersonalProfile, loadAttempt])

  function applyAxis(axis: PersonalAxis, message?: string) {
    setProfile(previous => previous && { ...previous, axes: previous.axes.map(item => item.id === axis.id ? axis : item) })
    if (message) setFeedback(message)
  }

  const axes = profile?.axes ?? []
  const covered = axes.filter(axis => axis.coverage.hasEvidence).length
  const hasRatings = axes.some(axis => axis.rating !== null && (axis.ratingSource === 'declared' || axis.ratingSource === 'corrected'))
  const noProfile = !profile && (loadingError || !loadPersonalProfile)

  return (
    <section className="settings-content personality-profile" aria-labelledby="personal-profile-title">
      <div className="personality-intro">
        <small>Como o Mentor te entende</small>
        <h2 id="personal-profile-title">Personalidade</h2>
        <p>Confira o que o Mentor sabe, o que ainda é hipótese e o que você já corrigiu. Não é um teste psicológico.</p>
      </div>
      {noProfile ? (
        <div className="personality-state" role="status">
          <p>Não foi possível carregar o perfil.</p>
          {loadPersonalProfile && <button type="button" className="plain-action" onClick={() => { setLoadingError(false); setLoadAttempt(n => n + 1) }}>Tentar novamente</button>}
        </div>
      ) : !profile ? <p role="status">Carregando o perfil…</p> : (
        <>
          <section className="personality-overview" aria-labelledby="profile-radar-title">
            <div className="personality-overview-head">
              <div>
                <h3 id="profile-radar-title">Radar do perfil</h3>
                <p>{mode === 'coverage' ? 'Ponto preenchido: com fonte vinculada. Ponto vazado: sem fonte. As notas da Vault ficam nas evidências, sem virar pontuação.' : 'Só aparecem notas de 0 a 10 que você deu ao seu perfil.'}</p>
              </div>
              <div className="personality-modes" role="group" aria-label="Modo do radar">
                <button type="button" aria-pressed={mode === 'coverage'} onClick={() => setMode('coverage')}>Cobertura</button>
                <button type="button" aria-pressed={mode === 'ratings'} onClick={() => setMode('ratings')}>Autoavaliação</button>
              </div>
            </div>
            {mode === 'ratings' && !hasRatings && <p>Nenhuma autoavaliação registrada.</p>}
            <a className="plain-action" href="#personal-observed" onClick={event => {
              const evidence = document.getElementById('personal-observed')
              if (!evidence) return
              event.preventDefault()
              evidence.scrollIntoView({ block: 'start' })
              evidence.focus({ preventScroll: true })
            }}>Ver evidências da semana</a>
            {axes.length > 0 && (
              <div className="personality-overview-body">
                <PersonalRadar axes={axes} mode={mode}/>
                <div className="personality-alternative" aria-label="Resumo textual do radar">
                  <p>{mode === 'coverage' ? <><strong>{covered} de {axes.length} eixos</strong> têm fontes vinculadas</> : <strong>Notas informadas por você</strong>}</p>
                  <dl>{axes.map(axis => (
                    <div key={axis.id}><dt>{axis.label}</dt><dd>{mode === 'coverage' ? (axis.coverage.hasEvidence ? 'Com fontes' : 'Sem fontes') : <Rating axis={axis}/>}</dd></div>
                  ))}</dl>
                </div>
              </div>
            )}
          </section>
          <PersonalEvidencePanel axes={axes} load={dataSource.loadPersonalEvidence}/>
          <div className="personality-detail-head">
            <h3>Conhecimento por eixo</h3>
            {feedback && <p role="status">{feedback}</p>}
          </div>
          <div className="personality-axes">
            {axes.map(axis => (
              <article key={axis.id} className="personality-axis" aria-label={axis.label}>
                <div className="personality-axis-head">
                  <h4>{axis.label}</h4><span className="personality-source" data-source={axis.source}>{sources[axis.source]}</span>
                </div>
                <p>{axis.text ?? (axis.source === 'corrected' ? 'O registro foi retirado ou ficou sem descrição.' : 'Ainda não há descrição para este eixo.')}</p>
                {explicitWeeklyChoice(axis) && <p><strong>Se uma entrega atrasa:</strong> {weeklyChoices[explicitWeeklyChoice(axis) as WeeklyTaskAction]}</p>}
                <div className="personality-axis-actions">
                  <button className="plain-action" type="button" disabled={!updatePersonalAxis} onClick={() => setAction({ axis, mode: 'edit' })}>{axis.source === 'no_data' ? 'Registrar' : 'Editar'}</button>
                  {axis.source !== 'no_data' && (axis.text || axis.rating !== null || axis.coverage.hasEvidence || explicitWeeklyChoice(axis)) && (
                    <button className="plain-action" type="button" disabled={!updatePersonalAxis} onClick={() => setAction({ axis, mode: 'refute' })}>Refutar</button>
                  )}
                  {axis.evidence.length > 0 && <button className="plain-action" type="button" onClick={() => setAction({ axis, mode: 'sources' })}>Ver fontes</button>}
                </div>
              </article>
            ))}
          </div>
        </>
      )}
      {action && <ProfileAxisDialog key={action.axis.id + action.mode} action={action} close={() => setAction(null)} onChange={applyAxis} update={updatePersonalAxis}/>}
    </section>
  )
}
