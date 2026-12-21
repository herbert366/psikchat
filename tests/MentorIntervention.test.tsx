import { expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MentorIntervention, type MentorInterventionOffer, type MentorInterventionDecision, type MentorInterventionReceipt } from '../src/components/MentorIntervention'

const offer = {
  kind:'mentor_intervention', id:'intervention-fixture', revision:1, step:'proposal',
  plan: { hypothesis:'Planejar antes de começar pode ajudar.', action:'Anote a primeira ação.', successCriterion:'Comece um bloco em cinco minutos.', reviewOn:'2026-12-27' },
} as const satisfies MentorInterventionOffer
const choices = () => within(screen.getByRole('region'))
const id = expect.stringMatching(/^[a-f\d-]{36}$/i)
const close = async ({expectedRevision}:MentorInterventionDecision): Promise<MentorInterventionReceipt> => ({
  revision:expectedRevision+1, offer:null,
})
const amend = async (decision: MentorInterventionDecision): Promise<MentorInterventionReceipt> => {
  if (decision.kind !== 'modify') return close(decision)
  const revision = decision.expectedRevision+1
  return {revision,offer:{...offer,revision,plan:{...offer.plan,...decision.changes,action:decision.changes.action+' (confirmado)'}}}
}


it('requires an explicit offer; shows hypothesis, criterion and review separately; approves without executing', async () => {
  const user=userEvent.setup()
  const onDecision=vi.fn(close)
  const {rerender}=render(<MentorIntervention onDecision={onDecision}/>)
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
  rerender(<MentorIntervention offer={offer} onDecision={onDecision}/>)
  expect(choices().getByText('Hipótese:')).toBeInTheDocument()
  expect(choices().getByText('Como avaliar:')).toBeInTheDocument()
  expect(choices().getByText('27/12/2026')).toBeInTheDocument()
  expect(onDecision).not.toHaveBeenCalled()
  await user.tab()
  await user.tab()
  await user.tab()
  expect(choices().getByRole('button',{name:'Aprovar'})).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({interventionId:offer.id,expectedRevision:1,operationId:id,kind:'approve'})
  expect(choices().getByRole('status')).toHaveTextContent('Nenhuma ação foi executada.')
})

it('reuses a lost-response intent, adopts the authoritative edit, then approves its fresh revision without remount', async () => {
  const user=userEvent.setup()
  const authority=vi.fn(amend)
  let persisted: MentorInterventionReceipt | undefined
  const onDecision=vi.fn(async(decision:MentorInterventionDecision) => {
    if (decision.kind === 'modify') {
      if (persisted) return persisted
      persisted = await authority(decision)
      throw new Error('receipt lost after writing')
    }
    return authority(decision)
  })
  render(<MentorIntervention offer={offer} onDecision={onDecision}/>)
  const card=screen.getByRole('region')
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  const action=choices().getByRole('textbox',{name:'Proposta'})
  await user.clear(action)
  await user.type(action,'Abra sua nota 🧠')
  expect(onDecision).not.toHaveBeenCalled()
  const save=choices().getByRole('button',{name:'Salvar alterações'})
  await user.click(save)
  expect(await choices().findByRole('alert')).toHaveTextContent('Não consegui confirmar')
  expect(action).toHaveValue('Abra sua nota 🧠')
  await user.click(save)
  const [first,retry]=onDecision.mock.calls.map(([call])=>call)
  expect(retry).toEqual(first)
  expect(first).toEqual({interventionId:offer.id,expectedRevision:1,operationId:id,kind:'modify',changes:{
    hypothesis:offer.plan.hypothesis,action:'Abra sua nota 🧠',successCriterion:offer.plan.successCriterion,reviewOn:offer.plan.reviewOn,
  }})
  expect(authority).toHaveBeenCalledTimes(1)
  expect(await choices().findByRole('status')).toHaveTextContent('ainda não foi aprovado')
  expect(choices().getByText('Abra sua nota 🧠 (confirmado)')).toBeInTheDocument()
  expect(screen.getByRole('region')).toBe(card)
  expect(choices().getByRole('button',{name:'Modificar'})).toHaveFocus()
  await user.dblClick(choices().getByRole('button',{name:'Aprovar'}))
  expect(onDecision).toHaveBeenCalledTimes(3)
  expect(onDecision).toHaveBeenLastCalledWith({interventionId:offer.id,expectedRevision:2,operationId:id,kind:'approve'})
  expect(onDecision.mock.calls[2][0].operationId).not.toBe(first.operationId)
  expect(choices().getByRole('status')).toHaveTextContent('Nenhuma ação foi executada.')
})

