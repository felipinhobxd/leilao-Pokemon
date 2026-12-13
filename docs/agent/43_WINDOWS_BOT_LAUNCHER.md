# Inicializador Windows e revisão — 25/11/2026

## Entrega

`Iniciar Leilao Pokemon.bat`, na raiz, inicia o supervisor local e abre
`https://leilaopokemon.vercel.app` no navegador padrão depois de confirmar a
conexão do WhatsApp. Alternativa: `npm run start:bot`.

O supervisor passa a informar **0.2.25 depois de reiniciado**. A instância 0.2.24
que já estava rodando foi preservada nesta implementação; arquivos novos no
disco não atualizam processos em memória. Na primeira utilização, fechar o
terminal antigo com Ctrl+C ou parar a tarefa agendada antiga, depois abrir o BAT.

## Funcionamento e proteção contra duplicação

- BAT resolve sua própria pasta; pode ser aberto pelo Explorer ou por atalho.
- Usa Node.js 24+, configuração `bot/.env` e dependências já instaladas.
  Não instala pacotes automaticamente, não exige build do site, não inicia Next.js
  e não disputa a porta 3000.
- Reutiliza a mesma porta de proteção, calculada pelo mesmo hash do caminho da
  sessão. A trava não foi removida nem alterada para permitir duplicação.
- Essa porta atende uma leitura HTTP somente em `127.0.0.1`, sem CORS, com caminho
  e cabeçalho específicos. A resposta contém apenas identificador do aplicativo,
  versão do protocolo, PID, estado e booleano de conexão. Nenhuma credencial,
  conteúdo de QR, telefone, contato ou dado de leilão é retornado.
- O supervisor oferece `ready` somente depois da confirmação de conexão do filho,
  com filho vivo, sem parada planejada, sem desligamento e sem sincronização de
  grupos em andamento. Desconexão/saída do filho cancela a confirmação local.
- O iniciador exige três leituras consecutivas conectadas do mesmo PID, a cada
  segundo. Falha de leitura, reconexão ou troca do PID reinicia a contagem.
  Isso evita abrir na conexão breve anterior a um sync/restart de grupos.
- Se o supervisor novo já estiver aberto, acompanha e reutiliza; não cria outro
  e não encerra a instância anterior ao fechar esse segundo iniciador.
- Se encontrar o guard antigo (que apenas fechava a conexão TCP), ou outro serviço
  na porta, informa o conflito e encerra sem abrir o navegador nem matar processos.
- Para nova vinculação, o console oferece o link e orienta abrir a Central WhatsApp
  manualmente para ler o QR. Não afirma conexão enquanto aguarda autenticação.
- Quando iniciou o bot, mantém a janela do console aberta; Ctrl+C encerra somente
  a árvore de processos que criou, pelo mecanismo existente de `start-all.mjs`.
- Abre o navegador uma vez por execução, com URL fixa, sem interpolar entrada do
  usuário ou passar segredos pela linha de comando. Falha ao abrir o navegador
  informa o endereço e mantém o bot funcionando.

## Revisão do projeto e GitHub

O repositório correto é `felipinhobxd/leilao-Pokemon`. Antes das alterações, a
consulta ao GitHub comparou `a572a832` com `main`: **idênticos, zero commits de
diferença**. O arquivo remoto de inicialização e o registro da ativação anterior
também foram conferidos pelo conector. Essa evidência não é aprovação de uma CI
nova nem publicação destas mudanças.

Inventário inicial: 383 arquivos versionados, 23 rotas API, 80 migrations e 62
módulos/testes `.mjs` em `bot/`. A revisão considerou arquitetura, registros de
contexto, API, frontend, banco, segurança, backlog e validações anteriores,
além dos pontos de inicialização, supervisor, conexão, sessão e lifecycle.
Os documentos têm muitas entradas históricas: contagens e afirmações antigas de
“conectado” não certificam o estado atual. O documento 42 registra a ativação de
outubro; este documento registra a implementação do iniciador em novembro.

Arquitetura mantida: painel Next.js/Vercel → API administrativa → Supabase/RPCs
transacionais → supervisor e Baileys no PC. O navegador não é responsável por
manter o WhatsApp conectado. Por isso iniciar só o bot local é suficiente quando
se usa o painel publicado. O comando `npm run start` continua com seu papel
anterior: iniciar site localhost **e** bot, sem abrir automaticamente a Vercel.

Não foram modificados apuração, votos, quiz/brinde, publicação, retenção de 12h,
backup, permissões administrativas, migrations, sessão ou credenciais.

## Validação e limites

- **186 testes raiz aprovados**, incluindo dez novos cenários do iniciador.
- **168 testes do bot e verificação de sintaxe aprovados**.
- **Typecheck aprovado**; sintaxe dos módulos novos e `git diff --check` aprovados.
- Testes novos executam o guard e o iniciador reais com um supervisor temporário
  simulado, sem Supabase/WhatsApp: partida a frio, abertura única depois da conexão,
  encerramento de filho/neto, reutilização, bloqueio do bot antigo, espera de QR e
  cancelamento, resposta limitada sem segredos, timeout, owner diferente e
  exclusão durante sync/parada/desconexão.
- O teste real somente de detecção encontrou a instância antiga já em execução,
  informou o conflito e não a encerrou nem iniciou outro bot.
- A suíte de navegador foi inicialmente impedida pela ausência do Chromium do
  Playwright. O runtime de testes foi instalado no cache do usuário, sem alterar o
  Brave ou dependências do projeto. Nova execução: **66 testes de navegador
  aprovados**, desktop e celular, em aproximadamente 1,5 minuto, com API/Auth simuladas.
- O job Windows da CI passa a incluir os testes novos de lifecycle. Não foi
  executada uma CI remota nova nem feito push nesta entrega.

Não foi reiniciado o bot real nem aberta uma nova conexão WhatsApp para testar o
iniciador nesta rodada; a validação de conexão/apuração anterior continua sendo
histórica. Não foram criados leilões ou enviadas mensagens. SQL e concorrência de
banco não foram executados novamente, pois não há alteração de banco. Os testes
locais não certificam uptime ou todas as condições de produção.

Na conferência final, o supervisor **PID 9988**, filho **8476**, painel local
**9752** e iniciador antigo **1000** permaneceram com os mesmos PIDs da leitura
inicial. Não foi deixado um segundo bot ou servidor de testes rodando. Resultado
total desta rodada: **420 testes aprovados**, além do typecheck e sintaxe.

## Log Ingestion

O iniciador não consulta o Supabase: enquanto espera, lê somente o status na porta
local que já protegia a sessão. Após abrir o navegador, encerra essas leituras.
Nenhuma tabela, timer remoto, telemetry stream ou polling remoto foi adicionado.
Abrir o painel e manter o bot ativo continuam gerando suas requisições normais;
não se promete consumo total zero nem franquia abaixo de 1 GB. Não foi consultado
o consumo do ciclo atual nem executado diagnóstico/backup de produção nesta revisão.
