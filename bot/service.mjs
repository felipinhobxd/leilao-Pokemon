import "./file-logger.mjs";
import { setLocalStatusReader } from "./session-guard.mjs";
import { finiteNumber } from './numeric-config.mjs';
import { spawn } from "node:child_process";
import { readFile, rm, statfs } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { describeError } from "./error-log.mjs";
import { createSupabaseFetch, createErrorReporter } from "./supabase-resilience.mjs";
const reportServiceError=createErrorReporter();
import { WebSocket } from "ws";
import { runBusinessBackup } from "./backup.mjs";
import { createOperationHealth } from "./operation-health.mjs";
import { createConnectionHistory } from "./connection-history.mjs";
import { resolveBotResourceProfile } from "./resource-profile.mjs";
import { createProcessMonitor, createContainerMonitor } from "./resource-monitor.mjs";
const operationHealth = createOperationHealth();

const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Variável obrigatória ausente: ${key}`);
    process.exit(1);
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ID = process.env.BOT_WORKER_ID || `bot-${process.pid}`;
const SESSION_DIR = path.resolve(here, process.env.WHATSAPP_SESSION_DIR || "./sessao");
const connectionHistory = createConnectionHistory({ directory: path.resolve(here, process.env.BOT_DATA_DIR || './data') });
const plannedStops = new WeakSet();
const HEARTBEAT_MS = finiteNumber(process.env.BOT_HEARTBEAT_SECONDS, 12, 10, 15) * 1000;
const QR_TTL_MS = finiteNumber(process.env.BOT_QR_TTL_SECONDS, 90, 45, 180) * 1000;
// Janela de "grupos frescos" para o sync AUTOMÁTICO (2026-09-30: era 5 min —
// como o bot fica desligado entre leilões, a janela estava SEMPRE vencida no
// boot e o supervisor matava o bot 750ms após conectar para rodar o sync,
// que é o que fazia "conectar demorar MUITO" com um conectado falso +
// reconexão de ~60-90s. Grupos raramente mudam: 6h cobre o restart noturno
// sem dance; o botão "Atualizar grupos" segue manual e imediato).
const AUTO_GROUP_SYNC_MAX_AGE_MS = 6 * 60 * 60_000;
const packageJson = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
const BOT_VERSION = String(packageJson.version || "0.0.0");
const RESOURCE_PROFILE = resolveBotResourceProfile();
const resourceDebug = process.env.BOT_RESOURCE_DEBUG === '1';
const supervisorResources = resourceDebug && createProcessMonitor();
const containerResources = resourceDebug && createContainerMonitor();

async function logSupervisorResources() {
  const mib = bytes => (bytes / (1024 * 1024)).toFixed(1);
  console.info(`[recursos supervisor] ${supervisorResources()}`);
  const container = await containerResources();
  if (container) console.info(`[recursos container] ${container}`);
  try {
    const disk = await statfs(here);
    const totalBytes = disk.blocks * disk.bsize;
    const freeBytes = disk.bavail * disk.bsize;
    console.info(`[disco] livre=${mib(freeBytes)} MiB; total=${mib(totalBytes)} MiB. A quota exibida pelo provedor é a referência final.`);
  } catch (error) {
    console.warn(`[disco] não foi possível consultar statfs: ${error?.message || error}`);
  }
}

const resourceMonitorTimer = resourceDebug && setInterval(() => void logSupervisorResources(), RESOURCE_PROFILE.memoryLogIntervalMs);
resourceMonitorTimer?.unref?.();

if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  db: { retry: false },
  auth: { persistSession: false, autoRefreshToken: false },
  global:{fetch:createSupabaseFetch({onHealth: ok => operationHealth.database(ok)})},
});

async function ensureBotAdminUserId() {
  if (String(process.env.BOT_ADMIN_USER_ID ?? "").trim()) return process.env.BOT_ADMIN_USER_ID;
  const { data, error } = await db.from("admin_profiles")
    .select("user_id")
    .eq("active", true)
    .in("role", ["admin", "operator"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Não foi possível descobrir o admin do bot: ${error.message}`);
  if (!data?.user_id) throw new Error("Nenhum admin/operator ativo encontrado para o bot.");
  process.env.BOT_ADMIN_USER_ID = String(data.user_id);
  console.log("BOT_ADMIN_USER_ID não configurado; usando automaticamente um admin/operator ativo do Supabase.");
  return process.env.BOT_ADMIN_USER_ID;
}

