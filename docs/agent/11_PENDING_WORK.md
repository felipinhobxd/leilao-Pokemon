> Publicação autorizada e integração sobre main atual: [documento 47](47_GITHUB_RELEASE_AND_DATABASE_ALIGNMENT.md). 435 testes locais, dez suítes SQL e build aprovados. Auditoria de presença e retenção após encerramento alinhadas no banco; backup reconhecido pelo supervisor. Conferir CI/deploy no commit publicado. Entradas anteriores são histórico.

> 12/12/2026, reparo ativo e backup confirmado: [46_BOUNDED_BACKUP_LIVE_REPAIR.md](46_BOUNDED_BACKUP_LIVE_REPAIR.md). Bot 0.2.27 conectado, votos reais processados e fila sem pendências; snapshot atômico de 131,8 MB enviado, confirmado e baixado para conferir integridade. Duas migrations específicas instaladas; 369 testes + nove suítes SQL e build aprovados. Site sem deploy nesta investigação. Entradas anteriores são histórico.

> 12/12/2026, reparos adicionais: [45_BACKUP_AND_REPAIR_FOLLOWUP.md](45_BACKUP_AND_REPAIR_FOLLOWUP.md). Backup emergencial privado criado (22 tabelas/109.458 registros), limite/memória corrigidos, dependências sem alertas, build e 367 testes aprovados. Servidor Supabase ainda intermitente e SQL do plugin negado; limpeza continua protegida. Sem deploy do site.

> 12/12/2026: pendências atuais de votos/backup/Supabase em [44_VOTE_RECEIVE_AND_SUPABASE_INVESTIGATION.md](44_VOTE_RECEIVE_AND_SUPABASE_INVESTIGATION.md). Correções locais ativadas, votos e arremate reais confirmados; diagnóstico interno do banco e backup ainda pendentes.

# 11_PENDING_WORK — Trabalho pendente

> 25/11/2026: iniciador Windows implementado e validado localmente;
> [documento 43](43_WINDOWS_BOT_LAUNCHER.md). Bot 0.2.25 em disco, sem reinício da
> instância antiga. Não reaplicar pendências históricas abaixo por iniciativa própria.

> Revisão de 26/10 em quatro fases: [27_PHASED_REVIEW_FIXES.md](27_PHASED_REVIEW_FIXES.md). Fase 1 implementada no código + RPC; processos reais preservados. Fases 2 (consulta de grupo → falso envio), 3 (brindes pausados bloqueiam seguintes) e 4 (confirmação pendente prende cadastro) aguardam autorização individual. Não executar os três itens em lote.

> Estado atual consolidado: [19_SETTLEMENT_PROTECTION_AND_RECOVERY.md](19_SETTLEMENT_PROTECTION_AND_RECOVERY.md) e [18_RELIABILITY_AND_UI_REVIEW.md](18_RELIABILITY_AND_UI_REVIEW.md), bot 0.2.10, Next.js 16.4.3. Seções de versões anteriores abaixo são histórico; não reaplicar migrations ou instruções antigas automaticamente.


> Última atualização: 2026-10-25
> Escopo desta sessão: conferir migrations e atualizar documentação, preservando a cota de Log Ingestion. Nenhuma correção funcional ou migration foi aplicada.

## P-13 — Conferência das migrations: concluída

As migrations antes listadas como pendentes já constam no histórico de produção. São 67 registros remotos e 59 arquivos locais correspondentes por nome. Há versões diferentes e oito registros remotos adicionais; detalhes em [13_MIGRATION_AUDIT.md](13_MIGRATION_AUDIT.md).

Confirmados no catálogo: limpeza 12h/prune 7d, helper com lote bigint, comandos de participantes e redução, estatísticas/change_kind do dashboard, limite 200, remoção da tabela de IA e configuração do backup mais recente. Não executar novamente a lista antiga nem reparar timestamps automaticamente.

Os antigos nomes de 05/10 da limpeza/remoção foram substituídos pelos arquivos de 06/10 existentes no repositório. A correção do backup de 10/10 também está registrada remotamente (20261010192429).

Limite da conclusão: correspondência de histórico por nome + metadados/trechos efetivos; não foi feita comparação byte a byte de todos os SQLs ou smoke de leilão real.

## P-17 — Retenção da auditoria/cache e backup: implementação registrada

- Prune 7d: local `20261008230000_prune_audit_and_commands.sql`, remoto **20261009001546**.
- Backup limitado à janela de auditoria/cache: local `20261010100000_bound_backup_audit_export.sql`, remoto **20261010192429**.
- Configuração efetiva do backup confirmada: 55s / 32MB; índices created_at presentes.
- Não executar backup/cleanup para provar aplicação; já foram confirmados por metadados. O incidente de 08/10 e a estimativa de 39k eventos pertencem ao histórico, não a uma contagem atual de produção.

