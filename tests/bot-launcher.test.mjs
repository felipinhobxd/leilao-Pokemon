import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { sessionPort, STATUS_APPLICATION, STATUS_PATH } from '../bot/session-address.mjs';
import { createReadyGate, PANEL_URL, readLocalStatus } from '../lib/bot-launcher.mjs';

test('lock address remains compatible with the existing bot on Windows', () => {
  const directory = fileURLToPath(new URL('../bot/', import.meta.url));
  const session = path.resolve(directory, './sessao').toLowerCase();
  const previous = 40000 + createHash('sha256').update(session).digest().readUInt16BE(0) % 20000;
  assert.equal(sessionPort(directory, './sessao', 'win32'), previous);
  assert.notEqual(sessionPort(directory, 'other-session', 'win32'), previous);
});

test('browser readiness requires three confirmations from the same connected owner', () => {
  const gate = createReadyGate();
  assert.equal(gate({ pid: 1, status: 'starting', ready: false }), false);
  assert.equal(gate({ pid: 1, status: 'connected', ready: true }), false);
  assert.equal(gate({ pid: 1, status: 'connected', ready: true }), false);
  assert.equal(gate({ pid: 1, status: 'reconnecting', ready: false }), false);
  assert.equal(gate({ pid: 1, status: 'connected', ready: true }), false);
  assert.equal(gate(null), false);
  assert.equal(gate({ pid: 1, status: 'connected', ready: true }), false);
  assert.equal(gate({ pid: 2, status: 'connected', ready: true }), false);
  assert.equal(gate({ pid: 2, status: 'connected', ready: true }), false);
  assert.equal(gate({ pid: 2, status: 'connected', ready: true }), true);
  assert.equal(gate({ pid: 2, status: 'connected', ready: false }), false);
  assert.equal(PANEL_URL, 'https://leilaopokemon.vercel.app');
});

