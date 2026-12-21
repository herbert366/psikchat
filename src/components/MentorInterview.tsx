import { useId, useRef, useState, type FormEvent } from 'react'
import type { WeeklyTaskAction } from '../appTypes'
import './MentorInterview.css'

const choiceLabels: Record<WeeklyTaskAction, string> = {
  define_done: 'Decidir o menor resultado para fechar',
  protect_or_reschedule: 'Proteger ou remarcar a entrega',
}

function isWeeklyTaskAction(value: unknown): value is WeeklyTaskAction {
  return value === 'define_done' || value === 'protect_or_reschedule'
}

export type MentorInterviewOffer = Readonly<{
  kind: 'mentor_interview_offer'
  id: string
  question: string
  title?: string
  choices?: readonly WeeklyTaskAction[]
}>

export type MentorInterviewDecision =
  | { offerId: string; action: 'answer'; answer: string }
  | { offerId: string; action: 'remember'; choice: WeeklyTaskAction }
  | { offerId: string; action: 'skip' }

type MentorInterviewProps = {
  offer?: MentorInterviewOffer | null
  onDecision: (decision: MentorInterviewDecision) => Promise<void>
}

// Render beside the chat composer, never inside its form. The caller owns
// offer identity/revision and persistence; this component only emits a decision.
export function MentorInterview({ offer, onDecision }: MentorInterviewProps) {
  if (offer?.kind !== 'mentor_interview_offer' ||
      typeof offer.id !== 'string' || !offer.id.trim() ||
      typeof offer.question !== 'string' || !offer.question.trim()) return null

  const requested = offer.choices
  // A malformed choice offer must never fall back to free-text submission.
  if (requested !== undefined && (!Array.isArray(requested) || !requested.length ||
      requested.some(value => !isWeeklyTaskAction(value)))) return null
  const choices = requested === undefined ? undefined : [...new Set(requested)]
  const identity = JSON.stringify([offer.id, offer.question, offer.title, choices])
  return <OfferedQuestion key={identity} offer={offer} choices={choices} onDecision={onDecision} />
}

function OfferedQuestion({ offer, choices, onDecision }: {
  offer: MentorInterviewOffer;
  choices?: readonly WeeklyTaskAction[];
  onDecision: MentorInterviewProps['onDecision'];
}) {
  const titleId = useId()
  const questionId = useId()
  const responseId = useId()
  const preferenceHelpId = useId()
  const [draft, setDraft] = useState('')
  const [selection, setSelection] = useState<WeeklyTaskAction | null>(null)
  const [phase, setPhase] = useState<'idle' | 'answering' | 'skipping' | 'answered' | 'skipped' | 'error'>('idle')
  const processing = useRef(false)
  const busy = phase === 'answering' || phase === 'skipping'
  const savingChoice = choices !== undefined
  const validChoice = selection !== null && (choices?.includes(selection) ?? false)

  async function decide(decision: MentorInterviewDecision) {
    if (processing.current) return
    processing.current = true
    setPhase(decision.action === 'skip' ? 'skipping' : 'answering')
    try {
      await onDecision(decision)
      setPhase(decision.action === 'skip' ? 'skipped' : 'answered')
    } catch {
      processing.current = false
      setPhase('error')
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    event.stopPropagation()
    if (savingChoice) {
      if (selection !== null && validChoice) void decide({ offerId: offer.id, action: 'remember', choice: selection })
      return
    }
    const answer = draft.trim()
    if (answer) void decide({ offerId: offer.id, action: 'answer', answer })
  }

  return (
    <section className="mentor-interview" aria-labelledby={titleId}>
      <h3 id={titleId} tabIndex={offer.title ? -1 : undefined}>{offer.title ?? 'Pergunta opcional do Mentor'}</h3>
      {phase === 'answered' || phase === 'skipped' ? (
        <p role="status">{phase === 'skipped' ? 'Pergunta pulada.' : savingChoice ? 'Preferência guardada.' : 'Resposta enviada.'}</p>
      ) : (
        <>
          <p id={questionId}>{offer.question}</p>
          <form onSubmit={submit} aria-busy={busy}>
            {choices ? (
              <fieldset className="mentor-interview-choices" aria-describedby={questionId + ' ' + preferenceHelpId} disabled={busy}>
                <legend className="visually-hidden">Escolha uma opção</legend>
                <p id={preferenceHelpId}>Ao guardar, o Mentor poderá usar sua escolha nas próximas revisões.</p>
                {choices.map(choice => (
                  <label key={choice}>
                    <input type="radio" name={responseId} checked={selection === choice}
                      onChange={() => setSelection(choice)} />
                    {choiceLabels[choice]}
                  </label>
                ))}
              </fieldset>
            ) : (
              <>
                <label htmlFor={responseId}>Sua resposta</label>
                <textarea id={responseId} aria-describedby={questionId} rows={2} disabled={busy}
                  value={draft} onChange={event => setDraft(event.target.value)} />
              </>
            )}
            <div className="mentor-interview-actions">
              <button type="button" className="plain-action" disabled={busy}
                onClick={() => void decide({ offerId: offer.id, action: 'skip' })}>Pular</button>
              <button type="submit" className="primary-action" disabled={busy || (savingChoice ? !validChoice : !draft.trim())}>
                {savingChoice ? 'Guardar preferência' : 'Responder'}
              </button>
            </div>
          </form>
          {busy && <p role="status">{phase === 'skipping' ? 'Pulando pergunta…' : savingChoice ? 'Guardando preferência…' : 'Enviando resposta…'}</p>}
          {phase === 'error' && <p role="alert">Não consegui registrar sua escolha. Você pode tentar de novo.</p>}
        </>
      )}
    </section>
  )
}