## Riscos identificados na análise — ainda não corrigidos

| ID | Prioridade | Pendência / evidência |
|---|---|---|
| P-18 | Alta | Limpeza 12h de leilão terminal apaga compras/pagamentos/entregas sem preservar pendência; lembrete padrão exige 7d. Avaliar retenção separada do pós-venda, preservando a decisão de limpeza do operador. Código: cleanup_old_auctions e bot/payment-reminder.mjs. |
| P-19 | Implementado | Recibo de upload confirmado e hash de todas as linhas afetadas; divergência/ausência de cópia adia a limpeza. Documento 22. Supervisor ativo precisa carregar código novo em reinicialização planejada; não reiniciado nesta tarefa. |
| P-20 | Concluído para finalização agendada | Bot 0.2.7 finaliza em lote e registra resultado na outbox transacional, com entrega persistente/retry e intervalo de 15s. Não unifica notificações imediatas de ARREMATE. |
| P-21 | Média | openingBusy retorna imediatamente ao próximo tick; abertura que dura mais de 5s pode não bloquear dispatch de outro tick. Avaliar Promise compartilhada ou exclusão do ciclo inteiro. Cenário inferido do código, sem reprodução WhatsApp. |
| P-22 | Média | doctor valida presença parcial, trata respostas não-404 como tabela presente, usa select=id para payment_reminders e não aceita SUPABASE_SECRET_KEY como o backend. Fortalecer diagnóstico sem loops. |
| P-23 | Média | Snapshots limitados podem gerar relatório parcial; backup limita drafts/quick polls e não inclui bytes de imagens/sessão. Tornar limites explícitos e testar recuperação. |
| P-24 | Baixa | Histórico remoto inclui global_warnings_fk_indexes sem arquivo local dedicado; índices existem em produção. Avaliar versionamento desses índices em trabalho de banco separado, sem reaplicar história antiga. |

Os itens P-18 a P-24 são registros de revisão, não autorização para alterar produção automaticamente.

## P-25 e P-26 — Implementados em 2026-10-25

| ID | Prioridade | Estado / plano |
|---|---|---|
| P-25 | Concluído no código | Fila compartilhada de duas prévias, placeholders, entrega progressiva, liberação/cancelamento, limite 200 e coordenação com salvamento/publicação. Testes unitários + navegador isolado com 200 fotos sintéticas de 12 MP; sem reprodução com os arquivos reais no Brave. |
| P-26 | Concluído no código | @all nativo com mentionAll preservado até o envio e serializador; permissão admin para grupos >32 e fallback explícito. Bot 0.2.6. Recebimento real/conta admin dependem do ambiente do operador. |

Implementação, evidência e limites da validação em [14_FRONTEND_AND_MENTIONS_PLAN.md](14_FRONTEND_AND_MENTIONS_PLAN.md). Após o diagnóstico, o operador autorizou implementar os dois itens e publicar no GitHub. Código e docs atualizados; nenhum envio WhatsApp ou consulta ao Supabase.

## P-27 — Concluído: publicação acima de 100 cartas

Migration 20261025054810 corrigiu o guard da RPC instalada de 100 para 200, sem mudar dados ou grants. Constraint/código local já aceitavam 200. Teste SQL ampliado para limites e idempotência; validação isolada e confirmação de catálogo em produção. Detalhes em 13_MIGRATION_AUDIT.md. Limite continua 200 itens por fila, incluindo brindes.

## Log Ingestion — restrição atual

Última leitura do Dashboard em 2026-10-25, após P-27: **0,88/1 GB**, valor arredondado do ciclo. Evitar polling extra, consultas repetidas, backups manuais ou testes de carga na produção. Nesta revisão houve leitura do histórico e uma consulta SQL de catálogo; nenhuma medição exata do delta de ingestão. Não há garantia sobre tráfego dos processos já ativos.

O antigo 0,96/1 GB e estimativas de MB/dia são históricos e não devem ser tratados como medição atual. Limpar auction_events não estorna Log Ingestion. Ver [10_SECURITY_AND_PERFORMANCE.md](10_SECURITY_AND_PERFORMANCE.md).

## Decisões encerradas

- **P-14 — Electron/.exe: cancelado pelo operador em 2026-09-29.** Projeto segue web + bot. Não reabrir por iniciativa do agente.
- **P-15 — IA/OCR de cartas: removido pelo operador em 2026-10-05.** Cadastro manual. A tabela histórica foi removida; não reintroduzir.

## Validações ainda não realizadas

Smokes reais de WhatsApp, pausa/retomada, dois ciclos de avisos, suspensão/expiração, Excel visual e recuperação de backup exigem sessão operacional própria. A existência de migrations não comprova esses fluxos. Não executá-los nesta tarefa documental.

## P-28 — Concluído: botão para excluir todos os encerrados