test('real session guard serves only bounded public status and preserves single ownership', async () => {
  const guard = new URL('../bot/session-guard.mjs', import.meta.url).href;
  const session = `launcher-test-${process.pid}`;
  const directory = fileURLToPath(new URL('../bot/', import.meta.url));
  const port = sessionPort(directory, session);
  const script = `
    const {setLocalStatusReader}=await import(${JSON.stringify(guard)});
    let state={status:'starting',ready:false};
    setLocalStatusReader(()=>state);
    process.on('message',value=>{state=value;process.send('updated');});
    process.send('ready');
  `;
  const env = { ...process.env, WHATSAPP_SESSION_DIR: session, LEILAO_SESSION_OWNER_PID: '' };
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  try {
    assert.equal((await once(child, 'message'))[0], 'ready');
    assert.equal((await readLocalStatus(port)).ready, false);
    const updated = once(child, 'message');
    child.send({ status: 'connected', ready: true, qr: 'PRIVATE', token: 'SECRET', accountJid: 'HIDDEN' });
    await updated;
    const value = await readLocalStatus(port);
    assert.deepEqual(value, { application: STATUS_APPLICATION, protocol: 1, pid: child.pid, status: 'connected', ready: true });
    const denied = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: STATUS_PATH }, response => {
        response.resume(); resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(denied, 404);
    const second = spawn(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(guard)})`], { env, stdio: 'ignore' });
    assert.equal((await once(second, 'exit'))[0], 1);
    const lost = once(child, 'message');
    child.send({ status: 'reconnecting', ready: false });
    await lost;
    assert.equal((await readLocalStatus(port)).ready, false);
  } finally {
    const exited = once(child, 'exit'); child.kill(); await exited;
  }
});

test('unknown services and legacy TCP guards are never treated as a connected bot', async () => {
  for (const server of [
    http.createServer((req, res) => res.end(JSON.stringify({ ready: true, status: 'connected' }))),
    net.createServer(socket => socket.destroy()),
    http.createServer((req, res) => res.end('x'.repeat(4096))),
  ]) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    try { await assert.rejects(readLocalStatus(server.address().port)); }
    finally { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }
  }
});

test('local status probe has a timeout and supports cancellation', async () => {
  const server = net.createServer(() => {});
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await assert.rejects(readLocalStatus(server.address().port, { timeout: 30 }), /local_status_timeout/);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(readLocalStatus(server.address().port, { signal: controller.signal }), { name: 'AbortError' });
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('actual supervisor readiness excludes dead children, planned stops, sync, and disconnects', async () => {
  const source = await readFile(new URL('../bot/service.mjs', import.meta.url), 'utf8');
  let reader;
  const child = { exitCode: null, killed: false };
  const plannedStops = new WeakSet();
  const context = vm.createContext({ runtime: { status: 'connected' }, child, desiredRunning: true,
    shuttingDown: false, automaticSyncBusy: false, plannedStops, setLocalStatusReader: fn => { reader = fn; } });
  vm.runInContext(source.slice(source.indexOf('let localConnected = false;'), source.indexOf('const delay =')), context);
  assert.equal(reader().ready, false);
  vm.runInContext('localConnected = true', context);
  assert.equal(reader().ready, true);
  context.automaticSyncBusy = true; assert.equal(reader().ready, false);
  context.automaticSyncBusy = false;
  plannedStops.add(child); assert.equal(reader().ready, false); plannedStops.delete(child);
  child.exitCode = 1; assert.equal(reader().ready, false); child.exitCode = null;
  child.killed = true; assert.equal(reader().ready, false); child.killed = false;
  context.desiredRunning = false; assert.equal(reader().ready, false); context.desiredRunning = true;
  context.shuttingDown = true; assert.equal(reader().ready, false); context.shuttingDown = false;
  context.runtime.status = 'waiting_qr'; assert.equal(reader().ready, false);
  context.runtime.status = 'connected';
  const lineHandler = source.slice(source.indexOf('function handleChildLine('), source.indexOf('function attachChildLogs('));
  context.connectionHistory = { disconnect() {} };
  context.decodeQrMarker = () => false;
  vm.runInContext(lineHandler + '\nhandleChildLine(\'__LEILAO_CONNECTION__{"cause":"timeout"}\');', context);
  assert.equal(reader().ready, false);
  assert.equal(reader().status, 'reconnecting');
});

async function launcherFixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'leilao-launcher-'));
  const botDirectory = path.join(directory, 'bot');
  const session = path.join(directory, 'session').replaceAll('\\', '/');
  await mkdir(botDirectory);
  await writeFile(path.join(botDirectory, '.env'), `WHATSAPP_SESSION_DIR="${session}"\n`);
  for (const module of ['@whiskeysockets/baileys', '@supabase/supabase-js']) {
    const target = path.join(botDirectory, 'node_modules', module);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'package.json'), '{}');
  }
  return { directory, botDirectory, session,
    cleanup: () => rm(directory, { recursive: true, force: true }) };
}

async function runFixtureLauncher(directory, afterOpen = '', before = '') {
  const entry = new URL('../scripts/open-bot.mjs', import.meta.url).href;
  const script = `import {runLauncher} from ${JSON.stringify(entry)};
    ${before}
    await runLauncher({projectRoot:${JSON.stringify(directory)},openSite:async()=>{console.log('__PANEL_OPEN__');${afterOpen}}})
      .catch(e=>{console.error(e.message);process.exitCode=1;});`;
  const env = { ...process.env, LEILAO_SESSION_OWNER_PID: '' };
  delete env.WHATSAPP_SESSION_DIR;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'], env,
  });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const [code] = await once(child, 'exit');
  return { code, output };
}

test('double-click flow starts only the bot, opens once after connection, and stops its tree', { timeout: 20000 }, async () => {
  const f = await launcherFixture();
  const guard = new URL('../bot/session-guard.mjs', import.meta.url).href;
  // Temporary fake bot: the real launcher/guard run, but no WhatsApp/Supabase.
  await writeFile(path.join(f.botDirectory, 'service.mjs'), `
    import {spawn} from 'node:child_process';
    const {setLocalStatusReader}=await import(${JSON.stringify(guard)});
    let connected=false;
    setLocalStatusReader(()=>({status:connected?'connected':'connecting',ready:connected}));
    console.log('FIXTURE_BOT:'+process.pid);
    const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log('FIXTURE_GRANDCHILD:'+grandchild.pid);
    setTimeout(()=>{connected=true;console.log('FIXTURE_CONNECTED');},1100);
    setInterval(()=>{},1000);
  `);
  try {
    const result = await runFixtureLauncher(f.directory, "setTimeout(()=>process.emit('SIGINT'),100)");
    assert.equal(result.code, 0, result.output);
    assert.equal(result.output.match(/__PANEL_OPEN__/g)?.length, 1);
    assert.ok(result.output.indexOf('FIXTURE_CONNECTED') < result.output.indexOf('__PANEL_OPEN__'));
    assert.ok(!result.output.includes('Next.js'));
    for (const match of result.output.matchAll(/FIXTURE_(?:BOT|GRANDCHILD):(\d+)/g)) {
      assert.throws(() => process.kill(Number(match[1]), 0), result.output);
    }
  } finally { await f.cleanup(); }
});

test('a running bot is reused without a new child or shutdown of the existing owner', { timeout: 15000 }, async () => {
  const f = await launcherFixture();
  await writeFile(path.join(f.botDirectory, 'service.mjs'), "throw Error('SHOULD_NOT_START');");
  const guard = new URL('../bot/session-guard.mjs', import.meta.url).href;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    const {setLocalStatusReader}=await import(${JSON.stringify(guard)});
    setLocalStatusReader(()=>({status:'connected',ready:true}));
    console.log('ready');setInterval(()=>{},1000);`], {
    env: { ...process.env, WHATSAPP_SESSION_DIR: f.session, LEILAO_SESSION_OWNER_PID: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await once(owner.stdout, 'data');
    const result = await runFixtureLauncher(f.directory);
    assert.equal(result.code, 0, result.output);
    assert.ok(result.output.includes('sem iniciar outro'));
    assert.equal(result.output.match(/__PANEL_OPEN__/g)?.length, 1);
    assert.ok(!result.output.includes('SHOULD_NOT_START'));
    assert.doesNotThrow(() => process.kill(owner.pid, 0));
  } finally {
    const exited = once(owner, 'exit'); owner.kill(); await exited;
    await f.cleanup();
  }
});

