// Trava de sessão única do Baileys. A RECONEXÃO do socket é responsabilidade
// exclusiva de connect() (index.mjs, evento connection.update) e do
// supervisor (service.mjs, restart a cada 5s) — a fila persistente de
// disparos (queue-worker.mjs) apenas ESPERA socketReady(); ela nunca
// reconecta, nunca cria socket e nunca disputa a sessão.
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { sessionPort, STATUS_APPLICATION, STATUS_PATH } from './session-address.mjs';

let readStatus = () => ({ status: 'starting', ready: false });
export function setLocalStatusReader(reader) { readStatus = reader; }

// Both the existing service and foreground entry use this guard. A supervisor's
// immediate child inherits ownership; a second launcher/service fails closed.
if (Number(process.env.LEILAO_SESSION_OWNER_PID) !== process.ppid) {
  const here = fileURLToPath(new URL('./', import.meta.url));
  const port = sessionPort(here, process.env.WHATSAPP_SESSION_DIR || './sessao');
  // Read-only, loopback only, and no credentials/QR/contacts in the response.
  // Reuse the lock port instead of adding a listener or polling Supabase.
  const guard = http.createServer({ maxHeaderSize: 4096 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'GET' || request.url !== STATUS_PATH ||
        request.headers['x-leilao-launcher'] !== '1') {
      response.writeHead(404).end();
      return;
    }
    try {
      const state = readStatus();
      const allowed = ['starting', 'connecting', 'connected', 'reconnecting', 'waiting_qr', 'disconnected', 'error'];
      const status = allowed.includes(state.status) ? state.status : 'starting';
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ application: STATUS_APPLICATION, protocol: 1,
        pid: process.pid, status, ready: status === 'connected' && state.ready === true }));
    } catch { response.writeHead(503).end(); }
  });
  guard.requestTimeout = 5000;
  guard.headersTimeout = 5000;
  guard.keepAliveTimeout = 1000;
  guard.setTimeout(5000, socket => socket.destroy());
  await new Promise((resolve, reject) => {
    guard.once('error', () => reject(new Error('Já existe um bot usando esta sessão, ou a porta de proteção está ocupada. Encerre o outro serviço antes de iniciar.')));
    guard.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  guard.unref();
  process.env.LEILAO_SESSION_OWNER_PID = String(process.pid);
}
