# CONTEXT.md

## Produto e limites

PsykChat é uma interface React/Vite de conversa e memória. A API Node e o SQLite continuam sendo as fontes das conversas, mensagens e memórias. A entrega visual não integra dados do auditor, Pyxis, Focus Blocker, Vault, conselheiro, ditado, TTS ou agendamentos. Não crie registros ou consultas fictícias no produto para simular essas capacidades. O botão “Revisar minha semana” prepara um rascunho, sem enviar sozinho.

## Fonte do design aprovado

- Identidade R3/01, Chat R5/03 experimental e Configurações R1/03 foram aprovadas no UI Benchmark Studio. A decisão visual não é uma certificação geral da infraestrutura.
- Marca: `public/favicon.svg` é o P; `public/brand/psykchat-wordmark.svg` é a assinatura para o cabeçalho. A linguagem é editorial, com texto marfim e superfícies neutras no escuro. Fundo preto-tinta #161616, lateral e modais escuros em preto fosco #101010. O claro mantém marfim #F5F0E6 e preto-tinta. Mantenha a lateral coerente entre Chat e Configurações.
- Uma coluna alinhada ao centro da área útil ao lado da lateral, largura até 880 px em Configurações, sem rearranjar cabeçalho, abas e eixo ao trocar de tela. Espaçamento cresce apenas com altura suficiente. Não esconda overflow: se o conteúdo não couber, a rolagem é necessária.
- Usuário à direita; mentor à esquerda. A faixa de ações usa Copiar nos dois autores, Ouvir e O que consultou para o mentor. Mostre só fontes registradas naquele turno. Infra ainda ausente deve ficar inequívoca, não inventar resultado.
- No rodapé estão perfil e tema. Perfil abre Configurações; só duas abas, Geral e Memória. Geral tem foto, nome, idioma, voz e avatar dos agentes. Preferências são locais ao navegador; idioma/voz não acionam integração. A foto não sai do navegador.
- Memória: uma única tabela com busca, ordenação, texto, status, uso, datas e ações; Adicionar memória abre o modal. Não renderizar uma lista repetida ou embrulhar a tabela em ferramentas legadas. Diagnósticos no chat são opcionais no menu de perfil. A criação no compositor legado leva ao mesmo modal. Dados persistem pelo data source existente; mantenha funções de edição, remoção e diagnóstico já disponíveis. Não altere exigências de privacidade ou schema para fazer aparência.
- Modais cobrem toda a área inativa, inclusive a lateral; Escape fecha e devolve o foco. Estilo de foco: indicador visível no teclado e sem anel decorativo de clique/toque. Controles inativos devem informar que a integração ainda não existe.

## Arquivos canônicos

- `src/App.tsx`: composição e fluxos da UI, usando `src/dataSource.ts`.
- `src/PsykChatVisual.css`: aparência aprovada, aplicada depois dos estilos legados.
- `src/components/PsykChatDesign.tsx`: marca, perfil, configurações e modal compartilhados.
- `src/components/usePreferences.ts`: preferências locais de UI; não é a memória do mentor.
- `server/runtimeDatabase.mjs` e `server/index.mjs`: armazenamento e operações locais, inalteradas nesta integração.
- `tests/approved-visual-browser.mjs`: valida build real com SQLite isolado e provedor determinístico; pode carregar o inspetor visual do Studio por `UI_BENCHMARK_STUDIO_ROOT`. Use `npm run build` primeiro. Não abre o histórico real nem chama IA externa.

## Variante local com API na mesma origem

O build servido por `psikchat.localhost` usa `VITE_API_BASE_URL=/` e mantém `api/` na mesma origem. O teste visual aceita `PSYKCHAT_TEST_DIST` para validar um build candidato sem substituir o que está aberto. Não troque o build ativo por um compilado para a porta antiga da API.

## Navegação e recarga

- `/conversa` abre uma conversa disponível e `/conversa/:id` identifica a conversa selecionada. `/config` e `/config/memoria` reabrem suas abas no F5. Voltar e avançar no navegador restauram a rota sem enviar mensagens nem recriar dados. O servidor de arquivos deve servir `index.html` nessas rotas; a API mantém suas rotas próprias.
- Com o build gerado, valide sem depender do streaming local com `node tests/approved-visual-browser.mjs --routes-only`.
