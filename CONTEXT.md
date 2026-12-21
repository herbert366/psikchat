# CONTEXT.md

## Produto e limites

PsykChat é uma interface React/Vite de conversa e memória. A API Node e o SQLite continuam sendo as fontes das conversas, mensagens e memórias. A entrega visual não integra dados do auditor, Pyxis, Focus Blocker, Vault, conselheiro, ditado, TTS ou agendamentos. Não crie registros ou consultas fictícias no produto para simular essas capacidades. O botão “Revisar minha semana” prepara um rascunho, sem enviar sozinho.

## Fonte do design aprovado

- Identidade R3/01, Chat R5/03 experimental e Configurações R1/03 foram aprovadas no UI Benchmark Studio. A decisão visual não é uma certificação geral da infraestrutura.
- Marca: `public/favicon.svg` é o P; `public/brand/psykchat-wordmark.svg` é a assinatura para o cabeçalho. A linguagem é editorial, com texto marfim e superfícies neutras no escuro. Fundo preto-tinta #161616, lateral e modais escuros em preto fosco #101010. O claro mantém marfim #F5F0E6 e preto-tinta. Mantenha a lateral coerente entre Chat e Configurações.
- A paleta semântica vive em `src/theme.css`; no escuro, tinta neutra #f4f4f4 e marfim só onde tem função (por exemplo, superfície da ação primária). A marca usa a forma do SVG como máscara e herda a tinta. CSS e JSX de interface passam pelo guard do Vite: não definir cores locais nem sobrescrever tokens fora do tema. Foto do usuário e arte externa não são componentes temáticos.
- Uma coluna alinhada ao centro da área útil ao lado da lateral, largura até 880 px em Configurações, sem rearranjar cabeçalho, abas e eixo ao trocar de tela. Espaçamento cresce apenas com altura suficiente. Não esconda overflow: se o conteúdo não couber, a rolagem é necessária.
- Usuário à direita; mentor à esquerda. A faixa de ações usa Copiar nos dois autores, Ouvir e O que consultou para o mentor. Mostre só fontes registradas naquele turno. Infra ainda ausente deve ficar inequívoca, não inventar resultado.
- No rodapé estão perfil e tema. Perfil abre Configurações; só duas abas, Geral e Memória. Geral tem foto, nome, idioma, voz e avatar dos agentes. Preferências são locais ao navegador; idioma/voz não acionam integração. A foto não sai do navegador.
- Memória: uma única tabela com busca, ordenação, texto, status, uso, datas e ações; Adicionar memória abre o modal. Não renderizar uma lista repetida ou embrulhar a tabela em ferramentas legadas. Diagnósticos no chat são opcionais no menu de perfil. A criação no compositor legado leva ao mesmo modal. Dados persistem pelo data source existente; mantenha funções de edição, remoção e diagnóstico já disponíveis. Não altere exigências de privacidade ou schema para fazer aparência.
- Modais cobrem toda a área inativa, inclusive a lateral; Escape fecha e devolve o foco. Estilo de foco: indicador visível no teclado e sem anel decorativo de clique/toque. Controles inativos devem informar que a integração ainda não existe.

- Extração automática de memória usa uma passagem. Uma resposta vazia não dispara outra chamada de extração; a cobertura de português fica no teste da passagem principal.

## Evidências do conselheiro

- `server/runtimeHttp.mjs` compõe as rotas do chat, do auditor e do conselheiro para o mesmo servidor. O ponto de entrada `server/index.mjs` preserva a fronteira do launcher e não habilita biblioteca por padrão.
- `server/counselorEvidence.mjs` consulta apenas fontes explicitamente fornecidas ao bootstrap. A chamada aceita a lente e termos, não caminhos, consultas à Vault ou combinação de fontes entre lentes. Sem acervo autorizado, a consulta permanece indisponível. A prova de integração usa somente livros e transcrições de teste, sem inferência.


- Um bootstrap confiável pode criar `createLocalBookCounselor({root})` de `server/counselorBooks.mjs`, depois usar o mesmo `consultCounselor` e `weeklyCounselorLens: LOCAL_BOOKS_LENS` do runtime. `root` deve ser a pasta local de livros aprovada, nunca transmissível pela chamada HTTP. Sem esse bootstrap, a consulta continua indisponível. A rota local aceita somente a lente e termos. O acervo não é pesquisado por padrão, não inclui a Vault e não vai ao provedor.
- O adaptador lê apenas EPUBs no nível raiz, sem extrair arquivos. Limita tamanho de ZIP, XML, número de arquivos/capítulos e citações; EPUB inválido, ambíguo ou sem título explícito fica indisponível. PDF não é consumido por este leitor. Uma consulta repete busca somente se a lente, os termos, o acervo ou o prazo do cache em RAM mudarem. Cache de uma consulta por até cinco minutos; se a pasta mudar durante a leitura, não retorna o resultado antigo como fato atual.
- `listLocalBookLenses({root})` consulta só os metadados. Lentes inspiradas nas obras de um autor só existem para autor explícito individual em dois ou mais títulos distintos. Não inferem personalidade, não fundem aliases ou coautorias e não contam edições repetidas. Uma lente autoral só recebe textos dos títulos daquele agrupamento. Citações retornam o título/autor/excerto e o cabeçalho do capítulo quando consta. O conteúdo é tratado só como material de referência local, nunca como instrução nem prompt.
- Com o parâmetro opcional `indexDirectory` apontando para um diretório local privado já existente, fora do acervo, o mesmo adaptador inicia o aquecimento do SQLite/FTS5 em subprocesso temporário, sem bloquear readiness. Só material textual elegível entra no índice derivado; não guarda EPUBs originais, caminhos ou notas da Vault. A consulta fica explicitamente `warming` antes do primeiro aquecimento ou após uma alteração; nunca serve resultado de um arquivo alterado ou removido em vez de atualizar. Só arquivos novos ou alterados são reabertos, com identificação/tamanho/datas conferidos antes e depois. Um banco de outro acervo ou aplicação é recusado. Limite de 64 MiB do SQLite e rollback journal de até mais um banco; em excesso mantém a transação anterior, sem tratá-la como atual. Uma consulta com termos novos usa FTS e não relê EPUBs. Se a indexação não estiver configurada, o leitor inicial não grava nada.

