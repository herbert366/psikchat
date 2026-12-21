import { expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MentorInterview, type MentorInterviewOffer } from '../src/components/MentorInterview'

const offer = {kind:'mentor_interview_offer', id:'fixture-offer-1', question:'O que te ajuda a retomar uma tarefa?'} as const

it('never interprets absent, malformed or plain chat text as an offer', () => {
  const onDecision = vi.fn(async () => {})
  const {rerender} = render(<><p>{offer.question}</p><MentorInterview onDecision={onDecision}/></>)
  const region = () => screen.queryByRole('region', {name:'Pergunta opcional do Mentor'})
  expect(region()).not.toBeInTheDocument()
  rerender(<MentorInterview offer={{...offer,kind:'assistant_reply'} as unknown as MentorInterviewOffer} onDecision={onDecision}/>)
  expect(region()).not.toBeInTheDocument()
  rerender(<MentorInterview offer={{...offer,question:' '}} onDecision={onDecision}/>)
  expect(region()).not.toBeInTheDocument()
  expect(onDecision).not.toHaveBeenCalled()
})

it('emits one explicit answer without touching or submitting the chat draft', async () => {
  const user = userEvent.setup()
  let resolve = () => {}
  const onDecision = vi.fn(() => new Promise<void>(done => {resolve = done}))
  const onChat = vi.fn(event => event.preventDefault())
  render(<>
    <form onSubmit={onChat}><input aria-label="Mensagem" defaultValue="Rascunho privado, ainda não enviado"/><button>Enviar mensagem</button></form>
    <MentorInterview offer={offer} onDecision={onDecision}/>
  </>)
  const region = within(screen.getByRole('region', {name:'Pergunta opcional do Mentor'}))
  const chat = screen.getByRole('textbox', {name:'Mensagem'})
  const input = region.getByRole('textbox', {name:'Sua resposta'})
  const answer = region.getByRole('button', {name:'Responder'})
  expect(input).toHaveAccessibleDescription(offer.question)
  expect(answer).toBeDisabled()
  await user.click(chat)
  expect(chat).toHaveFocus()
  await user.type(input,'  Ação pequena 🧠, sem pressa.  ')
  expect(onDecision).not.toHaveBeenCalled()
  await user.click(answer)
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({offerId:offer.id,action:'answer',answer:'Ação pequena 🧠, sem pressa.'})
  expect(region.getByRole('status')).toHaveTextContent('Enviando')
  expect(answer).toBeDisabled()
  expect(region.getByRole('button', {name:'Pular'})).toBeDisabled()
  await user.click(answer)
  expect(onDecision).toHaveBeenCalledTimes(1)
  await act(async () => {resolve()})
  expect(region.getByRole('status')).toHaveTextContent('Resposta enviada.')
  expect(chat).toHaveValue('Rascunho privado, ainda não enviado')
  expect(onChat).not.toHaveBeenCalled()
})

it('preserves the interview draft on error and pular never emits the draft', async () => {
  const user = userEvent.setup()
  const onDecision = vi.fn<(decision: unknown) => Promise<void>>()
    .mockRejectedValueOnce(new Error('private provider detail'))
    .mockResolvedValueOnce(undefined)
  render(<MentorInterview offer={offer} onDecision={onDecision}/>)
  const input = screen.getByRole('textbox',{name:'Sua resposta'})
  await user.type(input,'Continuo num rascunho.')
  await user.click(screen.getByRole('button',{name:'Responder'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('tentar de novo')
  expect(screen.queryByText('private provider detail')).not.toBeInTheDocument()
  expect(input).toHaveValue('Continuo num rascunho.')
  await user.click(screen.getByRole('button',{name:'Pular'}))
  expect(onDecision).toHaveBeenLastCalledWith({offerId:offer.id,action:'skip'})
  expect(await screen.findByRole('status')).toHaveTextContent('Pergunta pulada.')
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
})

it('drops old-card state when a new explicit offer arrives', async () => {
  const user = userEvent.setup()
  let resolve = () => {}
  const onDecision = vi.fn(() => new Promise<void>(done => {resolve = done}))
  const {rerender} = render(<MentorInterview offer={offer} onDecision={onDecision}/>)
  await user.type(screen.getByRole('textbox',{name:'Sua resposta'}),'Rascunho antigo')
  await user.click(screen.getByRole('button',{name:'Responder'}))
  rerender(<MentorInterview offer={{...offer,id:'fixture-offer-2',question:'Qual é a próxima ação?'}} onDecision={onDecision}/>)
  expect(screen.getByRole('textbox',{name:'Sua resposta'})).toHaveValue('')
  await act(async () => {resolve()})
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.getByText('Qual é a próxima ação?')).toBeInTheDocument()
})

const choiceOffer: MentorInterviewOffer = {...offer, choices:['define_done','protect_or_reschedule']}

it('requires an explicit enum selection and confirmation to remember', async () => {
  const user = userEvent.setup()
  const onDecision = vi.fn(async () => {})
  render(<MentorInterview offer={choiceOffer} onDecision={onDecision}/>)
  const save = screen.getByRole('button',{name:'Guardar preferência'})
  const choices = screen.getByRole('group',{name:'Escolha uma opção'})
  expect(choices).toHaveAccessibleDescription(/nas próximas revisões/)
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(save).toBeDisabled()
  const option = within(choices).getByRole('radio',{name:'Proteger ou remarcar a entrega'})
  option.focus()
  await user.keyboard(' ')
  expect(option).toBeChecked()
  expect(onDecision).not.toHaveBeenCalled()
  await user.click(save)
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({offerId:offer.id,action:'remember',choice:'protect_or_reschedule'})
  expect(await screen.findByRole('status')).toHaveTextContent('Preferência guardada.')
})

it('preserves choice on failure, but Pular omits it', async () => {
  const user = userEvent.setup()
  const onDecision = vi.fn<(decision: unknown) => Promise<void>>()
    .mockRejectedValueOnce(new Error('fixture'))
    .mockResolvedValueOnce(undefined)
  render(<MentorInterview offer={choiceOffer} onDecision={onDecision}/>)
  const option = screen.getByRole('radio',{name:'Decidir o menor resultado para fechar'})
  await user.click(option)
  await user.click(screen.getByRole('button',{name:'Guardar preferência'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('tentar de novo')
  expect(option).toBeChecked()
  expect(onDecision).toHaveBeenNthCalledWith(1,{offerId:offer.id,action:'remember',choice:'define_done'})
  await user.click(screen.getByRole('button',{name:'Pular'}))
  expect(onDecision).toHaveBeenNthCalledWith(2,{offerId:offer.id,action:'skip'})
  expect(await screen.findByRole('status')).toHaveTextContent('Pergunta pulada.')
})

it('does not convert text to enum or treat invalid choices as a free-text offer', async () => {
  const user = userEvent.setup()
  const onDecision = vi.fn(async () => {})
  const {rerender} = render(<MentorInterview offer={{...offer,choices:[]}} onDecision={onDecision}/>)
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
  rerender(<MentorInterview offer={{...offer,choices:['other']} as unknown as MentorInterviewOffer} onDecision={onDecision}/>)
  expect(screen.queryByRole('region')).not.toBeInTheDocument()
  rerender(<MentorInterview offer={offer} onDecision={onDecision}/>)
  await user.type(screen.getByRole('textbox',{name:'Sua resposta'}),'define_done')
  await user.click(screen.getByRole('button',{name:'Responder'}))
  expect(onDecision).toHaveBeenCalledExactlyOnceWith({offerId:offer.id,action:'answer',answer:'define_done'})
})