test('a legacy bot blocks startup and browser opening without being terminated', { timeout: 10000 }, async () => {
  const f = await launcherFixture();
  await writeFile(path.join(f.botDirectory, 'service.mjs'), "throw Error('SHOULD_NOT_START');");
  const directory = fileURLToPath(new URL('../bot/', import.meta.url));
  const server = net.createServer(socket => socket.destroy());
  server.listen(sessionPort(directory, f.session), '127.0.0.1');
  await once(server, 'listening');
  try {
    const result = await runFixtureLauncher(f.directory);
    assert.equal(result.code, 1);
    assert.ok(result.output.includes('Nenhum processo foi encerrado'));
    assert.ok(!result.output.includes('__PANEL_OPEN__'));
    assert.ok(!result.output.includes('SHOULD_NOT_START'));
    assert.equal(server.listening, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await f.cleanup();
  }
});

test('waiting for QR can be cancelled without opening the browser or leaving the owned bot', { timeout: 15000 }, async () => {
  const f = await launcherFixture();
  const guard = new URL('../bot/session-guard.mjs', import.meta.url).href;
  await writeFile(path.join(f.botDirectory, 'service.mjs'), `
    const {setLocalStatusReader}=await import(${JSON.stringify(guard)});
    setLocalStatusReader(()=>({status:'waiting_qr',ready:false}));
    console.log('FIXTURE_BOT:'+process.pid);setInterval(()=>{},1000);
  `);
  try {
    const result = await runFixtureLauncher(f.directory, '', "setTimeout(()=>process.emit('SIGINT'),1500);");
    assert.equal(result.code, 0, result.output);
    assert.ok(result.output.includes('Aguardando leitura do QR'));
    assert.ok(!result.output.includes('__PANEL_OPEN__'));
    const match = result.output.match(/FIXTURE_BOT:(\d+)/);
    assert.ok(match, result.output);
    assert.throws(() => process.kill(Number(match[1]), 0));
  } finally { await f.cleanup(); }
});
