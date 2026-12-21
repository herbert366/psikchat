import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import './MentorInterview.css'

export type InterventionPlan = Readonly<{
  objective?: string
  hypothesis?: string
  action: string
  successCriterion?: string
  reviewOn?: string
}>

export type MentorInterventionOffer = Readonly<{
  kind: 'mentor_intervention'
  id: string
  revision: number
  step: 'proposal' | 'review'
  plan: InterventionPlan
}>

type InterventionIntent = { interventionId: string } & (
  | { kind: 'approve' | 'dismiss' | 'no_feedback' }
  | { kind: 'modify'; changes: InterventionPlan }
  | { kind: 'record_result'; observation: string }
)

export type MentorInterventionDecision = InterventionIntent & {
  operationId: string
  expectedRevision: number
}

// The caller must read/reconcile uncertain or conflicting writes at the private
// authority. A retry passes the same operation ID, not a second logical action.
// A null offer is an explicit terminal receipt, not a transport failure.
export type MentorInterventionReceipt = Readonly<{
  revision: number
  offer: MentorInterventionOffer | null
}>

type Props = {
  onDismissDraft?:()=>void
  alreadyWithoutFeedback?:boolean
  offer?: MentorInterventionOffer | null
  onDecision: (intent: MentorInterventionDecision) => Promise<MentorInterventionReceipt>
}

const receipts = {
  approve: 'Plano aprovado. Nenhuma ação foi executada.',
  dismiss: 'Proposta dispensada.',
  modify: 'Alterações registradas. O plano ainda não foi aprovado.',
  record_result: 'Resultado registrado.',
  no_feedback: 'Marcado como sem retorno. O resultado continua desconhecido.',
} satisfies Record<MentorInterventionDecision['kind'], string>

// Isolated proposal/review card. The consumer determines whether an offer
// exists and how a voluntary decision is recorded. No network or execution.
export function MentorIntervention({ offer, onDecision, onDismissDraft, alreadyWithoutFeedback }: Props) {
  if (offer?.kind !== 'mentor_intervention' || !offer.id || !Number.isSafeInteger(offer.revision) || offer.revision < 0 ||
      (offer.step !== 'proposal' && offer.step !== 'review')) return null
  return <InterventionCard key={JSON.stringify([offer.id, offer.step])} offer={offer} onDecision={onDecision} onDismissDraft={onDismissDraft} alreadyWithoutFeedback={alreadyWithoutFeedback} />
}