let child = null;
let desiredRunning = true;
let shuttingDown = false;
let restartTimer = null;
let heartbeatTimer = null;
let commandTimer = null;
let cleanupTimer = null;
let backupTimer = null;
let lastBackupDay = "";
let backupBusy = false;
let backupRetryAfter = 0;
const BACKUP_RETRY_COOLDOWN_MS = 30 * 60_000;
let cleanupBusy = false;
let lastCleanupAttempt = 0;
let commandBusy = false;
let publishBusy = false;
let lastPublishedHealth = '';
let automaticSyncBusy = false;
let lastAutomaticSyncAttempt = 0;

const runtime = {
  status: "starting",
  connectedAt: null,
  accountJid: null,
  lastError: null,
  qrPayload: null,
  qrRender: null,
  qrExpiresAt: null,
  groupsSyncedAt: null,
  sessionActive: false,
};

let localConnected = false;
setLocalStatusReader(() => ({
  status: runtime.status === 'connected' && !localConnected ? 'reconnecting' : runtime.status,
  ready: localConnected && runtime.status === 'connected' && desiredRunning && !shuttingDown &&
    Boolean(child && child.exitCode === null && !child.killed && !plannedStops.has(child)) && !automaticSyncBusy,
}));

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readSessionInfo() {
  try {
    const raw = await readFile(path.join(SESSION_DIR, "creds.json"), "utf8");
    const creds = JSON.parse(raw);
    return {
      sessionActive: Boolean(creds?.registered),
      accountJid: creds?.me?.id ? String(creds.me.id) : null,
    };
  } catch {
    return { sessionActive: false, accountJid: null };
  }
}

function clearExpiredQr() {
  if (runtime.qrExpiresAt && Date.parse(runtime.qrExpiresAt) <= Date.now()) {
    runtime.qrPayload = null;
    runtime.qrRender = null;
    runtime.qrExpiresAt = null;
  }
}

async function publishState(patch = {}) {
  Object.assign(runtime, patch);
  clearExpiredQr();
  if (publishBusy) return;
  publishBusy = true;
  try {
    const session = runtime.status === 'connected' && runtime.accountJid ? null : await readSessionInfo();
    // Some migrated Baileys sessions retain registered=false even while the
    // socket is authenticated. A live connection is authoritative for the UI.
    runtime.sessionActive = runtime.status === "connected" || session?.sessionActive === true;
    if (session?.accountJid) runtime.accountJid = session.accountJid;
    const now = new Date().toISOString();
    const healthJson = JSON.stringify({ ...operationHealth.state, connection: connectionHistory.summary() });
    // Cancel the actual HTTP request after 10s; do not leave timed-out writes in flight.
    const { error } = await db.from("whatsapp_bot_workers").upsert({
      worker_id: WORKER_ID,
      status: runtime.status,
      heartbeat_at: now,
      connected_at: runtime.connectedAt,
      account_jid: runtime.accountJid,
      last_error: runtime.lastError,
      ...(healthJson !== lastPublishedHealth ? { operational_health: JSON.parse(healthJson) } : {}),
      qr_payload: runtime.qrPayload,
      qr_render: runtime.qrRender,
      qr_expires_at: runtime.qrExpiresAt,
      groups_synced_at: runtime.groupsSyncedAt,
      version: BOT_VERSION,
      session_active: runtime.sessionActive,
      updated_at: now,
      }, { onConflict: "worker_id" }).abortSignal(AbortSignal.timeout(10_000));
    if (error) reportServiceError("Falha ao publicar status do bot", error);
    else lastPublishedHealth = healthJson;
  } catch (error) {
    reportServiceError("Falha ao publicar status do bot", error);
  } finally {
    publishBusy = false;
  }
}

