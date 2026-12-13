# 🦭 Leilão Pokémon

**Painel para leilões de cartas Pokémon com enquetes e avisos no WhatsApp.**

O painel roda em Next.js/Vercel, o Supabase guarda os dados, e um bot Node.js/Baileys roda no computador que mantém a sessão do WhatsApp. O bot publica lotes, recebe votos, registra arremates e envia avisos.

| Parte | Onde funciona | Para que serve |
| --- | --- | --- |
| Painel | Vercel ou computador | Criar leilões, cartas, filas e acompanhar resultados |
| Banco | Supabase | Guardar leilões, votos, participantes e estado operacional |
| Bot | Windows, sempre ligado durante o leilão | Conversar com os grupos pelo WhatsApp |

## 🚀 Abrir no Windows

Dê dois cliques em **`Iniciar Leilao Pokemon.bat`** na pasta do projeto. Ele inicia o bot e abre o [painel](https://leilaopokemon.vercel.app) depois de confirmar a conexão com o WhatsApp. Mantenha a janela aberta; **Ctrl+C** encerra o processo iniciado por ela.

No terminal, execute `npm run start:bot` para iniciar só o bot e abrir o painel publicado, ou `npm run start` para iniciar também o painel local. Se uma instância antiga já estiver usando a sessão, encerre-a antes de iniciar outra. **Nunca rode dois bots com a mesma sessão.**

O atalho reutiliza um supervisor compatível já aberto e aguarda três confirmações consecutivas da conexão local. Ele não encerra uma instância antiga automaticamente. [Detalhes do iniciador](docs/agent/43_WINDOWS_BOT_LAUNCHER.md).

Para conectar um telefone novo, abra **Central WhatsApp** no painel e leia o QR em *WhatsApp → Aparelhos conectados → Conectar aparelho*.

## 🛠️ Instalação

**Requisito:** Node.js 24 ou mais recente e acesso ao projeto Supabase.

```powershell
npm ci
Copy-Item .env.example .env.local
npm run dev
```

Para instalar o bot separadamente:

```powershell
cd bot
npm ci
Copy-Item .env.example .env
# Configure bot/.env antes de iniciar.
npm run start
```

O painel local usa `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` e uma chave privada **apenas no servidor**. O bot usa `SUPABASE_URL` e `SUPABASE_SERVICE_ROLE_KEY`. Consulte os exemplos de ambiente para as demais opções. **Não publique arquivos `.env`, chaves ou a pasta de sessão.**

## 📋 Como usar

1. Crie o leilão e as cartas no painel.
2. Defina o grupo, a fila, os valores e os horários; confira a prévia.
3. Deixe o bot conectado durante a publicação e a votação.
4. Acompanhe arremates e relatórios pelo painel.

Antes da abertura, o bot envia as [regras do leilão](bot/announce-sticker.mjs), depois a figurinha de anúncio, se configurada. O texto pode ser personalizado sem editar o código em `bot/data/rules-message.json`, no formato `{"text":"Sua mensagem"}`; reinicie o bot para carregar a alteração. O texto padrão é usado quando o arquivo não existe.

> **Brindes:** a condição de ter arrematado uma carta é conferida pelos ADMs. O bot registra o primeiro voto válido, mas não verifica automaticamente essa condição. Se a pessoa não for elegível, os ADMs conferem o próximo participante.

## 🧪 Verificações e ajuda

```powershell
npm run typecheck
npm test
npm run doctor
cd bot
npm run check
```

Logs: `bot/logs/`. Se o Supabase estiver indisponível, o bot pode adiar avisos e a limpeza automática; a limpeza exige backup na nuvem confirmado.

Reparo de 12/12/2026: bot 0.2.27, recebimento de votos corrigido, consultas de participantes reduzidas e backup completo em blocos com conferência SHA-256. [Resultado e limites da verificação](docs/agent/46_BOUNDED_BACKUP_LIVE_REPAIR.md).

A [documentação técnica](docs/agent/00_INDEX.md) reúne arquitetura, segurança, migrations, diagnósticos e histórico de validações. Leia a [auditoria das migrations](docs/agent/13_MIGRATION_AUDIT.md) antes de aplicar alterações em produção.
