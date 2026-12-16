# Bot WhatsApp — Leilão Pokémon

## Iniciar pelo atalho Windows (0.2.27)

Na raiz do projeto, abra `Iniciar Leilao Pokemon.bat` ou execute
`npm run start:bot`. Inicia só o bot local e abre
https://leilaopokemon.vercel.app após confirmar a conexão do WhatsApp.
Mantenha a janela aberta; Ctrl+C encerra o bot que ela iniciou.
Se o supervisor novo já estiver aberto, o atalho apenas acompanha e abre o site.
Encerre o bot antigo uma vez antes do primeiro uso; não há encerramento forçado
de processos anteriores. A confirmação é local, na porta de proteção existente,
sem consultas adicionais ao Supabase ou exposição de QR/credenciais.
Detalhes, testes e limitações em [documento 43](../docs/agent/43_WINDOWS_BOT_LAUNCHER.md).

> **0.2.24 ativado/conectado (28/10/2026):** revisão 2 do banco instalada e verificada. Não reaplicar as migrations `20261028190535`/`20261028192328`: foram registradas remotamente como `20261028195502`/`20261028195514`. Testes de publicação/arremate/encerramento no grupo “teste leilão” aprovados; sessão conectada agora prevalece sobre o sinalizador legado `registered=false`. [Estado e limites](../docs/agent/42_FULL_REVIEW_PHASE3_ACTIVATION.md).

O Baileys continua rodando localmente no Windows. O uso diário não exige uma janela CMD aberta: `service.mjs` supervisiona o processo real do bot e o Windows Task Scheduler inicia o supervisor em segundo plano.

## O que ele faz

- lê os disparos programados no Supabase;
- envia foto/texto da carta e enquete nativa;
- acompanha votos, trocas, retiradas e ARREMATE;
- publica status/heartbeat do worker no Supabase;
- publica QR temporário para o painel quando a sessão precisa ser vinculada;
- aceita do painel os comandos Reconectar, Desconectar e Sincronizar grupos;
- reinicia o processo do bot quando ele cai;
- encerra automaticamente leilões com `scheduled_end_at` enquanto o worker estiver online;
- anuncia ARREMATE e resultado final no grupo.

## Fila persistente de disparos (opcional, Fase 3)

O problema: o Baileys perde o socket com frequência. Se a queda coincide com o dispatch de um lote, o envio falhava e gastava as 5 tentativas do SQL em erros de socket — após ~1 minuto de instabilidade o lote virava `failed` e o usuário ficava sem a mensagem ("bot não postou").

Com `REDIS_URL` configurada no `.env` (ex.: `redis://127.0.0.1:6379`), o bot passa a usar uma fila **BullMQ + Redis**:

- O Supabase (`whatsapp_dispatches`) continua sendo a fonte da verdade: claim, attempts, status e erros seguem auditáveis no painel.
- O job sobrevive a quedas de socket **e a reinícios do processo** (fica persistido no Redis). Enquanto o WhatsApp está desconectado, o job tenta aguardar (`socket_whatsapp_down`) com backoff exponencial 5s→60s (25 tentativas ≈ 23 min) — sem gastar o orçamento de tentativas do SQL.
- Após a reconexão o envio acontece automaticamente: o envio volta a ser tentado, sujeito ao orçamento de retries.
- Erros de dados (grupo indisponível, leilão não publicável, opções inválidas, carta sumiu) são **irrecuperáveis**: o lote é marcado `failed` na hora, sem queimar retries.
- Idempotência por desenho: o worker re-lê o dispatch no Supabase e pula linhas já `sent`/`cancelled`/`failed`; o envio também é idempotente por etapa (`announcement_sent_at`/`poll_sent_at`).
- **Sem Redis** (ou se o Redis falhar no momento do enfileiramento) o envio direto original é usado — fallback para o caminho direto.
- O painel ganha a métrica `dispatch_success_rate`: "Envios (24h)" mostra `sent/(sent+failed)` reais da tabela de disparos.

A reconexão do Baileys continua sendo exclusiva de `connect()` + supervisor (`session-guard.mjs` garante sessão única); a fila nunca toca no socket.

## Configuração inicial

Use Node.js 24+.