async function loadPreviousWorkerState() {
  const { data } = await db.from("whatsapp_bot_workers")
    .select("groups_synced_at,account_jid,operational_health")
    .eq("worker_id", WORKER_ID)
    .maybeSingle();
  if (data?.groups_synced_at) runtime.groupsSyncedAt = data.groups_synced_at;
  if (data?.account_jid) runtime.accountJid = data.account_jid;
  operationHealth.restore(data?.operational_health);
  const previousBackupFailure = data?.operational_health?.backup;
  if (previousBackupFailure?.status === 'failed') {
    const failedAt = Date.parse(previousBackupFailure.at);
    if (Number.isFinite(failedAt)) backupRetryAfter = Math.min(Date.now() + BACKUP_RETRY_COOLDOWN_MS, failedAt + BACKUP_RETRY_COOLDOWN_MS);
  }
}

function decodeQrMarker(line) {
  const marker = "__LEILAO_QR__";
  if (!line.startsWith(marker)) return false;
  const body = line.slice(marker.length);
  const separator = body.indexOf(":");
  if (separator < 1) return true;
  try {
    runtime.qrPayload = Buffer.from(body.slice(0, separator), "base64url").toString("utf8");
    runtime.qrRender = Buffer.from(body.slice(separator + 1), "base64url").toString("utf8");
    runtime.qrExpiresAt = new Date(Date.now() + QR_TTL_MS).toISOString();
    runtime.status = "waiting_qr";
    runtime.lastError = null;
    void publishState();
    console.log("QR temporário publicado no painel administrativo.");
  } catch (error) {
    runtime.lastError = `qr_decode_failed: ${error?.message || error}`;
    void publishState({ status: "error" });
  }
  return true;
}

function groupsSyncIsFresh() {
  if (!runtime.groupsSyncedAt) return false;
  const time = Date.parse(runtime.groupsSyncedAt);
  return Number.isFinite(time) && Date.now() - time < AUTO_GROUP_SYNC_MAX_AGE_MS;
}

function handleChildLine(line, isError = false) {
  if (!line) return;
  if (!isError && decodeQrMarker(line)) return;
  if (!isError && line.startsWith('__LEILAO_CONNECTION__')) {
    localConnected = false;
    try {
      const value = JSON.parse(line.slice('__LEILAO_CONNECTION__'.length));
      if (desiredRunning && !shuttingDown && !plannedStops.has(child)) connectionHistory.disconnect(value);
    } catch { /* A malformed diagnostic must not interrupt the bot. */ }
    return;
  }
  if (!isError && line.startsWith('__LEILAO_MENTION__')) {
    try { operationHealth.mention(JSON.parse(line.slice('__LEILAO_MENTION__'.length)).issue); } catch {}
    return;
  }
  if (!isError && line.startsWith('__LEILAO_VOTES__')) {
    try { operationHealth.votes(JSON.parse(line.slice('__LEILAO_VOTES__'.length))); } catch {}
    return;
  }

  if (line.includes("✅ WhatsApp conectado")) {
    localConnected = true;
    connectionHistory.connected();
    runtime.status = "connected";
    runtime.connectedAt = new Date().toISOString();
    runtime.lastError = null;
    runtime.qrPayload = null;
    runtime.qrRender = null;
    runtime.qrExpiresAt = null;
    void publishState();
    if (!groupsSyncIsFresh() && Date.now() - lastAutomaticSyncAttempt >= AUTO_GROUP_SYNC_MAX_AGE_MS) {
      lastAutomaticSyncAttempt = Date.now();
      setTimeout(() => void syncGroupsWithRestart(true), 750);
    }
  } else if (line.includes("Reconectando em") || line.includes("Conexão encerrada")) {
    localConnected = false;
    if (desiredRunning) void publishState({ status: "reconnecting" });
  } else if (line.includes("Erro 440")) {
    localConnected = false;
    runtime.lastError = line.slice(0, 1000);
    void publishState({ status: "error" });
  } else if (isError && /(erro|falha|error)/i.test(line)) {
    runtime.lastError = line.slice(0, 1000);
  }

  (isError ? console.error : console.log)(line);
}

function attachChildLogs(activeChild) {
  const stdout = readline.createInterface({ input: activeChild.stdout });
  const stderr = readline.createInterface({ input: activeChild.stderr });
  stdout.on("line", line => handleChildLine(line, false));
  stderr.on("line", line => handleChildLine(line, true));
}

