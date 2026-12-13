import { access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { sessionPort } from '../bot/session-address.mjs';
import { createReadyGate, openPanel, PANEL_URL, readLocalStatus } from '../lib/bot-launcher.mjs';
import { startAll } from './start-all.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function runLauncher({ projectRoot = root, openSite = openPanel } = {}) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Instale o Node.js 24 ou superior.');
  const botDirectory = path.join(projectRoot, 'bot');
  for (const file of ['.env', 'service.mjs', 'node_modules/@whiskeysockets/baileys/package.json',
    'node_modules/@supabase/supabase-js/package.json']) {
    try { await access(path.join(botDirectory, file)); }
    catch { throw new Error(`Falta bot/${file}. Confira a instalacao e bot/.env antes de iniciar.`); }
  }
  process.loadEnvFile(path.join(botDirectory, '.env'));
  const port = sessionPort(botDirectory, process.env.WHATSAPP_SESSION_DIR || './sessao');
  const controller = new AbortController();
  let cancelledByUser = false;
  const cancel = () => { cancelledByUser = true; controller.abort(); };
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  let app;
  let exited = false;
  let exitCode = 0;
  try {
    let existing;
    try { existing = await readLocalStatus(port, { signal: controller.signal }); }
    catch (error) {
      if (controller.signal.aborted) return;
      if (error.code !== 'ECONNREFUSED') {
        throw new Error('A sessao ja esta ocupada por um bot antigo ou outro programa. Feche o npm run start antigo (Ctrl+C) ou pare a tarefa PokemonLeilaoWhatsAppBot e tente novamente. Nenhum processo foi encerrado por este atalho.');
      }
    }
    if (existing) {
      console.log('O bot ja esta aberto. Vou acompanhar a conexao sem iniciar outro.');
    } else {
      console.log('Iniciando o bot WhatsApp. Mantenha esta janela aberta.');
      app = startAll([{ cwd: botDirectory, args: ['--env-file=.env', 'service.mjs'],
        env: { ...process.env, LEILAO_SESSION_OWNER_PID: '' }, label: 'bot WhatsApp' }]);
      const child = app.children[0];
      child.once('error', () => { exited = true; exitCode = 1; controller.abort(); });
      child.once('exit', code => { exited = true; exitCode = code ?? 1; controller.abort(); });
    }
    console.log(`Painel: ${PANEL_URL}`);
    console.log('Aguardando o WhatsApp conectar para abrir o painel automaticamente...');
    console.log('Se precisar ler um QR, abra o link acima e entre na Central WhatsApp.');
    const ready = createReadyGate();
    let lastStatus;
    while (!controller.signal.aborted) {
      try {
        const state = await readLocalStatus(port, { signal: controller.signal });
        if (state.status !== lastStatus) {
          lastStatus = state.status;
          const labels = { starting: 'Iniciando', connecting: 'Conectando', connected: 'Conectado',
            reconnecting: 'Reconectando', waiting_qr: 'Aguardando leitura do QR na Central WhatsApp',
            disconnected: 'Desconectado: use Reconectar na Central WhatsApp', error: 'Confira o erro no console ou na Central WhatsApp' };
          console.log(`[bot] ${labels[state.status] || 'Aguardando conexao'}...`);
        }
        if (ready(state)) {
          console.log('WhatsApp conectado e confirmado. Abrindo o painel...');
          try { await openSite(); }
          catch { console.error(`Nao foi possivel abrir o navegador. Acesse ${PANEL_URL}`); }
          if (app) console.log('Bot em funcionamento. Para encerrar, pressione Ctrl+C nesta janela.');
          break;
        }
      } catch (error) {
        ready(null);
        if (controller.signal.aborted) break;
        if (!app && error.code === 'ECONNREFUSED') {
          throw new Error('O bot que estava aberto encerrou. Execute este atalho novamente para inicia-lo.');
        }
      }
      await sleep(1000, undefined, { signal: controller.signal }).catch(() => {});
    }
    // Owned bot stays in this console; reused services keep their existing owner.
    if (app && !exited && !controller.signal.aborted) {
      await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
    }
    if (exited && exitCode !== 0 && !cancelledByUser) throw new Error('O bot encerrou com erro. Confira a mensagem acima.');
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
    if (app && controller.signal.aborted) await app.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runLauncher().catch(error => { console.error(`[iniciar] ${error.message}`); process.exitCode = 1; });
}
