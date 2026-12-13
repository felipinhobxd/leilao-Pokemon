# 10_SECURITY_AND_PERFORMANCE — Segurança e performance

> Estado atual consolidado: [19_SETTLEMENT_PROTECTION_AND_RECOVERY.md](19_SETTLEMENT_PROTECTION_AND_RECOVERY.md) e [18_RELIABILITY_AND_UI_REVIEW.md](18_RELIABILITY_AND_UI_REVIEW.md), bot 0.2.10, Next.js 16.4.3. Seções de versões anteriores abaixo são histórico; não reaplicar migrations ou instruções antigas automaticamente.


> Área: Segurança + Performance
> Escopo: Auth, RLS, secrets, riscos de exposição; gargalos, concorrência, memória
> Última atualização: 2026-10-25
> Fonte principal: `lib/backend.ts`, `lib/supabase-server.ts`, `lib/rate-limit.ts`, `lib/purge.ts`, `bot/session-guard.mjs`, `.github/workflows/ci.yml` (CI de segurança dos commits), `supabase/migrations/*security*`

## SEGURANÇA

### Autenticação e autorização
- Painel: Supabase Auth (JWT) + `authorize()` (`lib/backend.ts`) valida `admin_profiles` (role `admin`/`operator`, `active`). `getClaims` verifica assinatura local (JWKS) com fallback HS256.
- API nunca expõe service role ao cliente: `lib/supabase-server.ts` é server-only; chaves públicas vão em `lib/supabase.ts` (publishable key).
- RLS: staff_read por policy em todas as tabelas de leitura autenticada; anon sem acesso; escrita só via service_role/RPCs (ver `03_DATABASE.md`).
- Bot: service_role só no `bot/.env` local (gitignored); painel controla o bot APENAS via `whatsapp_bot_commands` (claim único).

### Segredos e tokens
- `.env.local` é gitignored (verificado); migrations nunca contêm segredos. O sistema de reconhecimento (e seu segredo compartilhado) foi REMOVIDO em 2026-10-05 — o único par de chaves que resta é o do Supabase.

### Endurecimentos já implementados (histórico de commits `security:*`)
- Cleanup de sessão do WhatsApp restrito ao diretório do bot (ace0d308/766a57e7).
- Rate limit em `/api/cards/image/authorize`: 50 req/min/usuário (Redis se `REDIS_URL`, senão in-memory) — protege cota de URLs assinadas do Storage.
- Purge "Excluir TUDO": frase em 2 passos validada UI→API→RPC.
- Auditoria append-only (`immutable_audit`) — elimina/recria só dentro de purge/limpeza.

### Riscos de exposição / SSR
- API routes: segredos só em `runtime nodejs` handlers — o módulo usa `server-only`; não importar valores de supabase-server/backend no cliente (imports exclusivamente de tipos são apagados).
- QR do WhatsApp: só operador ativo vê; workers desconectados não expõem QR stale (testado em `tests/whatsapp-status.test.mjs`).
- `NEXT_PUBLIC_*` limitado às chaves públicas Supabase.
- Risco residual: Baileys é não-oficial (ban do número é risco de negócio, não de dados).

## PERFORMANCE

### Medidas de RAM/CPU (motivo: PC do operador, Windows)
- Bot: heap do filho configurável por perfil de recurso; padrão preserva 384 MiB, perfil low-memory usa 160 MiB + semi-space de 4 MiB; restart noturno (`BOT_NIGHT_RESTART_HOUR=4`). Caches voláteis são limitados por perfil e a fila de votos durável mantém seus próprios limites/proteções.
- Preview de fotos no wizard reduzido a ~560 px (evita freeze com 20–50 fotos); uploads com concorrência 3 e lote de autorização 12.
- Upload de imagens em lote com dedup + progresso incremental (falha não trava o lote).

### Concorrência e idempotência (o projeto inteiro é construído sobre isso)
- RPC: advisory lock por eventId + cache `processed_commands` (anti-replay/anti-duplicação).
- Claim de dispatch: lock com heartbeat; recovery de stale lock; backoff de retry até ~23 min.
- Votos: `whatsapp_vote_state` + guard `stale_event` (ordem dos votos do participante respeitada mesmo após reconexão).
- Notificações aos admins: `sent_to` por admin (retry parcial não duplica).

### Gargalos / operações caras conhecidas
- `read_auction_snapshot` tem LIMITs por tabela: compras 10k, lances 50k, eventos 5k etc. Ao ultrapassar os limites, o Excel pode ser parcial; não é um dump irrestrito.
- Excel export gera arquivo completo em memória (ExcelJS) — ok no volume atual.