Antes da atualização do bot, aplique `20261213053940_atomic_whatsapp_vote.sql` pelo
procedimento de migrations do projeto. O bot verifica a revisão do banco antes
de abrir o WhatsApp. Mantenha apenas uma instância ativa e preserve a pasta
`bot/data/vote-inbox` durante a atualização. Votos indecifráveis, opções desconhecidas
e eventos ambíguos vão para revisão na fila persistente.

### VPS com 512 MiB de RAM

Configure `BOT_MEMORY_PROFILE=low` no arquivo de ambiente carregado pelo supervisor (na Wispbyte usada neste projeto, `/home/container/.env`). O perfil também é detectado automaticamente em hosts que expõem corretamente o limite cgroup de até 768 MiB.

O perfil de baixa memória limita o heap do processo Baileys a 160 MiB, reduz o semi-space para 4 MiB e diminui os caches voláteis de contatos, metadados de grupos, identidades e enquetes. Os limites podem ser sobrescritos por `BOT_MAX_OLD_SPACE_MB`, `BOT_MAX_SEMI_SPACE_MB` e pelas variáveis de cache documentadas em `bot/resource-profile.mjs`.

### VPS com 1 GiB de armazenamento

No perfil low-memory, os logs locais ficam por padrão limitados a 2 dias e o bot mantém apenas 1 backup local recente em `.json.gz` (o perfil padrão mantém 14 dias/30 cópias em `.json`). Os backups confirmados no Supabase Storage seguem a retenção independente da nuvem (`BOT_BACKUP_CLOUD_KEEP`, padrão 7). Não apague manualmente `bot/data/vote-inbox`, `bot/sessao` ou `bot/backups` antes de confirmar que os votos foram processados e que existe um backup remoto confirmado.

A fila durável de votos, a finalização protegida e os backups automáticos permanecem habilitados. Para medir na VPS, habilite temporariamente `BOT_RESOURCE_DEBUG=1` e, se necessário, `BOT_MEMORY_LOG_INTERVAL_SECONDS=60`. Os logs mostram RSS, heap, buffers e CPU separados por processo. Quando o Linux expõe cgroup v2, o supervisor também informa a RAM total, o pico, a cota de CPU e os períodos em que ela foi atingida. Compare o armazenamento com a cota do painel da Wispbyte, que inclui a sessão, a fila, os logs e o backup em andamento.

Quando o Supabase informa que o backup do dia não cobre os registros elegíveis
à limpeza de 12 horas, o supervisor gera uma nova cópia confirmada na nuvem e
tenta a limpeza mais uma vez. A nova tentativa passa pelas mesmas verificações
de cobertura, prazos e avisos pendentes.

### Startup command da Wispbyte

Como o painel Next.js fica na Vercel, a Wispbyte deve instalar somente as dependências de `bot/`. **Não execute `/home/container/.wispbyte/deploy.sh` no comando do bot:** nessa hospedagem ele pode iniciar `npm run build` da aplicação Next.js na raiz, que não é necessária para o worker do WhatsApp e pode exceder os recursos do VPS. Para envio manual, execute `node scripts/package-whatsapp-bot.mjs` na raiz do checkout e envie as pastas `bot/` e `lib/` para `/home/container/`, preservando a configuração e os dados já existentes.