function scheduleRestart() {
  if (restartTimer || !desiredRunning || shuttingDown) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    void startChild();
  }, 5_000);
}

async function startChild() {
  await ensureBotAdminUserId();
  if (child || !desiredRunning || shuttingDown) return;
  localConnected = false;
  runtime.status = runtime.sessionActive ? "connecting" : "starting";
  runtime.lastError = null;
  await publishState();

  const instrument = pathToFileURL(path.join(here, "instrument.mjs")).href;
  // Keep the child heap within the host's memory budget. Cgroup limits are
  // detected automatically; BOT_MEMORY_PROFILE=low forces the 512 MiB profile.
  if (resourceDebug) console.log(`[memória] perfil=${RESOURCE_PROFILE.profile}; limite=${RESOURCE_PROFILE.memoryLimitMb ?? "desconhecido"} MiB; heap-filho=${RESOURCE_PROFILE.maxOldSpaceMb} MiB; semi-space=${RESOURCE_PROFILE.maxSemiSpaceMb} MiB.`);
  const activeChild = spawn(process.execPath, [
    `--max-old-space-size=${RESOURCE_PROFILE.maxOldSpaceMb}`,
    `--max-semi-space-size=${RESOURCE_PROFILE.maxSemiSpaceMb}`,
    "--import", instrument, path.join(here, "index.mjs"),
  ], {
    cwd: here,
    env: process.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = activeChild;
  activeChild.once('spawn', () => connectionHistory.processStarted());
  attachChildLogs(activeChild);

  activeChild.on("error", error => {
    runtime.lastError = String(error?.message || error).slice(0, 1000);
    void publishState({ status: "error" });
  });

  activeChild.on("exit", (code, signal) => {
    localConnected = false;
    if (child === activeChild) child = null;
    if (!plannedStops.has(activeChild) && desiredRunning && !shuttingDown) connectionHistory.processExit(code);
    if (shuttingDown) return;
    if (!desiredRunning) {
      void publishState({ status: "disconnected" });
      return;
    }
    if (code === 3) {
      desiredRunning = false;
      void publishState({ status: 'error', lastError: 'Confira as migrations de entrega e de votos (20261213053940), depois use Reconectar.' });
      return;
    }
    if (code === 2) {
      desiredRunning = false;
      void publishState({
        status: "error",
        lastError: "Erro 440: outra instância está usando a mesma sessão do WhatsApp. Feche a outra instância e use Reconectar.",
      });
      return;
    }
    runtime.lastError = `Processo do bot encerrou (${code ?? signal ?? "desconhecido"}). Reiniciando.`;
    void publishState({ status: "reconnecting" });
    scheduleRestart();
  });
}

async function stopChild() {
  localConnected = false;
  if (!child) return;
  const activeChild = child;
  plannedStops.add(activeChild);
  connectionHistory.plannedStop();
  await new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    activeChild.once("exit", finish);
    try { activeChild.kill(); } catch { finish(); }
    setTimeout(() => {
      if (!done) {
        try { activeChild.kill("SIGKILL"); } catch {}
        finish();
      }
    }, 5_000);
  });
  if (child === activeChild) child = null;
}

async function claimBotControl() {
  const { data, error } = await db.rpc("claim_whatsapp_bot_control", { p_worker_id: WORKER_ID });
  if (error) throw new Error(error.message);
  if (!data || typeof data.logout_requested !== 'boolean' ||
      !(data.command === null || typeof data.command === 'object' && data.command?.id && data.command.worker_id === WORKER_ID) ||
      data.logout_requested && data.command !== null) throw new Error('invalid_bot_control_response');
  return data;
}

async function finishBotCommand(command, error = null) {
  const patch = {
    status: error ? "failed" : "completed",
    completed_at: new Date().toISOString(),
    last_error: error ? String(error?.message || error).slice(0, 1000) : null,
  };
  await db.from("whatsapp_bot_commands").update(patch).eq("id", command.id);
}

