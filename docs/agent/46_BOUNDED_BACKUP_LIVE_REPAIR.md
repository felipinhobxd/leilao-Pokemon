# Reparo do backup e conferência real — 12/12/2026

Este documento substitui o bloqueio de acesso/backup registrado nos documentos 44 e 45. Projeto PokemonLeilao: `gsyuoggymjdzxibfujyv`. Horários locais de Brasília; timestamps das evidências em UTC.

## Resultado operacional

- Bot 0.2.27 ativado, WhatsApp conectado, sessão preservada. Supervisor PID 7416 e filho PID 1996 na conferência; não iniciar outra instância em paralelo.
- Após a ativação, seis votos legítimos recebidos, decifrados e processados, com registros de maior lance. Nenhum voto de teste ou mensagem de teste foi enviado pelo agente.
- Conferência do worker por REST e SQL: `connected`, versão 0.2.27, heartbeat recente, `votes.pending=0`, `votes.review=0`, sem problema de armazenamento da fila.
- O status de tentativa antiga de backup do supervisor pode permanecer como falha até o próximo tick de backup, respeitando o cooldown de 30 minutos. O recibo consultado por `get_operation_backup_status()` é a autoridade da cópia atual, já `confirmed`; não adulterar o histórico de tentativa para esconder uma falha anterior.
- Site publicado respondeu e apresentou o acesso administrativo. Esta sessão do navegador não estava autenticada no painel do leilão, portanto não houve conferência visual dos lances dentro do painel. O caminho WhatsApp → bot → banco foi comprovado com tráfego legítimo.

## Diagnóstico do banco

- Acesso pelo navegador Supabase finalmente disponível; consultas internas e advisors executados no projeto correto. O plugin continua negando SQL apesar das permissões e reconexões anteriores. Nenhuma permissão adicional foi aberta.
- A função remota antiga tinha `statement_timeout=300s` e construía múltiplas representações integrais de um JSON já superior a 100 MB. O cliente tinha limite antigo de 100 MB. Logs do Postgres mostram reinícios abruptos e respostas 57P03 durante a indisponibilidade. Isso é compatível com pressão de recursos, mas não prova OOM; não atribuir toda falha de rede exclusivamente a essa causa.
- Último início do Postgres: `2026-12-13T00:21:46.487397+00:00`; permaneceu igual durante e após a exportação nova. Nenhuma consulta ativa com mais de 30 segundos no diagnóstico após o backup. Não foi solicitado reinício do projeto, cancelamento de consultas, troca de DNS, TLS, VPN ou firewall.

## Migrations instaladas

- `20261212215816_bounded_snapshot_backup.sql`: fotografia única de MVCC para as 22 tabelas; staging temporário com spill; geração do JSON em blocos de 262.144 caracteres; limite de 256 MiB, `work_mem=4MB`, timeout configurado de 55 segundos. Cobertura de 16 tabelas calculada sobre as mesmas linhas do snapshot.
- Manifesto SHA-256 dos blocos ordenados (`sha256-chunks-v1`) permite verificar integridade sem remontar o documento inteiro no servidor. Cliente valida o manifesto antes de enviar e confirmar a cópia. Recibos anteriores mantêm `sha256-payload-v1`. Compatibilidade textual/Buffer preservada no cliente.
- Função continua `SECURITY INVOKER`, search_path vazio, acesso de execução apenas service_role; RLS do recibo e bucket privado preservados. Prazo de staging de exportação ampliado de 5 para 30 minutos. Limpeza de negócio e seus bloqueios de cobertura não foram enfraquecidos.
- Aplicação por transação no editor SQL, com definição anterior da função salva no campo rollback do histórico. Registro remoto contém exatamente o arquivo local, salvo diferença normalizada CRLF/LF. MD5 remoto CRLF `5ad3f2b26c2b82877bfec64162da605a`; MD5 local LF `277c6cd09d2c51e2cb911bb5c96807e9`.
- `20261213004735_quick_poll_winner_index.sql`: índice btree da FK `whatsapp_quick_polls.winner_participant_id`, com timeout curto de lock. Instalado e `indisvalid=true`; sugestão de FK sem índice desapareceu do advisor. A tabela tinha 173 linhas. Nenhum índice existente foi removido apenas por estatísticas de uso recentes.
- Não executar `db push`/`migration repair` geral: divergências históricas de nomes/versões continuam fora do escopo. As duas migrations acima têm seus registros específicos no histórico remoto.

