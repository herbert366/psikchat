import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import App from '../src/App'
import { APP_CONFIG } from '../src/config'
import { createSqliteAppHarness } from './sqliteAppHarness'
import type { SqliteAppHarness } from './sqliteAppHarness'

let harness: SqliteAppHarness | null = null

async function renderApp() {
  // This fixture exercises chat details. Enter its conversation explicitly;
  // on a fresh home the composer intentionally does not select the first chat.
  const dataSource = harness!.dataSource
  const initial = (await dataSource.loadState()).chats.find((chat) =>
    chat.messages.some((message) => message.text === 'Como posso ajudar voce hoje?'))
  if (!initial) throw new Error('Expected initialized fixture conversation')
  window.history.replaceState(null, '', '/conversa/' + encodeURIComponent(String(initial.id)))
  render(<App dataSource={dataSource} />)
  await screen.findByText('Como posso ajudar voce hoje?')
  await enableChatDiagnostics(userEvent.setup())
}

async function openMemoriesView(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Você', exact: true }))
  await user.click(screen.getByRole('button', { name: 'Configurações', exact: true }))
  await user.click(screen.getByRole('button', { name: 'Memória', exact: true }))
}

async function enableChatDiagnostics(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button',{name:'Você',exact:true}))
  await user.click(screen.getByRole('button',{name:'Diagnósticos no chat'}))
}

beforeEach(async () => {
  harness = await createSqliteAppHarness()
}, 12_000)

afterEach(async () => {
  await harness?.cleanup()
  harness = null
})