it('ignores a previous card receipt after navigating, and never carries drafts or intent across cards', async () => {
  const user=userEvent.setup()
  let resolve!: (receipt:MentorInterventionReceipt)=>void
  const onDecision=vi.fn<(decision:MentorInterventionDecision)=>Promise<MentorInterventionReceipt>>(
    () => new Promise(done => {resolve=done}),
  )
  const {rerender}=render(<MentorIntervention offer={offer} onDecision={onDecision}/>)
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  await user.type(choices().getByRole('textbox',{name:'Proposta'}),' Rascunho privado')
  await user.click(choices().getByRole('button',{name:'Salvar alterações'}))
  expect(onDecision).toHaveBeenCalledTimes(1)
  const other={...offer,id:'other-turn',plan:{...offer.plan,action:'Outra ação.'}}
  rerender(<MentorIntervention offer={other} onDecision={onDecision}/>)
  await act(async()=>{resolve({revision:2,offer:{...offer,revision:2}})})
  expect(choices().getByText('Outra ação.')).toBeInTheDocument()
  expect(choices().queryByText('ainda não foi aprovado',{exact:false})).not.toBeInTheDocument()
  expect(choices().getByRole('button',{name:'Aprovar'})).toBeEnabled()
  expect(onDecision).toHaveBeenCalledTimes(1)
})

it('does not silently resubmit an old draft after receiving a newer authority revision', async () => {
  const user=userEvent.setup()
  const onDecision=vi.fn(amend)
  const {rerender}=render(<MentorIntervention offer={offer} onDecision={onDecision}/>)
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  await user.type(choices().getByRole('textbox',{name:'Proposta'}),' Meu rascunho')
  const refreshed={...offer,revision:2,plan:{...offer.plan,action:'Versão atual.'}}
  rerender(<MentorIntervention offer={refreshed} onDecision={onDecision}/>)
  expect(choices().getByRole('textbox',{name:'Proposta'})).toHaveValue('Anote a primeira ação. Meu rascunho')
  expect(choices().getByRole('button',{name:'Salvar alterações'})).toBeDisabled()
  await user.click(choices().getByRole('button',{name:'Cancelar'}))
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  expect(choices().getByRole('textbox',{name:'Proposta'})).toHaveValue('Versão atual.')
  expect(onDecision).not.toHaveBeenCalled()
})

it('renders cancelable edit and can dismiss without sending any draft', async () => {
  const user=userEvent.setup()
  const onDecision=vi.fn(close)
  render(<MentorIntervention offer={offer} onDecision={onDecision}/>)
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  await user.type(choices().getByRole('textbox',{name:'Proposta'}),' Não enviar')
  await user.click(choices().getByRole('button',{name:'Cancelar'}))
  expect(choices().getByRole('button',{name:'Modificar'})).toHaveFocus()
  await user.tab()
  expect(choices().getByRole('button',{name:'Aprovar'})).toHaveFocus()
  expect(onDecision).not.toHaveBeenCalled()
  await user.click(choices().getByRole('button',{name:'Dispensar'}))
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({interventionId:offer.id,expectedRevision:1,operationId:id,kind:'dismiss'})
})