async function runGroupSync() {
  const active = spawn(process.execPath, [path.join(here, "sync-groups.mjs")], {
    cwd: here,
    env: process.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = chunk => {
    output = `${output}${chunk.toString("utf8")}`.slice(-20_000);
  };
  active.stdout.on("data", collect);
  active.stderr.on("data", collect);

  const code = await Promise.race([
    new Promise(resolve => active.once("exit", resolve)),
    // 95s (era 35s): o filho agora tem timeout próprio de 90s (2 boots reais
    // precisaram de >30s — ver sync-groups.mjs); a corrida do pai tem que
    // cobrir o timeout do filho com folga.
    delay(95_000).then(() => "timeout"),
  ]);
  if (code === "timeout") {
    try { active.kill("SIGKILL"); } catch {}
    throw new Error("Tempo esgotado ao sincronizar grupos.");
  }
  if (code !== 0) throw new Error(output.trim() || `Sincronização encerrou com código ${code}.`);
  if (output.trim()) console.log(output.trim());
  runtime.groupsSyncedAt = new Date().toISOString();
}

async function syncGroupsWithRestart(automatic = false) {
  if (automatic && automaticSyncBusy) return;
  if (automatic) automaticSyncBusy = true;
  const resume = desiredRunning;
  desiredRunning = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  await stopChild();
  try {
    await publishState({ status: "connecting", lastError: null });
    await runGroupSync();
    await publishState({ lastError: null });
  } catch (error) {
    runtime.lastError = String(error?.message || error).slice(0, 1000);
    await publishState({ status: "error" });
    if (!automatic) throw error;
    console.error("Falha na sincronização automática de grupos:", describeError(error));
  } finally {
    desiredRunning = resume;
    if (automatic) automaticSyncBusy = false;
    if (resume) await startChild();
    else await publishState({ status: "disconnected" });
  }
}

async function removeWhatsAppSession() {
  const resolved = path.resolve(SESSION_DIR);
  const root = path.parse(resolved).root;
  const relative = path.relative(here, resolved);
  // The session must live INSIDE the bot directory. Besides protecting the
  // bot source itself, this rejects ".." traversal and absolute paths outside it.
  if (
    resolved === root ||
    resolved === here ||
    !relative ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error("unsafe_whatsapp_session_dir");
  }
  // Logout must also clear partially-written/corrupted Baileys sessions.
  // Checking creds.json first left a broken folder behind precisely when
  // cleanup was most needed after a crash or interrupted pairing.
  await rm(resolved, { recursive: true, force: true });
  return true;
}

async function executeBotCommand(command) {
  if (command.command === "logout") {
    desiredRunning = false;
    clearTimeout(restartTimer);
    restartTimer = null;
    await stopChild();
    await removeWhatsAppSession();
    runtime.qrPayload = null;
    runtime.qrRender = null;
    runtime.qrExpiresAt = null;
    runtime.accountJid = null;
    runtime.connectedAt = null;
    await publishState({ status: "disconnected", lastError: null, sessionActive: false, accountJid: null });
    return;
  }

  if (command.command === "disconnect") {
    desiredRunning = false;
    clearTimeout(restartTimer);
    restartTimer = null;
    await stopChild();
    runtime.qrPayload = null;
    runtime.qrRender = null;
    runtime.qrExpiresAt = null;
    await publishState({ status: "disconnected", lastError: null });
    return;
  }

  if (command.command === "reconnect") {
    desiredRunning = false;
    clearTimeout(restartTimer);
    restartTimer = null;
    await stopChild();
    desiredRunning = true;
    await publishState({ status: "connecting", lastError: null });
    await startChild();
    return;
  }

  if (command.command === "sync_groups") {
    await syncGroupsWithRestart(false);
    return;
  }

  throw new Error(`Comando desconhecido: ${command.command}`);
}

async function processPendingLogout(logoutRequested) {
  if (!logoutRequested) return false;

  desiredRunning = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  await stopChild();
  await removeWhatsAppSession();
  runtime.qrPayload = null;
  runtime.qrRender = null;
  runtime.qrExpiresAt = null;
  runtime.accountJid = null;
  runtime.connectedAt = null;
  const { error } = await db.from("whatsapp_bot_workers")
    .update({ logout_requested: false })
    .eq("worker_id", WORKER_ID);
  if (error) throw new Error(error.message);
  await publishState({ status: "disconnected", lastError: null, sessionActive: false, accountJid: null });
  console.log("🔐 Logout completo solicitado pelo painel: sessão WhatsApp apagada.");
  return true;
}

// Backup diário dos dados de leilão (uma vez por dia, BOT_BACKUP_HOUR padrão
// 4h30). O backup em nuvem precisa estar disponível antes de marcar o dia como
// protegido; assim uma falha do Storage nunca deixa a limpeza sem uma cópia.
async function getTodayKey(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

async function hasTodaysCloudBackup(now = new Date()) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const { data, error } = await db.rpc('has_confirmed_business_backup', {p_since:midnight.toISOString()})
    .abortSignal(AbortSignal.timeout(10_000));
  if (error) throw new Error(`backup_cloud_check_failed: ${error.message}`);
  return data === true;
}

// A exportação completa pode ser pesada (principalmente auction_events). Depois
// de uma falha, não repete a consulta a cada tick do supervisor: aguarda 30 min.
function backupRetryBlocked() {
  return Date.now() < backupRetryAfter;
}

function markBackupFailure() {
  backupRetryAfter = Date.now() + BACKUP_RETRY_COOLDOWN_MS;
}

function clearBackupFailure() {
  backupRetryAfter = 0;
}

async function dailyBackup() {
  if (backupBusy || shuttingDown) return;
  const hour = Number(process.env.BOT_BACKUP_HOUR ?? 4.5);
  if (!Number.isFinite(hour) || hour < 0) return;
  const now = new Date();
  const today = await getTodayKey(now);
  // Cleanup may acquire the shared backup slot while getTodayKey yields.
  // Recheck before starting another cloud check/export on startup or a tick.
  if (backupBusy || shuttingDown) return;
  if (lastBackupDay === today) return;
  if (now.getHours() + now.getMinutes() / 60 < hour) return;
  if (backupRetryBlocked()) return;
  backupBusy = true;
  try {
    if (await hasTodaysCloudBackup(now)) {
      operationHealth.backup('success', null, true);
      lastBackupDay = today;
      clearBackupFailure();
      console.log(`Backup diário já existe na nuvem: ${today}`);
      return;
    }
    operationHealth.backup('running');
    const result = await runBusinessBackup(db, now);
    if (!result.cloudPath) throw new Error("backup_cloud_copy_missing");
    operationHealth.backup('success', null, true);
    lastBackupDay = today;
    clearBackupFailure();
    console.log(`Backup dos dados gravado: ${result.path} (${(result.bytes / 1024).toFixed(1)} KB, mantendo ${result.kept}, nuvem ${result.cloudPath})`);
  } catch (error) {
    lastBackupDay = "";
    markBackupFailure();
    console.error("Backup diário falhou:", describeError(error));
    operationHealth.backup('failed', error);
  } finally {
    backupBusy = false;
  }
}

// A daily receipt proves a copy exists. The cleanup RPC separately verifies
// that the copy covers the exact rows it would remove.
async function ensureCloudBackupForCleanup(now = new Date(), { refresh = false } = {}) {
  const today = await getTodayKey(now);
  if (shuttingDown) return false;
  if (!refresh && lastBackupDay === today) return 'existing';
  if (backupBusy || backupRetryBlocked()) return false;
  backupBusy = true;
  try {
    if (!refresh && await hasTodaysCloudBackup(now)) {
      operationHealth.backup('success', null, true);
      lastBackupDay = today;
      clearBackupFailure();
      console.log(`Backup de segurança já existe na nuvem: ${today}`);
      return 'existing';
    }
    operationHealth.backup('running');
    const result = await runBusinessBackup(db, now);
    if (!result.cloudPath) throw new Error("backup_cloud_copy_missing");
    operationHealth.backup('success', null, true);
    lastBackupDay = today;
    clearBackupFailure();
    console.log(`Backup de segurança antes da limpeza: ${result.cloudPath}`);
    return 'created';
  } catch (error) {
    markBackupFailure();
    console.error("Limpeza bloqueada: backup na nuvem indisponível.", describeError(error));
    operationHealth.backup('failed', error);
    return false;
  } finally {
    backupBusy = false;
  }
}

async function runAuctionCleanup() {
  // Retenção fixa de 12 horas. Uma variável antiga no .env não muda o corte.
  const { data, error } = await db.rpc("cleanup_old_auctions", { p_hours: 12 });
  if (error) throw error;
  if (!data?.deleted || !Number.isSafeInteger(data.deleted.auctions)) {
    throw new Error("invalid_cleanup_confirmation");
  }
  return data;
}

async function cleanupOldAuctions() {
  if (cleanupBusy || shuttingDown) return;
  const now = Date.now();
  if (now - lastCleanupAttempt < 60 * 60_000) return;
  lastCleanupAttempt = now;
  cleanupBusy = true;
  try {
    const backup = await ensureCloudBackupForCleanup(new Date(now));
    if (shuttingDown) return;
    if (!backup) {
      operationHealth.cleanup('blocked','backup_unavailable');
      console.warn("Limpeza de leilões antigos adiada: não foi possível confirmar o backup na nuvem do dia.");
      return;
    }
    let data = await runAuctionCleanup();
    if (data.blocked && backup === 'existing' && (
      data.reason === 'backup_coverage_incomplete' || data.reason === 'confirmed_cloud_backup_missing'
      || data.reason === 'daily_cloud_backup_missing'
    )) {
      operationHealth.cleanup('blocked', data.reason);
      // Refresh once for this run. The second RPC still enforces the same
      // coverage, deadline and locking rules. A busy database is never a
      // reason to export another snapshot.
      const refreshed = await ensureCloudBackupForCleanup(new Date(), { refresh: true });
      if (shuttingDown || refreshed !== 'created') return;
      data = await runAuctionCleanup();
    }
    const { deleted } = data;
    const total = Object.values(deleted).reduce((sum, count) => sum + Number(count ?? 0), 0);
    operationHealth.cleanup(data.blocked ? 'blocked' : 'completed', data.reason, total);
    if (data.blocked) console.warn("Limpeza de leilões antigos adiada:", data.reason);
    if (total > 0) {
      console.log(`Limpeza de leilões antigos (${data.cutoff ?? "12h"}): ${total} registro(s) removido(s) —`, JSON.stringify(deleted));
    }
  } catch (error) {
    console.warn("Limpeza de leilões antigos falhou:", describeError(error));
    operationHealth.cleanup('failed','cleanup_failed');
  } finally {
    cleanupBusy = false;
  }
}

async function pollBotCommands() {  if (commandBusy || shuttingDown) return;
  commandBusy = true;
  try {
    const control = await claimBotControl();
    if (await processPendingLogout(control.logout_requested)) return;
    const command = control.command;
    if (!command) return;
    try {
      await executeBotCommand(command);
      await finishBotCommand(command);
    } catch (error) {
      runtime.lastError = String(error?.message || error).slice(0, 1000);
      await publishState({ status: desiredRunning ? runtime.status : "error" });
      await finishBotCommand(command, error);
      console.error("Falha no comando do bot:", describeError(error));
    }
  } catch (error) {
    reportServiceError("Falha ao consultar comandos do bot", error);
  } finally {
    commandBusy = false;
  }
}

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  desiredRunning = false;
  clearTimeout(restartTimer);
  clearTimeout(nightRestartTimer);
  clearInterval(heartbeatTimer);
  clearInterval(commandTimer);
  clearInterval(cleanupTimer);
  clearInterval(backupTimer);
  clearInterval(resourceMonitorTimer);
  console.log(`Encerrando supervisor (${signal})...`);
  await stopChild();
  runtime.qrPayload = null;
  runtime.qrRender = null;
  runtime.qrExpiresAt = null;
  await publishState({ status: "disconnected" });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Restart noturno: o heap do Baileys cresce ao longo de dias de operacao
// (sessao de 11 grupos, enquetes, sincronizacoes) e o V8 nao devolve tudo ao
// sistema. Uma reinicializacao limpa por madrugada zera a RAM acumulada; o
// supervisor reinicia o bot ~5s depois com heap novo. BOT_NIGHT_RESTART_HOUR
// desativa com -1 (padrao 4h da manha, longe dos leiloes noturnos).
// ---------------------------------------------------------------------------
const NIGHT_RESTART_HOUR = Number(process.env.BOT_NIGHT_RESTART_HOUR ?? 4);
let nightRestartTimer = null;
function scheduleNightRestart() {
  clearTimeout(nightRestartTimer);
  if (!Number.isInteger(NIGHT_RESTART_HOUR) || NIGHT_RESTART_HOUR < 0 || NIGHT_RESTART_HOUR > 23) return;
  const now = new Date();
  const next = new Date(now);
  next.setHours(NIGHT_RESTART_HOUR, 5, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  nightRestartTimer = setTimeout(() => {
    if (child && desiredRunning && !shuttingDown) {
      console.log(`[service] restart noturno (${String(NIGHT_RESTART_HOUR).padStart(2, "0")}h05) — devolvendo memoria ao sistema`);
      plannedStops.add(child);
      connectionHistory.plannedStop();
      child.kill();
    }
    scheduleNightRestart();
  }, next - now);
  nightRestartTimer.unref?.();
}
scheduleNightRestart();

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("uncaughtException", error => {
  runtime.lastError = describeError(error, 1000);
  void publishState({ status: "error" });
  console.error("Exceção não capturada no supervisor:", runtime.lastError);
});
process.on("unhandledRejection", error => {
  runtime.lastError = describeError(error, 1000);
  void publishState({ status: "error" });
  console.error("Rejeição não tratada no supervisor:", runtime.lastError);
});

// Installation scripts can be skipped by package managers. Verify/apply the
// known dependency fixes before spawning the process that imports Baileys.
await import('./patch-baileys.mjs');
await loadPreviousWorkerState();
await publishState({ status: "starting" });
heartbeatTimer = setInterval(() => void publishState(), HEARTBEAT_MS);
commandTimer = setInterval(() => void pollBotCommands(), 5_000);
// Limpeza automatica de leiloes antigos (12 horas de retencao): o supervisor
// roda 24h, a rotina e hourly e so remove lotes TERMINAIS (closed/sold/
// cancelled) mais velhos que o corte — nunca nada aberto/recente
// (cleanup_old_auctions).
cleanupTimer = setInterval(() => void cleanupOldAuctions(), 10 * 60_000);
cleanupTimer.unref?.();
// Backup diário dos dados de leilão (bot/backups/backup-YYYYMMDD-HHmm.json):
// o supervisor roda 24h e é o único processo com disco + service_role — a
// janela padrão (4h30) fica depois do restart noturno (4h05) para copiar o
// estado já com a RAM zerada. BOT_BACKUP_HOUR=-1 desativa.
backupTimer = setInterval(() => void dailyBackup(), 10 * 60_000);
backupTimer.unref?.();
console.log(`Supervisor iniciado. Worker: ${WORKER_ID} — versao ${BOT_VERSION}`);
if (resourceDebug) void logSupervisorResources();
// BOOT SYNC (2026-09-30): grupos desatualizados são sincronizados ANTES da
// primeira conexão. Antes o fluxo era: conectar → matar 750ms depois →
// sync ~90s → reconectar ~60s (o "✅ conectado" falso + espera de minutos
// que o operador via). Agora: sync (quando realmente vencido) → UMA conexão
// real. Sem sessão ativa ainda (primeira instalação) o sync é pulado para o
// QR aparecer imediatamente.
if (!groupsSyncIsFresh()) {
  const bootSession = await readSessionInfo();
  if (bootSession.sessionActive) {
    console.log("Grupos desatualizados — sincronizando ANTES de conectar (uma única conexão, sem restart no meio)…");
    try {
      await publishState({ status: "connecting", lastError: null });
      await runGroupSync();
    } catch (error) {
      // O sync no boot é best-effort: o bot conecta mesmo assim e o
      // operador pode rodar "Atualizar grupos" quando quiser.
      runtime.lastError = String(error?.message || error).slice(0, 1000);
      console.error("Falha na sincronização de grupos no boot:", describeError(error));
    }
  }
}
await startChild();
void pollBotCommands();
void cleanupOldAuctions();
void dailyBackup();