describe('App', { timeout: 12_000 }, () => {
  it('sends a message, renders an assistant reply, shows linked memories, and stores feedback', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Quero comparar cenarios de RAG')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    expect(await screen.findByText(/RAG mistura busca com geracao\./)).toBeInTheDocument()
    expect(screen.getByText('Quero comparar cenarios de RAG')).toBeInTheDocument()

    const memoryButtons = screen.getAllByRole('button', { name: 'O que consultou' })
    await user.click(memoryButtons.at(-1)!)

    const memoryPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    expect(within(memoryPanel).getByText('Comparar cenarios')).toBeInTheDocument()
    expect(within(memoryPanel).getAllByText(/criada ha \d+ dias/)).not.toHaveLength(0)

    await user.click(within(memoryPanel).getByRole('button',{name:'Fechar',exact:true}))
    const positiveButtons = screen.getAllByRole('button', { name: 'Resposta positiva' })
    await user.click(positiveButtons.at(-1)!)
    await waitFor(() => expect(positiveButtons.at(-1)).toHaveAttribute('aria-pressed', 'true'))
    const persisted = await harness!.dataSource.loadState()
    const expectedMemory = persisted.memories.find((item) => item.text === 'Comparar cenarios')
    expect(expectedMemory?.id).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)
    expect(persisted.chats[0]!.messages.find((item) => item.author === 'assistant' && item.text.startsWith('RAG mistura'))).toMatchObject({
      rating: 1,
      memoryIds: expect.arrayContaining([expectedMemory!.id]),
    })
  })

  it('persists and links the complete memory extracted from a natural user message', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Teste de memoria natural',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
          ],
        },
      ],
      memories: [],
    })

    const user = userEvent.setup()

    await renderApp()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'O nome do meu cachorro é Billy')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    expect((await screen.findAllByText(/criou:/i)).at(-1)).toBeInTheDocument()
    expect(await screen.findByText(/0% similar a "nenhuma memoria existente"/i)).toBeInTheDocument()
    expect(await screen.findByText('Vou guardar que o nome do seu cachorro e Billy.')).toBeInTheDocument()

    const memoryButtons = screen.getAllByRole('button', { name: 'O que consultou' })
    await user.click(memoryButtons.at(-1)!)

    const memoryPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    expect(within(memoryPanel).getByText('nome do meu cachorro: Billy')).toBeInTheDocument()
    expect(within(memoryPanel).queryByText('nome do meu cachorro:')).not.toBeInTheDocument()
    const memory = (await harness!.dataSource.loadState()).memories.find((item) => item.text === 'nome do meu cachorro: Billy')
    expect(memory).toBeDefined()
  })

  it('shows the exact memory-creation prompt from a memory event card', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Prompt de memoria',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
            {
              id: 'memory-event-1',
              author: 'system',
              text: 'Memoria criada: "nome do meu cachorro: Billy".',
              memoryPrompt: 'system:\nVoce extrai memorias curtas e reutilizaveis de conversas.\n\nuser:\nUltima mensagem do usuario:\nO nome do meu cachorro e Billy',
              memoryEvents: [{
                action: 'create',
                status: 'created',
                reason: 'created',
                sourceText: 'O nome do meu cachorro e Billy',
                storedText: 'nome do meu cachorro: Billy',
                detail: 'Memoria criada: "nome do meu cachorro: Billy".',
              }],
            },
          ],
        },
      ],
      memories: [],
    })

    const user = userEvent.setup()
    await renderApp()

    const showPrompt = await screen.findByRole('button', { name: 'Mostrar prompt de criacao de memoria' })
    await user.click(showPrompt)

    const dialog = screen.getByRole('dialog', { name: 'Prompt de criacao de memoria' })
    expect(within(dialog).getByText(/Voce extrai memorias curtas e reutilizaveis/)).toBeInTheDocument()
    expect(within(dialog).getByText(/O nome do meu cachorro e Billy/)).toBeInTheDocument()
  })

  it('shows the memory-attempt prompt from an assistant reply when no memory was created', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Tentativa sem memoria',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
            { id: 'message-2', author: 'user', text: 'Fui ao mercado ontem' },
            {
              id: 'message-3',
              author: 'assistant',
              text: 'Resposta generica.',
              memoryPrompt: 'system:\nVoce extrai memorias curtas e reutilizaveis de conversas.\n\nuser:\n<Chat recente>\nFui ao mercado ontem\n</Chat recente>',
            },
          ],
        },
      ],
      memories: [],
    })

    const user = userEvent.setup()

    await renderApp()

    expect(await screen.findByText('Resposta generica.')).toBeInTheDocument()

    const memoryButton = screen.getAllByRole('button', { name: 'O que consultou' }).at(-1)!
    await user.click(memoryButton)

    const memoryPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    const showPrompt = within(memoryPanel).getByRole('button', { name: 'Mostrar prompt da tentativa de memoria' })
    await user.click(showPrompt)

    const dialog = screen.getByRole('dialog', { name: 'Prompt da tentativa de memoria' })
    expect(within(dialog).getByText(/Voce extrai memorias curtas e reutilizaveis/)).toBeInTheDocument()
    expect(within(dialog).getByText(/Fui ao mercado ontem/)).toBeInTheDocument()
  })

  it('shows rejection details only for the current extraction attempt', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Teste de rejeicao atual',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
          ],
        },
      ],
      memories: [],
    })

    const user = userEvent.setup()

    await renderApp()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Meu cachorro se chama Bob')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))
    expect(await screen.findByText(/0% similar a "nenhuma memoria existente"/i)).toBeInTheDocument()
    expect(await screen.findByText('Vou guardar que o nome do seu cachorro e Bob.')).toBeInTheDocument()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Gosto de Ferrari')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Agendar' })).not.toBeInTheDocument())
    expect(await screen.findByText('Gosto de Ferrari', { exact: true })).toBeInTheDocument()
    await screen.findByText('Voce gosta de Ferrari.')
    expect(screen.queryByText(/memoria duplicada de "nome do meu cachorro: Bob"/i)).not.toBeInTheDocument()
    const state = await harness!.dataSource.loadState()
    expect(state.memories.map((item) => item.text)).toEqual(expect.arrayContaining(['nome do meu cachorro: Bob', 'gosto de Ferrari']))
    const messages = state.chats[0]!.messages
    const currentAttempt = messages.findLastIndex((item) => item.author === 'user' && item.text === 'Gosto de Ferrari')
    expect(currentAttempt).toBeGreaterThanOrEqual(0)
    const events = messages.slice(currentAttempt + 1).flatMap((item) => item.memoryEvents ?? [])
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'created', storedText: 'gosto de Ferrari' })]))
    expect(events).not.toEqual(expect.arrayContaining([expect.objectContaining({ sourceText: 'nome do meu cachorro: Bob' })]))
  })

  it('ignores blank messages and supports negative feedback on assistant replies', async () => {
    const user = userEvent.setup()

    await renderApp()

    const messageInput = screen.getByRole('textbox', { name: 'Mensagem' })
    const initialMessages = screen.getAllByRole('article').length

    await user.type(messageInput, '   ')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    expect(screen.getAllByRole('article')).toHaveLength(initialMessages)
    expect(messageInput).toHaveValue('   ')

    await user.clear(messageInput)
    await user.type(messageInput, 'Quero comparar cenarios de RAG')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    await screen.findByText(/RAG mistura busca com geracao\./)
    const negativeButtons = screen.getAllByRole('button', { name: 'Resposta negativa' })
    const positiveButtons = screen.getAllByRole('button', { name: 'Resposta positiva' })

    await user.click(negativeButtons.at(-1)!)

    await waitFor(() => expect(negativeButtons.at(-1)).toHaveAttribute('aria-pressed', 'true'))
    expect(positiveButtons.at(-1)).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows a feedback info card when a user message confirms an existing memory', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Comparar cenarios')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))

    expect(await screen.findByText('Feedbacks')).toBeInTheDocument()
    expect(await screen.findByText(/confirmou:/i)).toBeInTheDocument()
    expect(screen.getByText('"Comparar cenarios"')).toBeInTheDocument()
    const state = await harness!.dataSource.loadState()
    expect(state.memories.find((memory) => memory.text === 'Comparar cenarios')?.statusHistory.at(-1)?.status).toBe('positive')
  })

  it('supports creating, editing, searching, and deleting a manual memory through the UI', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getAllByRole('button', { name: 'Criar memoria' })[0])
    expect(screen.getByText(`0/${APP_CONFIG.maxCaracteresMemory}`)).toBeInTheDocument()

    const memoryInput = screen.getByRole('textbox', { name: 'Nova memoria' })
    await user.type(memoryInput, 'Mapa visual')
    expect(screen.getByText(`11/${APP_CONFIG.maxCaracteresMemory}`)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Salvar memória' }))

    expect(await screen.findByText(/criou:/i)).toBeInTheDocument()

    await openMemoriesView(user)

    const searchInput = screen.getByRole('searchbox', { name: 'Buscar memoria' })
    await user.type(searchInput, 'Mapa')

    const table = screen.getByRole('table', { name: 'Lista de memorias' })
    const createdRow = within(table).getByText('Mapa visual').closest('tr')
    expect(createdRow).not.toBeNull()

    await user.click(within(createdRow!).getByRole('button', { name: 'Editar' }))
    await user.clear(screen.getByRole('textbox', { name: 'Nova memoria' }))
    await user.type(screen.getByRole('textbox', { name: 'Nova memoria' }), 'Mapa claro')
    await user.click(screen.getByRole('button', { name: 'Salvar' }))

    const updatedCell = await within(table).findByText('Mapa claro')
    const updatedRow = updatedCell.closest('tr')
    expect(updatedRow).not.toBeNull()
    await user.click(within(updatedRow!).getByRole('button', { name: 'Apagar' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Apagar memória definitivamente?' })).getByRole('button', { name: 'Apagar definitivamente' }))

    expect(await screen.findByText('Nenhuma memória encontrada.')).toBeInTheDocument()
  })

  it('shows a debug message in chat when manual memory creation is rejected by similarity', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getAllByRole('button', { name: 'Criar memoria' })[0])
    await user.type(screen.getByRole('textbox', { name: 'Nova memoria' }), 'Comparar cenarios agora')
    await user.click(screen.getByRole('button', { name: 'Salvar memória' }))

    expect(await screen.findByText(/rejeitou:/i)).toBeInTheDocument()
    expect(screen.getByText(/similar a "Comparar cenarios"/)).toBeInTheDocument()
  })

  it('shows both memory texts when manual memory creation is rejected as duplicate', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getAllByRole('button', { name: 'Criar memoria' })[0])
    await user.type(screen.getByRole('textbox', { name: 'Nova memoria' }), 'Comparar cenarios')
    await user.click(screen.getByRole('button', { name: 'Salvar memória' }))

    expect(await screen.findByText(/rejeitou:/i)).toBeInTheDocument()
    expect(screen.getByText(/tentou criar "Comparar cenarios", mas ja existe "Comparar cenarios"/i)).toBeInTheDocument()
    expect(screen.getByText(/embedding: 100%/i)).toBeInTheDocument()
    expect(screen.getByText(/lexical: 100%/i)).toBeInTheDocument()
    expect(screen.getByText(/score final: 100%/i)).toBeInTheDocument()
    expect(screen.getByText(/fonte da verdade: max = embedding/i)).toBeInTheDocument()
    expect(screen.getByText(/limiar: 86%/i)).toBeInTheDocument()
  })

  it('closes the memory modal from cancel and close actions', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getByRole('button', { name: 'Criar memoria' }))
    expect(screen.getByRole('heading', { name: 'Adicionar memória' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancelar' }))
    expect(screen.queryByRole('heading', { name: 'Adicionar memória' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Criar memoria' }))
    await user.click(within(screen.getByRole('dialog',{name:'Adicionar memória'})).getByRole('button',{name:'Fechar',exact:true}))

    expect(screen.queryByRole('heading', { name: 'Adicionar memória' })).not.toBeInTheDocument()
  })

  it('manages chat creation, rename, pinning, selection, and deletion', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getByRole('button', { name: 'Novo chat', exact: true }))
    expect(screen.queryByRole('button', { name: 'Opcoes de Novo chat' })).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Rascunho de teste')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))
    await user.click(await screen.findByRole('button', { name: 'Opcoes de Rascunho de teste' }))
    await user.click(screen.getByRole('menuitem', { name: 'Renomear' }))

    const renameInput = screen.getByRole('textbox', { name: 'Renomear conversa' })
    await user.clear(renameInput)
    await user.type(renameInput, 'Projeto de teste')
    await user.click(screen.getByRole('button', { name: 'Renomear' }))
    expect(screen.getByRole('button',{name:'Projeto de teste',exact:true})).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Opcoes de Projeto de teste' }))
    await user.click(screen.getByRole('menuitem', { name: 'Fixar' }))
    expect(screen.getByLabelText('Chat fixado')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Bilhão e Valuation' }))
    expect(screen.getByText('Como penso sobre valuation de uma empresa?')).toBeInTheDocument()

    await user.click(screen.getByRole('button',{name:'Projeto de teste',exact:true}))
    await user.click(screen.getByRole('button', { name: 'Opcoes de Projeto de teste' }))
    await user.click(screen.getByRole('menuitem', { name: 'Excluir' }))

    await waitFor(() => expect(screen.queryByText('Projeto de teste')).not.toBeInTheDocument())
    expect(screen.getByText('Como posso ajudar voce hoje?')).toBeInTheDocument()
  })

  it('saves chat renames via modal submit and cancels via cancel button', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getByRole('button', { name: 'Novo chat', exact: true }))
    expect(screen.queryByRole('button', { name: 'Opcoes de Novo chat' })).not.toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Rascunho de teste')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))
    await user.click(await screen.findByRole('button', { name: 'Opcoes de Rascunho de teste' }))
    await user.click(screen.getByRole('menuitem', { name: 'Renomear' }))

    const renameInput = screen.getByRole('textbox', { name: 'Renomear conversa' })
    await user.clear(renameInput)
    await user.type(renameInput, 'Rascunho pronto')
    await user.click(screen.getByRole('button', { name: 'Renomear' }))

    expect(await screen.findByRole('button', { name: 'Rascunho pronto', exact: true })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Opcoes de Rascunho pronto' }))
    await user.click(screen.getByRole('menuitem', { name: 'Renomear' }))

    const renameInputAgain = screen.getByRole('textbox', { name: 'Renomear conversa' })
    await user.clear(renameInputAgain)
    await user.type(renameInputAgain, 'Nao salvar')
    await user.click(screen.getByRole('button', { name: 'Cancelar' }))

    expect(screen.getByRole('button', { name: 'Rascunho pronto', exact: true })).toBeInTheDocument()
    expect(screen.queryByText('Nao salvar')).not.toBeInTheDocument()
  })

  it('deletes a non-active chat without changing the active conversation', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.click(screen.getByRole('button', { name: 'Opcoes de Bilhão e Valuation' }))
    await user.click(screen.getByRole('menuitem', { name: 'Excluir' }))

    await waitFor(() => expect(screen.queryByText('Bilhão e Valuation')).not.toBeInTheDocument())
    expect(screen.getByText('Como posso ajudar voce hoje?')).toBeInTheDocument()
  })

  it('paginates the memories table', async () => {
    const user = userEvent.setup()

    await renderApp()
    await openMemoriesView(user)

    const tablePagination = screen.getByRole('group', { name: 'Paginacao da tabela' })
    expect(within(tablePagination).getByText('1 de 2')).toBeInTheDocument()

    await user.click(within(tablePagination).getByRole('button', { name: 'Seguinte' }))
    expect(within(tablePagination).getByText('2 de 2')).toBeInTheDocument()

    const table = screen.getByRole('table', { name: 'Lista de memorias' })
    expect(within(table).getByText('Metas checklist')).toBeInTheDocument()
  })

  it('resets memory pagination on search and matches text without accents', async () => {
    const user = userEvent.setup()

    await harness!.dataSource.createMemory('Árvore util')
    await renderApp()
    await openMemoriesView(user)

    const tablePagination = screen.getByRole('group', { name: 'Paginacao da tabela' })
    await user.click(within(tablePagination).getByRole('button', { name: 'Seguinte' }))
    expect(within(tablePagination).getByText('2 de 2')).toBeInTheDocument()

    await user.type(screen.getByRole('searchbox', { name: 'Buscar memoria' }), 'arvore')

    expect(screen.queryByRole('group', {name:'Paginacao da tabela'})).not.toBeInTheDocument()
    const table = screen.getByRole('table', { name: 'Lista de memorias' })
    expect(within(table).getByText('Árvore util')).toBeInTheDocument()
  })

  it('sorts memories by the selected field and resets pagination to the first page', async () => {
    const user = userEvent.setup()

    await renderApp()
    await openMemoriesView(user)

    const tablePagination = screen.getByRole('group', { name: 'Paginacao da tabela' })
    await user.click(within(tablePagination).getByRole('button', { name: 'Seguinte' }))

    const sortSelect = screen.getByRole('combobox', { name: 'Ordenar memorias' })
    await user.selectOptions(sortSelect, 'usage-asc')

    expect(within(tablePagination).getByText('1 de 2')).toBeInTheDocument()

    const table = screen.getByRole('table', { name: 'Lista de memorias' })
    const rows = within(table).getAllByRole('row')
    expect(within(rows[1]!).getByText('Comparar cenarios')).toBeInTheDocument()
  })

  it('shows the empty assistant memory state and lets the panel toggle closed again', async () => {
    const user = userEvent.setup()

    await renderApp()

    const memoryButton = screen.getAllByRole('button', { name: 'O que consultou' })[0]
    await user.click(memoryButton)

    const memoryPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    expect(within(memoryPanel).getByText('Nenhuma fonte foi registrada nesta resposta.')).toBeInTheDocument()

    await user.click(within(memoryPanel).getByRole('button',{name:'Fechar',exact:true}))
    expect(screen.queryByRole('dialog', { name: 'O que consultou' })).not.toBeInTheDocument()
  })

  it('supports editing and deleting linked memories from an assistant response panel', async () => {
    const user = userEvent.setup()

    await renderApp()

    await user.type(screen.getByRole('textbox', { name: 'Mensagem' }), 'Quero comparar cenarios de RAG')
    await user.click(screen.getByRole('button', { name: 'Enviar' }))
    await screen.findByText(/RAG mistura busca com geracao\./)

    const memoryButton = screen.getAllByRole('button', { name: 'O que consultou' }).at(-1)!
    await user.click(memoryButton)

    const memoryPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    const memoryItem = within(memoryPanel).getByText('Comparar cenarios').closest('li')
    expect(memoryItem).not.toBeNull()

    await user.click(within(memoryItem!).getByRole('button', { name: 'Editar memoria' }))
    await user.clear(screen.getByRole('textbox', { name: 'Nova memoria' }))
    await user.type(screen.getByRole('textbox', { name: 'Nova memoria' }), 'Cenarios claros')
    await user.click(screen.getByRole('button', { name: 'Salvar' }))

    await waitFor(() => expect(within(screen.getByRole('dialog', { name: 'O que consultou' })).getByText('Cenarios claros')).toBeInTheDocument())

    const updatedPanel = screen.getByRole('dialog', { name: 'O que consultou' })
    const updatedItem = within(updatedPanel).getByText('Cenarios claros').closest('li')
    await user.click(within(updatedItem!).getByRole('button', { name: 'Apagar memoria' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Apagar memória definitivamente?' })).getByRole('button', { name: 'Apagar definitivamente' }))

    await waitFor(() => expect(within(screen.getByRole('dialog', { name: 'O que consultou' })).queryByText('Cenarios claros')).not.toBeInTheDocument())
    const afterDeletion = await harness!.dataSource.loadState()
    expect(afterDeletion.memories.some((memory) => memory.id === 5 || memory.text === 'Cenarios claros')).toBe(false)
    expect(afterDeletion.chats[0]!.messages.find((message) => message.text.startsWith('RAG mistura'))?.memoryIds).not.toContain(5)
  })

  it('supports editing and deleting memories from the cluster cards', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Clusters fortes',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
          ],
        },
      ],
      memories: [
        { id: 1, text: 'Prefere listas curtas', feedback_score: 4, usage_count: 18, created_at: '2026-07-20', updated_at: '2026-07-20' },
        { id: 2, text: 'Prefere listas objetivas', feedback_score: 3, usage_count: 11, created_at: '2026-07-20', updated_at: '2026-07-20' },
        { id: 3, text: 'Tom direto', feedback_score: 5, usage_count: 24, created_at: '2026-07-20', updated_at: '2026-07-20' },
      ],
    })

    const user = userEvent.setup()

    await renderApp()
    await openMemoriesView(user)

    const clusterSection = screen.getByRole('region', { name: 'Agrupamentos de memorias' })
    const clusterItem = within(clusterSection).getByText('Prefere listas curtas').closest('li')
    expect(clusterItem).not.toBeNull()

    await user.click(within(clusterItem!).getByRole('button', { name: 'Editar memoria' }))
    await user.clear(screen.getByRole('textbox', { name: 'Nova memoria' }))
    await user.type(screen.getByRole('textbox', { name: 'Nova memoria' }), 'Listas objetivas')
    await user.click(screen.getByRole('button', { name: 'Salvar' }))

    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Nova memoria' })).not.toBeInTheDocument())
    const clusterPagination = screen.getByRole('group', { name: 'Paginacao dos agrupamentos' })
    if (!within(clusterSection).queryByText('Listas objetivas')) {
      await user.click(within(clusterPagination).getByRole('button', { name: 'Seguinte' }))
    }

    expect(within(clusterSection).getByText('Listas objetivas')).toBeInTheDocument()

    const updatedClusterItem = within(clusterSection).getByText('Listas objetivas').closest('li')
    await user.click(within(updatedClusterItem!).getByRole('button', { name: 'Apagar memoria' }))
    await user.click(within(screen.getByRole('dialog', { name: 'Apagar memória definitivamente?' })).getByRole('button', { name: 'Apagar definitivamente' }))

    await waitFor(() => expect(screen.queryByText('Listas objetivas', { exact: true })).not.toBeInTheDocument())
    expect((await harness!.dataSource.loadState()).memories.some((memory) => memory.id === 1)).toBe(false)
  })

  it('groups only the genuinely close memories when text overlap is strong enough', async () => {
    await harness?.cleanup()
    harness = await createSqliteAppHarness({
      chats: [
        {
          id: 1,
          title: 'Memorias soltas',
          created_at: '2026-07-20',
          updated_at: '2026-07-20',
          pinned: 0,
          messages: [
            { id: 'message-1', author: 'assistant', text: 'Como posso ajudar voce hoje?' },
          ],
        },
      ],
      memories: [
        { id: 1, text: "User's preferred language: Portuguese", feedback_score: 0, usage_count: 0, created_at: '2026-07-20', updated_at: '2026-07-20' },
        { id: 2, text: "User's dog age: 2 years", feedback_score: 0, usage_count: 0, created_at: '2026-07-20', updated_at: '2026-07-20' },
        { id: 3, text: 'User prefers concise answers', feedback_score: 0, usage_count: 0, created_at: '2026-07-20', updated_at: '2026-07-20' },
        { id: 4, text: "User's favorite language: Portuguese", feedback_score: 0, usage_count: 0, created_at: '2026-07-20', updated_at: '2026-07-20' },
      ],
    })

    const user = userEvent.setup()
    await renderApp()
    await openMemoriesView(user)

    const clusterSection = screen.getByRole('region', { name: 'Agrupamentos de memorias' })
    expect(within(clusterSection).getByText(/2\s+memorias/)).toBeInTheDocument()
    expect(within(clusterSection).getByText("User's preferred language: Portuguese")).toBeInTheDocument()
    expect(within(clusterSection).getByText("User's favorite language: Portuguese")).toBeInTheDocument()
    expect(within(clusterSection).queryByText("User's dog age: 2 years")).not.toBeInTheDocument()
    expect(within(clusterSection).queryByText('User prefers concise answers')).not.toBeInTheDocument()
  })
})