it('records an explicit observed result rather than translating silence to a failure', async () => {
  const user=userEvent.setup()
  const onDecision=vi.fn(close)
  render(<MentorIntervention offer={{...offer,step:'review'}} onDecision={onDecision}/>)
  const button=choices().getByRole('button',{name:'Registrar resultado'})
  expect(button).toBeDisabled()
  expect(onDecision).not.toHaveBeenCalled()
  await user.type(choices().getByRole('textbox',{name:'O que você observou?'}),'Comecei em três minutos.')
  await user.click(button)
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({interventionId:offer.id,expectedRevision:1,operationId:id,kind:'record_result',observation:'Comecei em três minutos.'})
  expect(choices().getByRole('status')).toHaveTextContent('Resultado registrado.')
})

it('Sem retorno emits a separate decision with no observation and leaves the outcome unknown', async () => {
  const user=userEvent.setup()
  const onDecision=vi.fn(close)
  render(<MentorIntervention offer={{...offer,step:'review'}} onDecision={onDecision}/>)
  await user.type(choices().getByRole('textbox',{name:'O que você observou?'}),'Rascunho ainda não enviado.')
  await user.click(choices().getByRole('button',{name:'Sem retorno'}))
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({interventionId:offer.id,expectedRevision:1,operationId:id,kind:'no_feedback'})
  expect(choices().getByRole('status')).toHaveTextContent('resultado continua desconhecido')
})

it('allows an action-only plan and explicitly approves the revised action', async () => {
  const user=userEvent.setup()
  const minimal={...offer,plan:{action:'Abrir a tarefa.'}}
  const onDecision=vi.fn(async (decision:MentorInterventionDecision):Promise<MentorInterventionReceipt> =>
    decision.kind==='modify'?{revision:decision.expectedRevision+1,offer:{...minimal,revision:decision.expectedRevision+1,plan:decision.changes}}:close(decision))
  render(<MentorIntervention offer={minimal} onDecision={onDecision}/>)
  expect(choices().queryByText('Hipótese:')).not.toBeInTheDocument()
  expect(choices().queryByText('Como avaliar:')).not.toBeInTheDocument()
  expect(choices().queryByText('Revisão:')).not.toBeInTheDocument()
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  const input=choices().getByRole('textbox',{name:'Proposta'})
  await user.clear(input)
  expect(choices().getByRole('button',{name:'Salvar alterações'})).toBeDisabled()
  await user.type(input,'Abrir a nota.')
  await user.click(choices().getByRole('button',{name:'Salvar alterações'}))
  const change=(onDecision.mock.calls[0][0] as Extract<MentorInterventionDecision,{kind:'modify'}>).changes
  expect(change).toEqual({action:'Abrir a nota.'})
  await user.click(choices().getByRole('button',{name:'Aprovar'}))
  expect(onDecision.mock.calls[1][0]).toMatchObject({kind:'approve',expectedRevision:2})
})
it('preserves objective and hypothesis while omitting cleared optional fields', async () => {
  const user=userEvent.setup()
  const initial={...offer,plan:{...offer.plan,objective:'Avançar na entrega.'}}
  const onDecision=vi.fn(async (decision:MentorInterventionDecision):Promise<MentorInterventionReceipt> =>
    decision.kind==='modify'?{revision:2,offer:{...initial,revision:2,plan:decision.changes}}:close(decision))
  render(<MentorIntervention offer={initial} onDecision={onDecision}/>)
  expect(choices().getByText('Objetivo:')).toBeInTheDocument()
  await user.click(choices().getByRole('button',{name:'Modificar'}))
  await user.clear(choices().getByRole('textbox',{name:'Como avaliar (opcional)'}))
  await user.clear(choices().getByLabelText('Data da revisão (opcional)'))
  await user.click(choices().getByRole('button',{name:'Salvar alterações'}))
  const change=(onDecision.mock.calls[0][0] as Extract<MentorInterventionDecision,{kind:'modify'}>).changes
  expect(change).toEqual({action:offer.plan.action,objective:initial.plan.objective,hypothesis:initial.plan.hypothesis})
})