```sh
if [ -d /home/container/.git ] && [ "${WISPBYTE_SHALLOW_GIT:-0}" = "1" ]; then
  git -C /home/container fetch --depth=1 origin main || exit 1
  git -C /home/container reset --hard origin/main || exit 1
  git -C /home/container reflog expire --expire=now --all || true
  git -C /home/container gc --prune=now || true
elif [ -d /home/container/.git ] && [ "${AUTO_UPDATE:-0}" = "1" ]; then
  git -C /home/container pull --ff-only || exit 1
fi

# The Next.js panel is hosted on Vercel. These root-level artifacts are not
# needed to run the WhatsApp bot; preserve bot/node_modules below.
rm -rf /home/container/node_modules /home/container/.next /home/container/.npm

cd /home/container/bot || exit 1
LOCK_HASH="$(sha256sum package-lock.json | awk '{print $1}')" || exit 1
if [ ! -d node_modules/@whiskeysockets/baileys ] || [ ! -f node_modules/.wispbyte-lock-hash ] || [ "$(cat node_modules/.wispbyte-lock-hash 2>/dev/null)" != "$LOCK_HASH" ]; then
  rm -rf /tmp/wispbyte-npm-cache
  /usr/local/bin/npm ci --omit=dev --no-audit --no-fund --cache /tmp/wispbyte-npm-cache || exit 1
  printf '%s\n' "$LOCK_HASH" > node_modules/.wispbyte-lock-hash || exit 1
fi
rm -rf /tmp/wispbyte-npm-cache
if command -v du >/dev/null 2>&1; then
  echo "[disco] uso por pasta:"
  for target in /home/container/.git /home/container/bot/node_modules /home/container/bot/sessao /home/container/bot/data /home/container/bot/backups /home/container/bot/logs; do
    [ -e "$target" ] && du -sh "$target" 2>/dev/null || true
  done
fi
exec /usr/local/bin/node --env-file=/home/container/.env service.mjs
```

O hash do lockfile evita reinstalar dependências a cada reinício. O comando não chama o script de deploy da Wispbyte e não executa `next build`; o painel permanece hospedado na Vercel. Alterar `bot/package-lock.json` aciona `npm ci`. O comando remove somente `/home/container/node_modules`, `/home/container/.next` e o cache antigo `/home/container/.npm`, pois o painel Next.js está na Vercel. Ele **não** remove `/home/container/bot/node_modules`, sessão, dados, fila persistente ou backups.

Para reduzir o histórico Git do checkout da Wispbyte (o repositório contém aproximadamente 310 MB de objetos/histórico, embora os arquivos atuais versionados somem cerca de 2,5 MB), faça primeiro a limpeza dos arquivos grandes descrita abaixo e então configure `WISPBYTE_SHALLOW_GIT=1`. Na próxima inicialização, o comando transforma o checkout em shallow de um único commit da `main`, expira reflogs e executa `git gc`. Isso descarta o histórico antigo **somente da cópia local da VPS**; não altera o histórico do GitHub. O checkout passa a acompanhar a `main` e preserva `.env` e diretórios ignorados. Não ative essa opção se houver alterações locais versionadas que queira conservar.

#### Limpeza manual após instalação antiga

Depois de parar o servidor, os seguintes itens da raiz podem ser removidos se ainda existirem: `/home/container/core.7z` (arquivo de dump/diagnóstico, não faz parte do repositório; guarde-o fora da VPS se ainda precisar analisá-lo), `/home/container/node_modules`, `/home/container/.npm` e `/home/container/.next`. O comando de inicialização já limpa os três últimos automaticamente.

**Nunca remova:** `/home/container/.env`, `/home/container/.wispbyte`, `/home/container/bot/node_modules`, `/home/container/bot/sessao`, `/home/container/bot/data`, `/home/container/bot/backups` ou `/home/container/bot/logs`. Também mantenha as pastas do checkout (`app`, `bot`, `lib`, `scripts`, `supabase`, etc.); o código versionado é pequeno e a exclusão manual pode quebrar atualizações por Git.

Para conferir os tamanhos sem apagar nada, execute no console:
```sh
du -sh /home/container/.git /home/container/node_modules /home/container/.npm /home/container/bot/node_modules /home/container/bot/sessao /home/container/bot/data /home/container/bot/backups /home/container/bot/logs 2>/dev/null
```

Set `BOT_MEMORY_PROFILE=low`, `BOT_LOG_RETENTION_DAYS=2` and `BOT_BACKUP_KEEP=1` in `/home/container/.env`. Keep `BOT_BACKUP_CLOUD_KEEP=7` so the remote confirmed copies remain independent from the one local VPS copy.

```powershell
cd bot
npm.cmd install
copy .env.example .env
notepad .env
```

Preencha `.env` com:

- `SUPABASE_URL`: URL do projeto;
- `SUPABASE_SERVICE_ROLE_KEY`: chave privada do servidor. Nunca envie ao navegador nem ao GitHub;
- `BOT_ADMIN_USER_ID`: UUID de um `admin` ou `operator` ativo;
- `BOT_WORKER_ID`: identificador estável, por exemplo `pc-leilao-01`;
- `WHATSAPP_SESSION_DIR`: pode apontar para a sessão Baileys já usada pelo leitor antigo;
- `BOT_HEARTBEAT_SECONDS`: padrão recomendado `12`;
- `BOT_QR_TTL_SECONDS`: padrão recomendado `90`.