function InterventionCard({ offer, onDecision, onDismissDraft, alreadyWithoutFeedback }: Props & {offer:MentorInterventionOffer}) {
  const headingId = useId()
  const busyRef = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [receipt, setReceipt] = useState<(MentorInterventionReceipt & { kind: InterventionIntent['kind'] }) | null>(null)
  const [editing, setEditing] = useState(false)
  const [editRevision, setEditRevision] = useState(offer.revision)
  const [draft, setDraft] = useState(offer.plan)
  const [observation, setObservation] = useState('')
  const attempts = useRef({revision: offer.revision, ids: new Map<string, string>()})
  const completedRevision = useRef(-1)
  const modifyButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const currentReceipt = receipt && receipt.revision >= offer.revision ? receipt : null
  const activeOffer = currentReceipt?.offer ?? offer
  const closed = Boolean(currentReceipt && !currentReceipt.offer)
  const proposal = offer.step === 'proposal'
  const { plan, id: interventionId, revision } = activeOffer
  const draftStale = editing && editRevision !== revision

  useLayoutEffect(() => {
    if (!editing && restoreFocus.current) {
      restoreFocus.current = false
      modifyButton.current?.focus()
    }
  }, [editing])

  function finishEditing() {
    restoreFocus.current = true
    setEditing(false)
  }

  async function record(intent: InterventionIntent) {
    if (busyRef.current || completedRevision.current >= revision || closed) return
    busyRef.current = true
    setBusy(true)
    setError(false)
    try {
      if (attempts.current.revision !== revision) attempts.current = {revision, ids: new Map()}
      const key = JSON.stringify(intent)
      let operationId = attempts.current.ids.get(key)
      if (!operationId) {
        operationId = globalThis.crypto.randomUUID()
        attempts.current.ids.set(key, operationId)
      }
      const saved = await onDecision({...intent, expectedRevision: revision, operationId})
      if (!Number.isSafeInteger(saved?.revision) || saved.revision <= revision ||
          (intent.kind === 'modify'
            ? saved.offer?.kind !== offer.kind || saved.offer.id !== interventionId ||
              saved.offer.step !== offer.step || saved.offer.revision !== saved.revision
            : saved.offer !== null)) throw new Error('Unconfirmed intervention receipt')
      completedRevision.current = revision
      setReceipt({...saved, kind:intent.kind})
      if (intent.kind === 'modify') finishEditing()
    } catch {
      setError(true)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function modify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    const action = draft.action.trim()
    const successCriterion = draft.successCriterion?.trim()
    const changes: InterventionPlan = {action,
      ...(plan.objective ? {objective: plan.objective} : {}),
      ...(plan.hypothesis ? {hypothesis: plan.hypothesis} : {}),
      ...(successCriterion ? {successCriterion} : {}),
      ...(draft.reviewOn ? {reviewOn: draft.reviewOn} : {})}
    if (!draftStale && action) {
      void record({ interventionId, kind: 'modify', changes })
    }
  }

  function report(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (observation.trim()) void record({ interventionId, kind: 'record_result', observation: observation.trim() })
  }

  return <section className="mentor-interview" aria-labelledby={headingId}>
    <h3 id={headingId}>{proposal ? 'Um teste opcional do Mentor' : 'Como foi o teste?'}</h3>
    {plan.objective && <p><strong>Objetivo:</strong> {plan.objective}</p>}
    {plan.hypothesis && <p><strong>Hipótese:</strong> {plan.hypothesis}</p>}
    {!editing && <>
      <p><strong>Proposta:</strong> {plan.action}</p>
      {plan.successCriterion && <p><strong>Como avaliar:</strong> {plan.successCriterion}</p>}
      {plan.reviewOn && <p><strong>Revisão:</strong> <time dateTime={plan.reviewOn}>{plan.reviewOn.split('-').reverse().join('/')}</time></p>}
    </>}
    {proposal && !editing && !closed && <>
      <p><small>Aprovar combina o teste. O Mentor não executa por você.</small></p>
      <div className="mentor-interview-actions">
        <button className="plain-action" type="button" disabled={busy} onClick={() => onDismissDraft ? onDismissDraft() : void record({ interventionId, kind: 'dismiss' })}>Dispensar</button>
        <button ref={modifyButton} className="plain-action" type="button" disabled={busy} onClick={() => { setDraft(plan); setEditRevision(revision); setEditing(true); setError(false) }}>Modificar</button>
        <button className="primary-action" type="button" disabled={busy} onClick={() => void record({ interventionId, kind: 'approve' })}>Aprovar</button>
      </div>
    </>}
    {proposal && editing && !closed && <form onSubmit={modify} aria-busy={busy}>
      {draftStale && <p role="alert">O plano mudou. Cancele e abra a edição de novo para conferir a versão atual.</p>}
      <label>Proposta<textarea autoFocus rows={2} required disabled={busy} value={draft.action} onChange={e => setDraft({ ...draft, action: e.target.value })}/></label>
      <label>Como avaliar (opcional)<textarea rows={2} disabled={busy} value={draft.successCriterion ?? ''} onChange={e => setDraft({ ...draft, successCriterion: e.target.value })}/></label>
      <label>Data da revisão (opcional) <input type="date" disabled={busy} value={draft.reviewOn ?? ''} onChange={e => setDraft({ ...draft, reviewOn: e.target.value })}/></label>
      <div className="mentor-interview-actions">
        <button className="plain-action" type="button" disabled={busy} onClick={() => { finishEditing(); setError(false) }}>Cancelar</button>
        <button className="primary-action" type="submit" disabled={busy || draftStale || !draft.action.trim()}>Salvar alterações</button>
      </div>
    </form>}
    {!proposal && !closed && <form onSubmit={report} aria-busy={busy}>
      <label>O que você observou?<textarea rows={2} disabled={busy} value={observation} onChange={e => setObservation(e.target.value)}/></label>
      <p><small>Sem retorno significa que ainda não sabemos o resultado.</small></p>
      <div className="mentor-interview-actions">
        {!alreadyWithoutFeedback&&<button className="plain-action" type="button" disabled={busy} onClick={() => void record({ interventionId, kind: 'no_feedback' })}>Sem retorno</button>}
        <button className="primary-action" type="submit" disabled={busy || !observation.trim()}>Registrar resultado</button>
      </div>
    </form>}
    {busy && <p role="status">Registrando sua escolha…</p>}
    {error && <p role="alert">Não consegui confirmar sua escolha. Você pode tentar de novo.</p>}
    {!busy && !error && currentReceipt && !editing && <p role="status">{receipts[currentReceipt.kind]}</p>}
  </section>
}
