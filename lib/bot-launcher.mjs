import http from 'node:http';
import { spawn } from 'node:child_process';
import { STATUS_APPLICATION, STATUS_PATH } from '../bot/session-address.mjs';

export const PANEL_URL = 'https://leilaopokemon.vercel.app';

export function readLocalStatus(port, { timeout = 1500, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: STATUS_PATH, signal,
      headers: { 'X-Leilao-Launcher': '1', Connection: 'close' }, agent: false }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 2048) request.destroy(new Error('invalid_local_status'));
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const value = JSON.parse(body);
          if (response.statusCode !== 200 || value.application !== STATUS_APPLICATION || value.protocol !== 1 ||
              !Number.isSafeInteger(value.pid) || value.pid < 1 || typeof value.status !== 'string' ||
              typeof value.ready !== 'boolean' || value.ready && value.status !== 'connected') {
            throw new Error('invalid_local_status');
          }
          resolve(value);
        } catch { reject(new Error('invalid_local_status')); }
      });
    });
    request.setTimeout(timeout, () => request.destroy(new Error('local_status_timeout')));
    request.on('error', reject);
  });
}

// Require consecutive confirmations from the SAME supervisor. A transient open
// followed by boot-time group sync/disconnection must not open the browser.
export function createReadyGate(confirmations = 3) {
  let owner = null;
  let count = 0;
  return state => {
    if (!state?.ready || state.status !== 'connected') {
      owner = null; count = 0; return false;
    }
    if (owner !== state.pid) { owner = state.pid; count = 0; }
    return ++count >= confirmations;
  };
}

export async function openPanel(platform = process.platform) {
  // The URL is fixed. No shell interpolation, credentials or session in args.
  const [command, args] = platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${PANEL_URL}' -ErrorAction Stop`]]
    : platform === 'darwin' ? ['open', [PANEL_URL]] : ['xdg-open', [PANEL_URL]];
  await new Promise((resolve, reject) => {
    const browser = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    browser.once('error', reject);
    browser.once('exit', code => code === 0 ? resolve() : reject(new Error('browser_open_failed')));
  });
}
