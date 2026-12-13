# Publicação do reparo e alinhamento do banco — 12/12/2026

Operador autorizou publicar as correções em `felipinhobxd/leilao-Pokemon` depois da conferência final. Estado operacional anterior e integridade do backup: [documento 46](46_BOUNDED_BACKUP_LIVE_REPAIR.md).

## Integração

- Base remota `100c98faf777e1249746119857e87e3c25163639`, incluindo as duas alterações que chegaram ao GitHub enquanto o workspace local continuava em `a572a832`. README simplificado e novas regras de abertura preservados.
- Integração isolada em `test-results/publish-worktree`, branch `codex/repair-votes-backups-20261212`; nenhum reset do workspace em uso durante a preparação.
- Incluídos o iniciador Windows já preparado, os reparos de recepção de votos, redução das sincronizações repetidas, resiliência do banco, backup em blocos, dependências corrigidas e mensagens de diagnóstico do painel.
- Credenciais, sessões, contatos, logs, fila privada e cópias de recuperação não fazem parte da publicação. Arquivos `.backup` locais de package.json/lock também ficam de fora.

## Compatibilidade do banco conferida antes do envio

- A função de auditoria remota JÁ ignorava atualizações de mera presença; faltava o registro da migration `20261202170000`. O corpo foi comparado à versão local para preservar essa otimização, e o registro específico foi incluído.
- A migration local pré-existente `20261207030000_cleanup_twelve_hours_after_close` ainda não estava instalada. Agora o candidato terminal precisa ter `ended_at` anterior ao corte de 12 horas; rascunhos falhados/cancelados publicados continuam usando o horário do anúncio. Proteções de backup, cobertura, avisos pendentes e itens ativos permanecem.
- O corpo remoto da limpeza era uma linha única; o guard literal local recusou a substituição e reverteu a transação inteira. Ajustado para aceitar somente diferenças de espaços/quebras de linha, exigindo exatamente uma ocorrência da política conhecida. Não substitui regras desconhecidas.
- As duas funções anteriores foram guardadas em rollback no histórico, na mesma transação dos dois registros específicos. Não houve execução manual da limpeza, exclusão de histórico ou reparação geral de migrations.
- O supervisor reconheceu sozinho o backup confirmado no tick das 21h59: `backup.status=success`, `cloud=true`. O erro antigo apresentado como última tentativa no documento 46 deixou de ser o estado atual.
- Leituras finais continuam mostrando bot 0.2.27 conectado e fila de votos sem pendências. Oscilações breves de acesso ao Supabase se recuperaram automaticamente; não representam garantia de uptime futuro.

## Verificação da versão integrada

- 190 testes raiz, 179 testes do bot, 66 testes de navegador em desktop/celular: **435 aprovados**.
- TypeScript e build aprovados na cópia integrada sobre a main mais recente.
- Dez suítes SQL aprovadas no banco isolado com TODAS as migrations: auditoria de presença, backup, Unicode, cobertura, restauração, status operacional, retenção, política de publicação, atomicidade/limites e proteção de arremate.
- Novo teste SQL exige que presença não duplique auditoria e que mudança de nome preserve o antes/depois completo. Incluído na CI com PostgreSQL 17.
- Runtime de navegador ausente no cache local foi instalado da origem oficial; a execução final usou a configuração Playwright original e aprovou os 66 cenários. Tentativas anteriores por falta de runtime/configuração temporária não são falhas da aplicação.
- Build/CI remotos e resultado de publicação devem ser lidos no commit/PR correspondente do GitHub; não confundir os testes locais acima com execução remota.

O aviso de proteção contra senhas vazadas depende do plano Pro, conforme a interface do Supabase. Operador ciente; nenhum upgrade solicitado ou contratado.

## Publicação confirmada

- [PR 25](https://github.com/felipinhobxd/leilao-Pokemon/pull/25) integrado na main pelo commit `80d429801ba0ab6ace17359a83460dcee7b013bc` após a [CI do PR](https://github.com/felipinhobxd/leilao-Pokemon/actions/runs/49049516373) aprovada. Árvore da integração idêntica à versão aprovada.
- Vercel confirmou a publicação desse commit. Conferência externa por GET: `/api/health` retornou 200 com `ok=true`; `/api/dashboard` e `/api/operations` retornaram 401 sem autenticação, como esperado.
- Mensagens do painel e do cartão de proteção descrevem a retenção a partir do encerramento, conforme a função instalada.
- Workspace principal atualizado para a main publicada, preservando sessão, fila, backups privados e alterações concorrentes (nenhuma detectada). Os dois arquivos locais `.backup` de package.json/lock permaneceram fora do Git.
- Evidência privada da conferência do banco: `bot/backups/repair-evidence-20261212/supabase-release-check.jpg`. A limpeza mantém seu modo SECURITY DEFINER já existente e acesso de execução restrito; a função de backup continua SECURITY INVOKER. Não converter a limpeza para invoker para satisfazer uma verificação genérica: o esquema existente a define explicitamente assim.

- A [CI da main integrada](https://github.com/felipinhobxd/leilao-Pokemon/actions/runs/49049851796) também passou. Após ajustar a descrição da retenção no cartão de proteção, mais seis cenários de navegador em desktop/celular passaram; somente texto alterado, sem mudança de regra.
- Resultados temporários de Playwright são descartáveis e foram limpos por uma execução posterior. Comprovação final e logs adicionais ficam na pasta privada `bot/backups/repair-evidence-20261212/`, fora do diretório de saída dos testes. Código e cópias de negócio foram preservados.
