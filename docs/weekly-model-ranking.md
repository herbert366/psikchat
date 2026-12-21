# Ranking semanal do PsykChat no Windows

Uma rotina semanal independente do navegador compara um concorrente com o modelo ativo.
O catálogo público do OpenRouter descobre candidatos e preços, mas **não elege
modelo nem dispara troca por si só**. A troca tem autoridade no Safe Maintenance.

## Primeira instalação

1. Integre esta revisão ao PsykChat e publique-a pelo caminho habitual. O
   GET /api/model deve devolver exatamente a projeção não sensível
   {model:ACTIVE_TEXT_MODEL.id,providers:ACTIVE_TEXT_MODEL.providers}. A rotina
   precisa também do active.json padrão da manutenção; não cria outra autoridade.
2. Use um arquivo JSON UTF-8 sob o perfil privado do usuário. Exemplo sem senha:

   {
     "approvedProviderTags": ["relace","relace/prime","azure"],
     "benchmarkCapNanos": 50000000,
     "pythonExecutable": "C:/caminho/real/para/python.exe",
     "embedding": {
       "model": "openai/text-embedding-3-large",
       "revision": "openai/text-embedding-3-large",
       "endpointTag": "azure",
       "providerName": "Azure",
       "prices": {"prompt":130,"completion":0},
       "maxInputTokens":480,
       "maxCallsPerCase":12
     }
   }

   Os valores de preços aqui são nanodólares por token: 130 representa US$ 0,13
   por 1 milhão de tokens. O OpenRouter revalida ZDR, proíbe coleta/fallback e
   exige a rota exata. Reconfirme os nomes do provedor e as tarifas na lista
   oficial se o contrato mudar. A rota Azure é fixa nos dois braços; não
   troca rota ou configuração de embeddings no produto. A lista de provedores
   precisa ser deliberadamente aprovada; não inclua um novo operador de
   produção só porque surge como barato. O teto inclui incumbente,
   candidato e embeddings; cada chamada reserva seu máximo e só libera a sobra após receber cobrança verificada. Uma rodada insuficiente não promove.

3. A rotina sem credencial paga faz somente descoberta pública (nenhum POST),
   grava a shortlist em %LOCALAPPDATA%/PsykChat/model-ranking/weekly.sqlite e
   mantém a geração atual. Não use a chave diária de produção nem a chave
   compartilhada do teste manual. O teste contínuo exige uma chave dedicada do
   OpenRouter, limite máximo de US$ 0,05 com reset semanal, incluindo BYOK no
   limite. Provisione localmente em armazenamento seguro do Windows; forneça
   PSYKCHAT_WEEKLY_OPENROUTER_API_KEY apenas ao processo da tarefa. Nunca
   adicione ao comando, arquivo de política, Git, log, recibo ou .env de produção.

4. One-shot oficial, após configurar as verificações acima:

       node scripts/weekly-model-ranking.mjs --tick C:\caminho\privado\policy.json

   O mesmo comando sem --tick recebe uma política com o incumbent explícito
   {model,revision,endpointTag} e é uma consulta que não toca no ledger ou
   na aplicação. A agenda nativa recomendada é segunda às 10:30 Recife,
   limitada a um único processo (IgnoreNew, StartWhenAvailable, execução
   limitada a sete minutos), sob a conta local do proprietário e pasta de
   trabalho da revisão integrada. Use um acionador semanal, não instale
   daemon ou outro scheduler. O ledger tem claim SQLite único pela semana
   civil e mantém tentativas ambíguas sem repetição; um par já medido no
   mesmo release, revisões/rotas/limites e embeddings não é pago novamente
   durante 28 dias. Um novo preço/rota/release muda a identidade da medição.

## Configuracao local fora do repositorio

- Configure PSYKCHAT_PRODUCTION_ENV_FILE apenas no ambiente privado que executa
  ConfigureKey. O valor deve apontar para o arquivo de ambiente local ativo.
- Configure PSYKCHAT_SAFE_MAINTENANCE_ENTRY no ambiente da tarefa para habilitar
  o handoff de uma troca validada. Use o caminho absoluto do maintenance.py
  da autoridade Safe Maintenance ja revisada. A ausencia da configuracao impede
  staging e promocao, sem instalar uma fila paralela.
- A coleta de metadados da Vault e opcional e local. Sem PSYKCHAT_VAULT_ROOT no
  ambiente do PsykChat, essa fonte fica indisponivel; Pyxis segue independente.
  Nao versione caminhos pessoais, credenciais, dados ou os arquivos locais.

## Decisão e prova da troca

A mesma suíte de quatro casos sintéticos congelados em código, duas repetições
em ordem alternada, executa o fluxo React/Node por sua camada canônica de
resposta e memória (não via UI), numa base SQLite nova por caso. A mesma
política de geração do produto (temperatura, limite de resposta, sem forçar
nível de raciocínio diferente) e o mesmo embedding são usados nos dois braços.
A suíte avalia feedback observável: guardar preferências duradouras declaradas,
não guardar exceção de hoje nem inferir resposta para pergunta pessoal, cumprir
pedido de resposta e reabrir o banco para confirmar. Não passa histórico/Vault
nem o gabarito ao modelo. São canários determinísticos deliberadamente
conservadores, não prova universal de qualidade. A mediana e o pior turno têm
limites, a melhoria de custo cobrado precisa atingir 15% e o candidato deve
passar todos os canários. Cobrança ausente/zero não é custo confiável.
Não infere novamente só para verificar que a geração foi instalada.

Uma vitória grava no ledger uma intenção exata, vinculada ao claim, à geração e ao release atual. O adaptador rejeita intenções avulsas e intents de ciclos encerrados. O
adaptador padrão prepara um candidato imutável que muda apenas modelPolicy.mjs
entre os artefatos verificados; a comparação da geração acontece dentro do
lock canônico. Antes de liberar o candidato, o adapter verifica /api/model
contra modelo e rota, usando a exceção GET estritamente de leitura. Se essa
prova falhar, para o candidato ainda fechado e restaura o anterior. A fila e
o outbox nativos do Safe Maintenance são o único caminho de ativação,
rollback e aviso de sucesso. "queued" não significa "alterado". O recibo de
sucesso confirma modelo e provedor. Alterações manuais concorrentes, tempo
expirado ou resultado incerto não são repetidos automaticamente.
Nenhum dado de conversa, memória ou credencial é colocado no ledger.

Comandos de teste (sem chamadas cobradas nem publicação):

    node --test tests/weekly-model-ranking.test.mjs
    python -B tests/weekly_model_maintenance_test.py
    python -B tests/weekly_model_maintenance_fixture.py  # real listener, disposable slot; Windows

Catálogo: GET https://openrouter.ai/api/v1/endpoints/zdr
Limite de chave: GET https://openrouter.ai/api/v1/key


Agenda configurada pelo script scripts/weekly-model-task.ps1 (Register). O modo ConfigureKey solicita a chave em entrada protegida, rejeita a chave ativa, verifica o teto no provedor e guarda a credencial com DPAPI da conta Windows.