## Backup completo confirmado e conferido

- Snapshot atômico criado em `2026-12-13T00:40:13.813602+00:00` e confirmado em `2026-12-13T00:41:22.666303+00:00`.
- Export ID: `8cd2fc66-03ca-4194-ab9d-4b2e0343a0f3`.
- 22 tabelas; JSON 131.846.957 bytes; gzip 16.105.349 bytes; preparo, transferência, compressão e upload concluídos em 69.251 ms no total.
- Local: `bot/backups/backup-20261212-2141.json` e `.json.gz`.
- Nuvem privada: `business-backups/backups/backup-20261212-2141.json.gz`.
- O arquivo foi baixado novamente do Storage, descomprimido, validado como recuperação formato 2 e comparado byte a byte por SHA-256 com o JSON local.
- SHA-256 JSON: `b9e6029170b834586241ee1bc0b45399efaed8d17e1705387b1d6736ba29504e`.
- SHA-256 gzip: `501f5ecd8230349fbe193efec099a660a79a858b79cf58206ca28f154be69c59`.
- Manifesto dos blocos, usado no recibo: `39538c576ff47fcffd14d2947247035c37421d0e3d19fd923367b5593f925b42` (não confundir com o SHA do arquivo).
- Contagens incluem 105.469 eventos, 69 lances, 64 estados de voto, 26 compras, 26 entregas e zero pagamentos. Evidência local privada em `test-results/atomic-backup-verified.json`.
- Esta cópia substitui a emergência não atômica como evidência de proteção. Não houve limpeza manual de leilões nem restauração em produção para testar.

## Verificação

- 190 testes raiz e 179 testes bot aprovados; TypeScript e build Next.js aprovados. Auditorias de dependências de produção da raiz e do bot: zero vulnerabilidades na conferência desta investigação.
- Banco isolado PGlite carregou bootstrap, schema, bridge e TODAS as migrations, incluindo os dois reparos novos. Nove suítes SQL aprovadas: backup, Unicode, cobertura, restauração, status operacional, retenção, política de publicação, atomicidade/limites e proteção de arremate.
- Ensaio de escala isolado: 105.000 eventos fictícios, 123.053.702 bytes, 468 blocos, preparo 16.392 ms; caso Unicode de 2.000.913 bytes também aprovado. Integridade do manifesto, limites, cobertura e permissões conferidos.
- Health Advisor: zero erros, zero avisos. Performance Advisor: zero erros, zero avisos. Sugestões de índices sem uso recente preservadas; uptime curto não justifica removê-los.
- Security Advisor: zero erros; um aviso de proteção contra senhas vazadas. Interface confirma disponibilidade somente no Pro ou superior; projeto Free. Nenhum upgrade ou cobrança foi contratado. Informações de tabelas internas sem políticas públicas não justificam expor seus dados.
- Evidência visual: `test-results/supabase-final-check.jpg`. Logs e runners de ensaio também ficam em `test-results/`, ignorado pelo Git.

## Limites de entrega

- Bot local e correções do banco estão ativos. Mudanças locais do site, incluindo dependências e configuração de build, foram verificadas, mas não houve commit, push nem deploy do site nesta investigação.
- Há alterações anteriores à investigação no workspace; preservadas. Não atribuir todas as diferenças do Git a este reparo nem publicar arquivos de sessão, cópias privadas ou contatos.
- As evidências mostram recuperação operacional na janela observada; não garantem disponibilidade futura do provedor nem entrega de mensagens que o WhatsApp nunca transmitiu ao bot.

Referência de índices: https://supabase.com/docs/guides/database/postgres/indexes
