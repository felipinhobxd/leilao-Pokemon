> Atualização posterior: acesso pelo navegador e reparo do banco concluídos; backup atômico confirmado e conferido. Ver [documento 46](46_BOUNDED_BACKUP_LIVE_REPAIR.md). O bloqueio descrito abaixo é histórico.

# Reparos adicionais — 12/12/2026

## Resultado confirmado
- Bot atualizado para 0.2.26, com supervisor e filho locais recarregados preservando a sessão.
- Bot recebendo e gravando votos, alterações, retiradas e arremates reais. Três avisos por redução resultaram na notificação administrativa prevista, sem teste manual enviado pelo agente.
- Consulta às três notificações recentes de arremate: sent_at preenchido, attempts=1, last_error=null.
- Nenhum dispatch com status failed na consulta das 18h48 aproximadamente.
- Backlog obsoleto de 06–07/12 arquivado, com mensagens originais e manifesto SHA-256, em bot/data/vote-archive/2026-12-12-obsolete-poll. As três consultas (ID principal, remoto e brinde) confirmaram ausência da publicação. Sem replay ou alteração de resultado financeiro.

## Backup
- Corrigidos limites de exportação e restauração de 100 MB para 256 MiB. Recibos reais de 01/12 já registravam 110 MB; portanto o limite antigo era insuficiente.
- Bot passa a guardar blocos UTF-8 em Buffer, evitando acumular duas cópias UTF-16 grandes no heap. API textual existente preservada. Blocos de snapshot imutável podem ser relidos até três vezes; preparação e gravações de negócio não são repetidas automaticamente.
- Cópia emergencial local concluída: 22 tabelas, 109.458 registros, 124.408.499 bytes no JSON e 15.792.706 bytes comprimidos. Todos os arquivos de tabela tiveram contagem e SHA-256 conferidos.
- Local: bot/backups/emergency-20261212-repair/recovery.json.gz. Manifesto, tabelas individuais e arquivo de recuperação acompanham a cópia.
- Upload privado retornou sucesso: business-backups/emergency/2026-12-12T21-38-49-915Z.json.gz.
- A tentativa de conferência por download retornou HTTP 544 DatabaseTimeout, confirmado no corpo JSON. Portanto a integridade remota ainda não foi comparada à cópia local. SHA-256 local do gzip: 690d3b190775da61c1b0747316afcbcb064c6a41eddb5c253ce337c3640000d1.
- Esta cópia emergencial é NÃO ATÔMICA: tabelas foram lidas em momentos diferentes durante o leilão. Não recebe recibo de limpeza nem substitui uma exportação consistente. Nenhuma limpeza foi liberada.
- Exportação atômica continuou falhando com timeout, e uma tentativa encontrou backup_busy sem export visível após a chamada. Isso é compatível com trabalho concorrente não confirmado, mas o diagnóstico de locks/CPU requer SQL interno. Não foram cancelados processos do banco nem reiniciado o projeto.

## Resiliência
- Erro de transporte ao consultar carta/grupo/leilão passa a preservar sua causa em vez de virar falsamente card_not_found/auction_not_found.
- Falhas temporárias de banco não esgotam o limite de cinco tentativas de publicação. Falhas permanentes de envio mantêm esse limite. Falhas ao persistir o retry agora são reportadas.
- Circuito de indisponibilidade cobre todos os HTTP 5xx, incluindo o 544 específico do Supabase.

## Site e dependências
- Next.js 16.4.3 → 16.4.6: correções de segurança oficiais de novembro.
- unzipper 0.12.5 e glob 14.0.6 fixados por overrides, preservando ExcelJS 4.4.0. Exportação/importação de Excel validada por round trip.
- ExcelJS usa carregamento nativo no servidor para evitar que uma integração opcional de S3 seja exigida pelo empacotador.
- ws do bot 8.21.3 → 8.23.2, corrigindo esgotamento de memória por respostas pong.
- Auditoria de dependências de produção: zero vulnerabilidades tanto na raiz quanto no bot.
- 188 testes raiz e 179 bot aprovados; TypeScript e build Next.js aprovados. Sem push/deploy do site nesta sessão.

## Acesso ao Supabase e limite restante
- Conta felipinho: PokemonLeilao (gsyuoggymjdzxibfujyv); conta vecoskif: Estudos vcnp.
- A pedido do operador, permissão SOMENTE do Supabase passou para Perguntar sempre e depois Permitir leituras e perguntar antes de alterações. Nenhuma mudança global ou ampliação dos scopes OAuth.
- A configuração foi verificada, mas execute_sql e diagnóstico interno continuam retornando ProtocolError -32600: You do not have permission to perform this action, inclusive para SELECT 1, após o operador informar reconexão.
- O acesso visual também foi interrompido pela ferramenta por não conseguir identificar a URL do navegador com segurança. Não se tentou contornar esse bloqueio.
- REST e Storage do projeto apresentaram 503/521/544, reset e timeout. O status geral do Supabase estava operacional. O erro 544 do Storage informa explicitamente timeout de conexão com Postgres; isso exige inspeção de conexões/consultas/recursos do projeto antes de escolher uma correção de servidor.
- Comparação de rotas/conexões locais não estabeleceu causa em DNS ou seleção de família; não houve alteração de DNS, VPN, TLS, firewall ou configuração de rede do computador.

## Próximo passo bloqueado
Restabelecer o acesso interno do plugin ao projeto, consultar pg_stat_activity/pg_locks e consumo de recursos, corrigir a causa dos timeouts e validar uma exportação atômica com recibo remoto. As correções locais e a cópia emergencial estão concluídas; o reparo do servidor e a validação visual do painel não foram concluídos.

Fontes oficiais: https://supabase.com/docs/guides/storage/debugging/error-codes ; https://supabase.com/kb/troubleshooting/http-status-codes ; https://nextjs.org/blog/november-2026-security-release ; https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages ; https://github.com/websockets/ws/security/advisories/GHSA-37g9-w4hg-h9qr