Exemplo reaproveitando a sessão existente:

```env
WHATSAPP_SESSION_DIR=C:/Users/Admin/Documents/LeilaoPokemon/leitor-whatsapp/sessao
```

Antes da primeira instalação, feche `monitor.mjs` e qualquer outra instância do Baileys que use a mesma sessão. Duas instâncias podem gerar `440 connectionReplaced`.

## Atualizar o bot instalado

Quando o painel receber uma função nova do bot, atualize o código do PC antes de usar essa função. Para o suporte de logout completo da sessão WhatsApp, na pasta do repositório execute:

```powershell
git pull origin main
cd bot
npm.cmd install --omit=dev
Get-ScheduledTask -TaskName PokemonLeilaoWhatsAppBot -ErrorAction SilentlyContinue | Stop-ScheduledTask
Start-ScheduledTask -TaskName PokemonLeilaoWhatsAppBot
```

A versão que suporta **logout completo da sessão Baileys** é `0.2.4` ou superior. O painel mostra a versão do worker na Central/Operação.

## Instalar em segundo plano no Windows

Abra PowerShell na pasta `bot` e execute:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\install-service.ps1
```

O instalador:

- solicita UAC uma vez;
- verifica Node/npm e dependências;
- cria a tarefa `PokemonLeilaoWhatsAppBot`;
- inicia o supervisor escondido;
- configura inicialização automática no reboot/login;
- configura reinício pelo Task Scheduler se o supervisor encerrar;
- preserva a sessão Baileys existente.

O próprio `service.mjs` também reinicia o processo `index.mjs` quando ele cai. O erro 440 é tratado como exceção: ele não entra em loop brigando com outra instância.

Logs básicos ficam em:

```text
bot/logs/bot-service.log
```

Ao passar de aproximadamente 10 MB, o arquivo é rotacionado para `bot-service.previous.log` na próxima inicialização.

## Remover o serviço

```powershell
.\uninstall-service.ps1
```

Isso remove somente a tarefa agendada. `.env`, sessão Baileys e logs não são apagados.

## Uso manual / diagnóstico

Para rodar o supervisor visivelmente:

```powershell
npm.cmd start
```

Para rodar apenas o bot antigo em primeiro plano:

```powershell
npm.cmd run start:foreground
```

Não rode o serviço e `start:foreground` ao mesmo tempo usando a mesma sessão.

## Status e QR no painel

Abra `/whatsapp` no painel.

O worker envia heartbeat aproximadamente a cada 10–15 segundos. O painel considera o PC/worker offline quando o heartbeat fica antigo; ele nunca finge que consegue ligar um computador desligado.

Quando o Baileys pedir autenticação:

1. o supervisor publica somente o payload temporário do QR e sua representação visual;
2. o painel mostra o QR somente para `admin`/`operator`;
3. o QR expira automaticamente;
4. ao conectar, `qr_payload`/QR visual são apagados;
5. credenciais completas da pasta de sessão nunca são enviadas ao Supabase.

O painel oferece:

- **Reconectar** — reinicia a conexão Baileys sem reiniciar o Windows;
- **Desconectar** — para a conexão, mantendo o supervisor vivo para receber um futuro Reconectar;
- **Sincronizar grupos** — pausa o bot brevemente, sincroniza os grupos disponíveis no Supabase e retoma a conexão.

## Arquitetura

```text
Painel Next.js / Vercel
→ Supabase
→ supervisor local (service.mjs)
→ bot Baileys (index.mjs)
→ WhatsApp
→ votos
→ Supabase
→ painel
```

O Baileys precisa de processo persistente e não deve rodar permanentemente em função serverless.

## Aviso

Baileys é uma integração não oficial com o WhatsApp. Use um número separado quando possível e mantenha o volume de automação moderado.

## Estado de manutenção — 2026-10-25

Migrations de participantes, avisos, limpeza 12h/prune 7d e backup já registradas no PokemonLeilao; detalhes e versões remotas em [13_MIGRATION_AUDIT.md](../docs/agent/13_MIGRATION_AUDIT.md). Não reaplicar a lista antiga. O intervalo principal do bot e a consulta de comandos do supervisor são de cinco segundos.

A limpeza atual pode remover pós-venda pendente antes dos lembretes de sete dias. O backup existente no dia não prova cobertura de toda exclusão posterior. Falhas de anúncio final e concorrência entre ticks da abertura também estão documentadas em [11_PENDING_WORK.md](../docs/agent/11_PENDING_WORK.md). Nada disso foi alterado nesta revisão documental.

Log Ingestion mostrado no painel em 2026-10-25: 0,86/1 GB. Não iniciar/reiniciar o bot nem disparar backups/testes apenas para conferir migrations; usar metadados pontuais. Logs locais do terminal e linhas da tabela auction_events não são a mesma métrica de ingestão dos serviços Supabase.

## Correções do bot 0.2.6 — @all nativo

A abertura agora envia `mentionAll: true`, com validação de administrador para grupos acima de 32 participantes. Sem permissão ou metadata confiável, o bot envia aviso simples sem @all e explica no log. Não concede admin automaticamente. Atualize/reinicie o processo na janela operacional adequada para carregar a versão nova; arquivos atualizados não mudam um processo Node já aberto. Não se garante alerta sonoro a quem silenciou @all.


## Bot 0.2.7 — encerramento comum e recuperação

- Novo finalizador por lote e outbox whatsapp_auction_notices: fecha no prazo do banco e entrega resultados espaçados por pelo menos 15s/grupo, com locks, retry e messageId estável.
- Após publicação completa de uma fila com ends_at, resumo com @all nativo e horário de Brasília. Falha de metadata/permissão mantém o aviso pendente; não informa sucesso sem a menção solicitada.
- Supabase: fetch com timeout real e circuito de recuperação para fundo; erros HTML resumidos e repetidos no máximo uma vez por minuto/escopo. RPCs de lance e resolução do participante não são bloqueados apenas porque um heartbeat falhou. Sem replay automático de escritas.
- Backup: snapshot consistente, leitura em blocos de 262144 caracteres e upload Gzip. No perfil de baixa memória, a mesma cópia compactada é usada no disco e na nuvem. A limpeza reconhece `.json` e `.json.gz`.
- É preciso carregar a nova versão do supervisor e do processo filho; a API bloqueia novo horário comum enquanto o worker mais recente ainda informa versão anterior a 0.2.7. Não iniciar um segundo bot sobre a mesma sessão. Nenhum envio WhatsApp de teste foi feito nesta implementação.

## Diagnósticos no painel — 0.2.8

Reabra o supervisor e seu filho após atualizar os arquivos. O heartbeat existente carrega `operational_health` apenas quando muda: backup automático (em preparo/concluído/falha), recuperação do acesso ao banco e último diagnóstico de @all da abertura. Falhas dos avisos duráveis também guardam mensagem curta; entrega confirmada limpa o erro. Sem um segundo processo, timer de telemetria ou envio de mensagens para testar. Migration `20261025073504_operation_health_and_notice_errors.sql` deve estar aplicada antes de iniciar 0.2.8.

## Quiz/brindes — 0.2.9

Requer migration 20261025080442. Mensagem original das novas enquetes é persistida para descriptografia após reinício. Resposta correta de participante elegível disputa um claim atômico; outbox anuncia nome e prêmio, com menção quando resolvida. Primeiro confirmado permanece vencedor após alteração/retirada. Enquetes legacy não são apuradas. Sem nova rotina de polling ou auditoria por voto errado. Reabrir supervisor e filho atualizados antes de criar jogos; não iniciar segunda instância.

## Atualização 0.2.10

Ciclo do scheduler sem sobreposição: abertura lenta precisa terminar antes de um tick posterior seguir para publicações. Dependências corrigidas e dois testes de regressão novos. Reabra supervisor/filho após atualizar o código; não abra uma segunda instância com a mesma sessão. Estado atual no [documento 18](../docs/agent/18_RELIABILITY_AND_UI_REVIEW.md).