### Riscos de duplicação (invariantes a preservar)
- Envio de lote: dispatch claim + event-id estável (`dispatch-id.mjs`) — jamais publicar 2× a mesma fila.
- Lances: eventId do voto determinístico por (poll, participante, ts, valor).
- Avisos/notificações: UNIQUE(external_event_id) nas 3 tabelas + early-return do RPC.

### Pontos sensíveis de performance para o futuro
- Snapshots: se crescerem, paginar/materializar.

## Log Ingestion — restrição operacional atual

- Em 2026-10-25 o painel da organização mostrou **0,86/1 GB** no ciclo corrente; o antigo 0,96/1 GB é histórico. Valores arredondados, sem previsão de esgotamento validada.
- Não confundir Log Ingestion dos serviços com `auction_events`, Log Query ou egress. Excluir linhas de negócio não desfaz ingestão contabilizada.
- Nesta conferência: histórico de migrations no Dashboard e **uma consulta SQL de catálogo**, sem dados de negócio, Logs Explorer, carga, backups ou iniciar bot/painel. Não se mediu custo exato por operação.
- Evitar polling adicional, diagnósticos repetidos e testes no projeto vivo. Fazer testes de SQL/concorrência no Postgres do CI. Não desligar auditoria ou proteções para economizar.
- Polling observado no código: bot/comandos 5s; heartbeat 10–15s; painel fallback 30s e debounce Realtime 5s. Essa configuração não garante ficar abaixo de 1 GB, pois o volume depende da operação e dos serviços. As estimativas antigas de MB/dia não são medições atuais.
- [Documentação oficial de Logs Ingest](https://supabase.com/docs/guides/platform/manage-your-usage/logs-ingest).

## Diagnóstico sem polling adicional — 0.2.8

A área /api/operations só consulta ao clique. Buscas do painel são locais. Telemetria pequena via heartbeat existente somente quando o conteúdo muda; sem timer/realtime/tabela de logs novos e sem ingestão de logs detalhados. Leituras limitadas por coluna/quantidade, respostas sem QR/URLs assinadas/credenciais; provider HTML e URLs em erros são omitidos. Retry exige admin/operator e compare-and-set sem tocar envio ativo/entregue. Não houve backup grande, publicação de mensagens ou inicialização de bot nesta mudança. Última medição de quota anterior era 0,88/1GB, arredondada/atrasada; não é consumo medido desta mudança nem garantia de não exceder a franquia.

## Jogos 0.2.9

Resposta e secret da enquete ficam server-side; authenticated perde SELECT direto da tabela, APIs autorizadas retornam só campos públicos da administração. RPCs invoker/service-only, participante/grupo elegíveis e lock de vencedor. Cache 200, reutiliza scheduler, votos errados sem RPC/auditoria, um evento por prêmio. Nenhuma carga de votos, backup grande ou mensagem de teste em produção. Não garante franquia futura de logs; medição anterior 0,88/1GB era arredondada/atrasada.


## Perfil de baixa memória — Wispbyte 512 MiB

`bot/resource-profile.mjs` detecta cgroup v1/v2 e seleciona automaticamente o perfil low-memory em limites de até 768 MiB. O operador pode forçar o perfil com `BOT_MEMORY_PROFILE=low`. O processo filho recebe limites de heap/semi-space; os caches voláteis de contatos, metadados de grupos, enriquecimento de identidade e mensagens de enquete têm limites menores. O cache de nomes usa o mesmo caminho limitado tanto para eventos de contato quanto para nomes vindos de mensagens.

A fila persistente de votos, a proteção de finalização e os backups não são desativados nem têm seus limites reduzidos por esse perfil. O processo escreve métricas locais periódicas `[memória bot]` (RSS, heap, external e ArrayBuffers). O limite de heap do V8 não é um limite de RSS do contêiner; a disponibilidade com 512 MiB depende do volume real e deve ser verificada durante leilões e backups.


## Armazenamento restrito — VPS Wispbyte (1 GiB)

No perfil low-memory, o logger local retém 2 dias por padrão e o backup no disco mantém apenas 1 cópia local. A cópia confirmada no Supabase Storage mantém retenção independente e é a recuperação principal fora do VPS. As filas de votos pendentes e a sessão Baileys não são apagadas automaticamente por otimização de espaço. O checkout do Git e os diretórios `node_modules` também contam na quota; o comando de inicialização recomendado evita instalar dependências do Next.js na raiz, pois o painel está na Vercel.

O limite de disco precisa ser medido no painel do provedor: `statfs` pode refletir o filesystem compartilhado do contêiner, não necessariamente a quota lógica do servidor.