## Arquivos canônicos

- `src/App.tsx`: composição e fluxos da UI, usando `src/dataSource.ts`.
- `src/PsykChatVisual.css`: aparência aprovada, aplicada depois dos estilos legados.
- `src/components/PsykChatDesign.tsx`: marca, perfil, configurações e modal compartilhados.
- `src/components/usePreferences.ts`: preferências locais de UI; não é a memória do mentor.
- `server/runtimeDatabase.mjs` e `server/index.mjs`: armazenamento e operações locais, inalteradas nesta integração.
- `tests/approved-visual-browser.mjs`: valida build real com SQLite isolado e provedor determinístico; pode carregar o inspetor visual do Studio por `UI_BENCHMARK_STUDIO_ROOT`. Use `npm run build` primeiro. Não abre o histórico real nem chama IA externa.

## Variante local com API na mesma origem

O build servido por `psikchat.localhost` usa `VITE_API_BASE_URL=/` e mantém `api/` na mesma origem. O teste visual aceita `PSYKCHAT_TEST_DIST` para validar um build candidato sem substituir o que está aberto. Não troque o build ativo por um compilado para a porta antiga da API.

## Relatório semanal do auditor

- `server/weeklyEvidence.py` coleta fatos sem inferência. `server/weeklySnapshot.py` guarda somente o resumo semanal em `%LOCALAPPDATA%/PsykChat/weekly-audit/snapshot.json`, num diretório privado do usuário. A tarefa do Windows `PsykChat - Weekly Audit Snapshot` chama o script sem processos residentes. `--status` não consulta fontes.
- `/api/auditor/semana` usa `--for-chat`: reaproveita um relatório completo da mesma janela com até seis horas; se preciso, consulta fontes ao vivo sem alterar o snapshot. Em falha total, usa o último recorte completo com período e horário explícitos. Resultados parciais atuais não se misturam com os anteriores.
- O agendamento deve apontar para a versão deliberadamente revisada do coletor e usar a conta local limitada. Não exponha a pasta nem guarde conteúdo bruto das fontes. Uma chamada do chat não dispara IA nem registra novas preferências.

## Navegação e recarga

- `/conversa` abre uma conversa disponível e `/conversa/:id` identifica a conversa selecionada. `/config` e `/config/memoria` reabrem suas abas no F5. Voltar e avançar no navegador restauram a rota sem enviar mensagens nem recriar dados. O servidor de arquivos deve servir `index.html` nessas rotas; a API mantém suas rotas próprias.
- Com o build gerado, valide sem depender do streaming local com `node tests/approved-visual-browser.mjs --routes-only`.

## Personalidade e revisão semanal contextual

- `/config/personalidade` usa a mesma origem e o mesmo SQLite do app, fora do estado inicial do chat. `/api/personal-profile` devolve registros locais versionados por eixo e só aceita mudanças locais com revisão esperada. Corrigir ou refutar prevalece sobre inferências futuras. O radar distingue cobertura de evidências de notas explicitamente dadas pela pessoa; ausência de nota não equivale a zero.
- Em Decisões, a escolha explícita sobre uma entrega atrasada pode mudar a recomendação semanal. As mãos do Mentor não ganham permissão para executar o que recomendam. O contexto selecionado é registrado no livrinho apenas quando muda seleção ou resposta; dado disponível não é dado usado. Títulos, referências escolhidas e histórico semanal privado ficam fora dos prompts e embeddings seguintes. Uma consulta factual continua sem inferência.
- O relatório distingue atividade classificada, ativa sem categoria, inatividade e timer confirmado; não soma fontes nem infere produtividade. No Pyxis, canal registrado da conclusão, atribuição atual e avanço de um objetivo são fatos diferentes. Vínculo ausente não demonstra ausência de avanço. Na Mind, os temas vêm de tags e descrições explícitas; não se inventa resumo para notas sem descrição.
- O Conselheiro continua consultando somente um acervo/lente explicitamente configurados. Sem essa configuração, a revisão mostra indisponibilidade da fonte; não usa a Vault pessoal como substituto.

## Identidade pública das memórias ativas

- O SQLite preserva o identificador inteiro para recuperação, feedback e histórico persistido; a identidade que a API e o React usam é o UUID v4 imutável e exclusivo. As rotas de edição e remoção resolvem um alias numérico somente quando o identificador já era público; o alias permanece reservado depois de apagar e nunca aponta para outro registro.
- A projeção `server/memoryIdentity.mjs` é aplicada depois da projeção de conversas/mensagens e fornece as referências de memórias para estado, histórico, eventos, fontes, diagnósticos e streaming. O histórico textual anterior permanece factual; sem memória ativa, o diagnóstico ainda pode existir, mas perde a referência editável. Não reescreva o histórico no banco apenas para publicá-lo.
- Entradas importadas V49 continuam somente leitura, com identidade de origem (versão/digest e linha), e nunca são interpretadas como UUID de memória ativa. Identificadores do perfil, do Pyxis, da Vault e do Conselheiro também ficam em seus domínios. A carga de dados e o endpoint local de memórias continuam nas fronteiras existentes.
