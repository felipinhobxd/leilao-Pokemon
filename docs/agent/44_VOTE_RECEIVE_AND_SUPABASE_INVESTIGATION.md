> Atualização posterior: acesso pelo navegador e reparo do banco concluídos; backup atômico confirmado e conferido. Ver [documento 46](46_BOUNDED_BACKUP_LIVE_REPAIR.md). O bloqueio descrito abaixo é histórico.

# Investigação de votos e indisponibilidade — 12/12/2026

## Evidência e diagnóstico
- Projeto correto: PokemonLeilao, gsyuoggymjdzxibfujyv. A integração Supabase lista o projeto como ACTIVE_HEALTHY, mas execute_sql e health advisors retornam falta de permissão. Não houve alteração de schema ou permissões.
- Consultas pela configuração privada do bot responderam inicialmente (77–2491 ms). Também foram observados TimeoutError, ECONNRESET, HTTP 521 e indisponibilidade do schema cache. Portanto, projeto ativo não significa API estável.
- Na leitura inicial: 89 leilões/dispatches, zero bids e zero whatsapp_vote_state; nenhum voto de hoje na fila local. Três registros antigos de 06–07/12 da mesma enquete: um em revisão por stale_event e dois bloqueados atrás dele. Preservados sem replay financeiro.
- Baileys instalado: 7.0.0, sem handler CB:status. Histórico local mostra quedas de código 500 em intervalos de aproximadamente 50 minutos. Corresponde ao defeito upstream #2858 / correção #2958 (7.0.1): status não confirmado impede entrega offline e mensagens novas mesmo com socket aberto.
- Cada publicação chamava sync de todos os 194 participantes, sem compartilhar trabalho ou cache. Uma fila de 89 cartas podia iniciar 17.266 resoluções de participantes, além de outras consultas.
- SDK Supabase 2.116.0 instalado ativa retries de POST por padrão; conflita com a estratégia do bot de uma tentativa por gravação e fila durável.
- Probe único de prepare_business_backup excedeu 65 segundos. Não foi possível confirmar snapshot nem backup remoto recente. Não há evidência suficiente para atribuir o timeout a um plano SQL específico ou afirmar que ele causou as quedas do servidor.

## Correções locais
- Backport do handler de status upstream para o pipeline de mensagens do Baileys; funciona também na entrega offline. Patch estrito/idempotente e teste de roteamento live/offline. Integrado ao instalador de patches e conferido automaticamente antes de iniciar o filho pelo supervisor.
- Patches preexistentes de ACK anterior ao login e refresh de pareamento estavam ausentes na dependência instalada; reaplicados pelo instalador existente.
- Sincronização por grupo compartilha chamada em andamento e reutiliza resultado completo por 10 minutos; falhas/parciais aguardam 60 segundos.
- Desativados retries implícitos do SDK nos dois clientes do bot. A fila durável continua responsável por reprocessar votos; sem replay cego de POST.
- Falha de exportação de backup não abre nem fecha o circuito de indisponibilidade das demais operações. Cancelamento pelo chamador também não sinaliza queda global.
- Toda a cadeia de leituras/gravações de um voto recebe prioridade por contexto assíncrono, sem liberar tarefas de fundo concorrentes do seu backoff.
- Supervisor preserva cooldown de falha de backup ao restaurar seu último estado.
- Logs de erro mostram causa interna, inclusive código SQL; diagnóstico local de recepção registra apenas contagens por minuto de transporte/mensagens/votos/ciphertext.

## Ativação e validação
- Aplicados patches na dependência instalada; supervisor/filho locais recarregados com a sessão preservada, sem novo QR. Reconexão confirmada às 18h23min58s (Brasília).
- Bot: 176 testes aprovados e checagem dos patches/sintaxe. Raiz: 186 testes aprovados. TypeScript aprovado.
- Operador informou não poder testar manualmente. Entretanto, tráfego legítimo do grupo voltou a chegar: cinco votos de hoje apareceram na fila após a primeira ativação, a consulta de bids passou de zero para cinco registros, logs confirmaram lances/retiradas e, após reconexão final concluída pelo comando do supervisor, houve ARREMATE real de R$ 5,00. A fila voltou a conter somente os três registros antigos, sem votos de hoje pendentes na leitura final. Isso valida recepção, decifragem, processamento e gravação; não houve conferência visual do painel nem teste de entrega final de resultado.
- Não foram enviados testes, pedidos de revoto ou mensagens manuais a participantes. Não foram excluídos registros ou contornadas proteções de backup. Não houve deploy, push ou migration.

## Pendências
1. Recebimento/gravação reais confirmados; conferir a apresentação no painel quando o operador puder. Não há garantia de recuperar todos os votos que o WhatsApp não reenviar.
2. Supabase continua intermitente: investigar recursos/erros internos com acesso aos logs e SQL do projeto. A integração atualmente nega essas leituras.
3. Recuperar backup completo confirmado antes de liberar limpeza. Último arquivo local observado: 20/11. Limpeza permanece bloqueada.
4. Revisar separadamente os três votos de 06/12; replay automático não autorizado por este diagnóstico.

Fontes: https://github.com/WhiskeySockets/Baileys/issues/2858 ; https://raw.githubusercontent.com/WhiskeySockets/Baileys/v7.0.1/src/Socket/messages-recv.ts ; https://supabase.com/docs/guides/api/automatic-retries-in-supabase-js