Solicitação explícita do operador substituiu a proposta de preservar pós-venda nesta etapa. Admin deve digitar duas frases; UI/API/RPC verificam ambas. Exclui sold/closed/cancelled e dependências, inclusive pendências financeiras; preserva open/draft/review e filas futuras. Operação transacional/idempotente por eventId e auditoria resumida. Migration 20261025055529 instalada/registrada e conferida sem exclusão de dados reais. P-18 permanece como decisão futura, não implementar a proteção de pós-venda por iniciativa própria.


## P-29/P-30/P-31 — implementação 0.2.7

P-29: horário absoluto comum, mensagem com @all após a última publicação e resultados espaçados. P-30: backup em snapshot/blocos com link privado/Gzip, sem limite de resposta grande da Vercel. P-31: timeout real do heartbeat, recuo de consultas durante indisponibilidade e saneamento de HTML/repetição no terminal. Não garante uptime do Supabase nem entrega exatamente uma vez no WhatsApp (messageIds estáveis mitigam repetição).

P-18/P-19/P-21/P-22/P-23/P-24 continuam conforme decisões anteriores; não ampliar escopo automaticamente. Histórico com mais de 41k eventos em 7d foi contado nesta tarefa para diagnosticar o backup, não durante a antiga revisão documental.

## P-32 — Saúde da operação e revisão UI/UX (concluído)

Autorizado pelo operador: diagnóstico no painel, recuperação segura de avisos, visual/acessibilidade. Implementado em 0.2.8, migration instalada, testes e evidência em documento 16. Sem polling novo, retry automático de cartas, mudança na retenção ou execução de exclusões/mensagens reais. Teste automático de acessibilidade não certifica todos os estados dinâmicos ou uso por leitor de tela real.

## P-33 — Quiz e brindes com vencedor (concluído)

Uma correta configurável, Quiz separado na área e no lote, primeiro acerto confirmado imutável, anúncio durável com nome/prêmio/menção. Migration instalada, bot 0.2.9, rascunhos e APIs atualizados. Documento 17 registra testes e limites de ordem de chegada. Legados publicados não convertidos; sem prêmio ou mensagem real durante a implementação.

## Revisão 0.2.10

P-21 resolvido por ciclo assíncrono compartilhado; P-22 resolvido no doctor. P-23 recebe limites visíveis e ensaio de restauração operacional descartável, sem ampliar cobertura do backup. Problemas novos de retry/leader/fotos/autosave/UI/dependências resolvidos conforme documento 18. P-18/P-19 e decisões de exclusão/retencão permanecem explícitos, sem alteração automática.


## Atualização autorizada — proteção financeira e recuperação (documento 19)

P-18: resolvido conservadoramente na limpeza automática e no botão de encerrados, que agora preservam todo leilão com compra vinculada, mesmo pago. Exclusão individual e Excluir TUDO continuam explícitas/destrutivas. Essa nova autorização substitui as decisões históricas de não mudar a limpeza. P-23: removidos limites de drafts/quick polls, preservadas todas as colunas dos lembretes/jogos, pacote de imagens opcional e ensaio das 22 tabelas em schema isolado; promoção operacional em produção/Auth/sessão seguem fora do pacote. P-19 continua aberto. Detalhes e limites no documento 19.

## P-19 — Cobertura confirmada antes da limpeza

[22_BACKUP_COVERAGE_BEFORE_CLEANUP.md](22_BACKUP_COVERAGE_BEFORE_CLEANUP.md): implementado com recibo privado, confirmação após upload, proteção contra mudanças posteriores e comparação atômica. Sem novos backups por tentativa ou reinício do bot. Esta autorização substitui a pendência histórica acima.

## Diagnóstico de backup/limpeza — concluído

[23_BACKUP_PROTECTION_PANEL.md](23_BACKUP_PROTECTION_PANEL.md): confirmação do objeto e validade separadas do resultado histórico da limpeza, sem polling novo. Retomada controlada do supervisor e primeira confirmação real são a próxima fase proposta; não executadas por inferência do backlog.

## Retomada e primeira confirmação — concluídas

[24_SAFE_RESUME_AND_FIRST_CONFIRMED_BACKUP.md](24_SAFE_RESUME_AND_FIRST_CONFIRMED_BACKUP.md): três etapas autorizadas concluídas; supervisor conectado e snapshot real confirmado após correção de custo de memória/blocos. Falha antiga de publicação não foi reenviada. Sem fase nova automática.

## Decisão posterior do operador — retenção financeira automática

[25_AUTOMATIC_CLEANUP_ALL_OUTCOMES.md](25_AUTOMATIC_CLEANUP_ALL_OUTCOMES.md): preservação automática de compras substituída por exclusão de todos os resultados elegíveis após 12h do envio, com backup integral e manifesto financeiro. P-18 passa a ser decisão consciente de retenção do operador; não reintroduzir preservação automática de compras por inferência de MD histórico. Botão manual mantém regra própria.
