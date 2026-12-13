import { finiteNumber } from './numeric-config.mjs';
import { resolveBotResourceProfile } from './resource-profile.mjs';
import { createProcessMonitor } from './resource-monitor.mjs';
import { setBoundedMapEntry } from './bounded-map.mjs';
import { createStickerCapture } from './sticker-capture.mjs';
import { assertDeliverySchema, assertVoteSchema } from './delivery-schema.mjs';
import "./session-guard.mjs";
import { createSerialCycle } from "./serial-cycle.mjs";
import { createGroupSync } from "./group-sync.mjs";
import { createWorkDiscovery } from "./work-discovery.mjs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createVoteInbox, VoteNotReadyError, VoteReviewError } from "./vote-inbox.mjs";
import makeWASocket, {
  Browsers,
  BufferJSON,
  DisconnectReason,
  useMultiFileAuthState,
} from "@whiskeysockets/baileys";
import { createClient } from "@supabase/supabase-js";
import { WebSocket } from "ws";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { dispatchMessageId, dispatchPollSecret } from "./dispatch-id.mjs";
import { buildAuctionCaption } from "./format.mjs";
import { phoneFromWhatsAppJid, syncGroupParticipants } from "./group-participants.mjs";
import { describeVoteReceived } from "./vote-log.mjs";
import { describeError } from "./error-log.mjs";
import { createSupabaseFetch, createErrorReporter, withVoteDatabasePriority } from "./supabase-resilience.mjs";
import { createAuctionNoticeDrain } from "./auction-notices.mjs";
import { handleGameVote } from './poll-game.mjs';
const reportServiceError = createErrorReporter();
import { isLidJid, isPhoneJid, normalizeUserJid } from "./poll-identities.mjs";
import { decodeAuctionSelection, decryptIncomingPollVote, unwrapMessageContent } from "./poll-votes.mjs";
import { createAdminNotificationDrain, parseAdminJids } from "./warning-notify.mjs";
import { syncPublicationProjection } from "./publication-projection.mjs";
import { resolveParticipantJid } from "./participant-contact.mjs";
import { createPaymentReminderDrain } from "./payment-reminder.mjs";
import { ANNOUNCE_GRACE_MINUTES, ANNOUNCE_MINUTES_BEFORE, ANNOUNCE_RULES_MINUTES_BEFORE, sendOpeningMention, loadAnnouncedQueueIds, loadAnnouncementSticker, loadRulesAnnouncedQueueIds, loadRulesMessage, markQueueAnnounced, markQueueRulesAnnounced, saveAnnouncementSticker } from "./announce-sticker.mjs";
import { queueEnabled, startQueueWorker } from "./queue-worker.mjs";

const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Variável obrigatória ausente: ${key}`);
    process.exit(1);
  }
}

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const WORKER_ID = process.env.BOT_WORKER_ID || `bot-${process.pid}`;
const SESSION_DIR = process.env.WHATSAPP_SESSION_DIR || "./sessao";

if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  db: { retry: false },
  auth: { persistSession: false, autoRefreshToken: false },
  global: {fetch:createSupabaseFetch()},
});

const hasPendingWork = createWorkDiscovery({ db, openingMinutes: ANNOUNCE_MINUTES_BEFORE, graceMinutes: ANNOUNCE_GRACE_MINUTES, onError: error => reportServiceError('Descoberta de trabalho', error) });

// Check once before connecting WhatsApp: never sell using an uninstalled outbox.
try { await assertDeliverySchema(db); await assertVoteSchema(db); }
catch (error) {
  console.error(describeError(error));
  process.exit(['delivery_schema_missing', 'vote_schema_missing'].includes(error.code) ? 3 : 1);
}

// 2026-10-08: o filho NÃO tinha handlers de rejeição — na queda do Supabase
// (Cloudflare 520/521/525) um erro cru (throw do finalizeDueAuctions, que era
// try/finally sem catch) virou UnhandledPromiseRejection e MATOU o bot no
// meio da noite de leilão. O supervisor já tem handlers (service.mjs); o
// filho agora também: loga em UMA linha e SEGUE VIVO — queda de rede não
// pode derrubar quem precisa sobreviver a ela. Exit codes 1/2 continuam
// sendo a via real de saída (logout / erro 440).
process.on("uncaughtException", error => {
  console.error("Exceção não capturada (bot segue vivo):", describeError(error, 1000));
});
process.on("unhandledRejection", reason => {
  console.error("Rejeição não tratada (bot segue vivo):", describeError(reason, 1000));
});

let ADMIN_USER_ID = String(process.env.BOT_ADMIN_USER_ID || "").trim();
if (!ADMIN_USER_ID) {
  const { data, error } = await db.from("admin_profiles")
    .select("user_id")
    .eq("active", true)
    .in("role", ["admin", "operator"])
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("Não foi possível resolver automaticamente o administrador do bot:", error.message);
    process.exit(1);
  }
  ADMIN_USER_ID = String(data?.user_id || "").trim();
}
if (!ADMIN_USER_ID) {
  console.error("Nenhum administrador/operator ativo encontrado no Supabase. Configure BOT_ADMIN_USER_ID.");
  process.exit(1);
}
console.log(`🛡️ Administrador do bot: ${process.env.BOT_ADMIN_USER_ID ? "configurado" : "resolvido automaticamente pelo Supabase"}`);
const logger = pino({ level: process.env.BOT_LOG_LEVEL || "silent" });

let sock;
let schedulerTimer;
let schedulerBusy = false;
let finalizeBusy = false;
// Finalizations and their announcements are tracked durably in the database.
const auctionNoticeDrain = createAuctionNoticeDrain({db,getSocket:()=>socketReady?sock:null,workerId:WORKER_ID,resolveJid:id=>resolveParticipantJid(db,id)});
let socketReady = false;
let dispatchQueue = null;
let voteQueue = Promise.resolve();
let messageQueue = Promise.resolve();
let voteDrainRequested = false;
let voteDrainRunning = false;
// Avisos globais: entrega as notificações de 3 avisos aos administradores
// (linha criada de forma idempotente pelo RPC process_auction_command).
const adminJids = parseAdminJids();
const adminNotificationDrain = createAdminNotificationDrain({
  db,
  getSocket: () => (socketReady ? sock : null),
  adminJids,
  workerId: WORKER_ID,
});
// Lembretes de pagamento: DM a cada 7 dias (BOT_PAYMENT_REMINDER_DAYS) para
// arrematantes sem baixa de pagamento; sem aviso/punição; para quando o
// painel marca "Pagamento recebido".
const paymentReminderDrain = createPaymentReminderDrain({
  db,
  getSocket: () => (socketReady ? sock : null),
  resolveJid: participantId => resolveParticipantJid(db, participantId),
});
const contactNames = new Map();
const pollMessageCache = new Map();
function pollDispatchIdentity({id, auction_id, poll_message_id, poll_title, poll_options}) {
  return {id, auction_id, poll_message_id, poll_title, poll_options};
}
function trimPollMessageCache() {
  while (pollMessageCache.size > POLL_MESSAGE_CACHE_CAP) {
    let oldestReady;
    for (const [id, entry] of pollMessageCache) {
      if (entry?.ready) { oldestReady = id; break; }
    }
    if (oldestReady === undefined) break; // Never evict an in-flight publication.
    pollMessageCache.delete(oldestReady);
  }
}
// Vote tracing is opt-in: setting only the group JID must never spam normal logs.
const voteDebugEnabled = process.env.BOT_VOTE_DEBUG === "1";
const voteDebugGroup = process.env.BOT_VOTE_DEBUG_GROUP_JID?.trim();
function traceTestVote(message, stage) {
  if (voteDebugEnabled && voteDebugGroup && message?.key?.remoteJid === voteDebugGroup) {
    console.log(`[diagnóstico de voto] ${stage}`);
  }
}
const voteInbox = createVoteInbox({
  directory: join(process.env.BOT_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url)), 'vote-inbox'),
  processVote: (message, delivery) => withVoteDatabasePriority(async () => {
    traceTestVote(message, 'processando da fila');
    try {
      const result = await applyIncomingPollMessage(message, delivery);
      traceTestVote(message, result?.review ? 'encaminhado para revisão' : 'tratamento concluído');
      return result;
    } catch (error) {
      traceTestVote(message, error?.deferred ? 'aguardando publicação' : `falha no tratamento: ${describeError(error, 500)}`);
      if (!error?.deferred) reportServiceError('Falha no processamento de votos', error);
      throw error;
    }
  }),
  onStatus: status => console.log('__LEILAO_VOTES__' + JSON.stringify(status)),
});
const trackedGroupJids = new Set();
// Enquetes "desconhecidas" já avisadas nesta sessão: votos em brindes do
// painel e enquetes antigas já limpas são ESPERADOS (decisão: sem rastrear
// votos) — o warn por EVENTO inundava o console (dezenas por enquete).
const unknownPollWarned = new Set();
const dispatchInFlight = new Map();
// Bounded caches (review: the three Maps above grew without limit for the
// process lifetime). contactNames: LRU by insertion order. groupMetadata: a
// group's participant list is effectively immutable during an auction, but a
// fresh fetch every 10 minutes keeps renames/leaves honest.
const RESOURCE_PROFILE = resolveBotResourceProfile();
const CONTACT_NAMES_CAP = RESOURCE_PROFILE.cacheLimits.contactNames;
const GROUP_METADATA_CACHE_CAP = RESOURCE_PROFILE.cacheLimits.groupMetadata;
const POLL_MESSAGE_CACHE_CAP = RESOURCE_PROFILE.cacheLimits.pollMessages;
const ENRICHMENT_CACHE_CAP = RESOURCE_PROFILE.cacheLimits.enrichmentMemo;
const GROUP_METADATA_TTL_MS = 10 * 60 * 1000;
const groupMetadataCache = new Map();
const groupMetadataRequests = new Map();
// Participant-enrichment memo: resolved identities are reused for 6h. Its
// size is bounded separately so a long-running process cannot grow forever.
const ENRICHMENT_TTL_MS = 6 * 60 * 60 * 1000;
const enrichmentMemo = new Map();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Ritmo da publicação: a FOTO sai primeiro e a enquete nativa só sai
// WHATSAPP_POLL_DELAY_MS depois, para o grupo ver a carta antes das
// opções de lance. Configurável (0 = comportamento antigo, tudo junto).
const POLL_AFTER_PHOTO_MS = finiteNumber(process.env.WHATSAPP_POLL_DELAY_MS, 5000, 0, 2_147_483_647);
const resourceDebug = process.env.BOT_RESOURCE_DEBUG === '1';
if (resourceDebug) {
  const sample = createProcessMonitor();
  setInterval(() => console.info(`[recursos bot] ${sample()}`), RESOURCE_PROFILE.memoryLogIntervalMs).unref();
}
const brlFormat = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const brl = value => brlFormat.format(Number(value));

function storageValue(value) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { type: "Buffer", data: Buffer.from(value).toString("base64") };
  }
  if (Array.isArray(value)) return value.map(storageValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, storageValue(item)]));
  }
  return value;
}

function reviveStoredMessage(value) {
  const revived = JSON.parse(JSON.stringify(value), BufferJSON.reviver);
  // Older dispatches were persisted through protobuf toJSON(), which converted
  // messageSecret to a plain base64 string before BufferJSON could see it.
  const secret = revived?.messageContextInfo?.messageSecret;
  if (typeof secret === "string") {
    try {
      const bytes = Buffer.from(secret, "base64");
      if (bytes.length === 32) revived.messageContextInfo.messageSecret = bytes;
    } catch {}
  }
  return revived;
}

function serializeMessage(value) {
  // Walk the protobuf object ourselves so its toJSON() cannot turn Uint8Array
  // secrets into ambiguous plain strings.
  return storageValue(value);
}

function eventTime(value) {
  if (value == null) return new Date().toISOString();
  const n = Number(value?.toString?.() ?? value);
  if (!Number.isFinite(n)) return new Date().toISOString();
  const ms = n > 10_000_000_000 ? n : n * 1000;
  return new Date(ms).toISOString();
}

function jidDigits(jid) {
  const local = String(jid ?? "").split("@")[0].split(":")[0];
  return /^\d{8,15}$/.test(local) ? local : null;
}

function phoneFromJid(jid) {
  return phoneFromWhatsAppJid(jid);
}

function fallbackIdentityName(value) {
  const name = String(value ?? "").trim();
  return !name || name === "Participante WhatsApp" || /^\+?\d{8,15}$/.test(name) || name.includes("@lid") || name.includes("@s.whatsapp.net");
}

function uniqueUserJids(values) {
  return [...new Set(values.map(normalizeUserJid).filter(jid => jid && !String(jid).endsWith("@g.us")))];
}

function rememberContactName(jid, name) {
  if (!jid || !name) return;
  setBoundedMapEntry(contactNames, jid, name, CONTACT_NAMES_CAP);
}

function rememberContact(contact) {
  const name = String(contact?.notify || contact?.name || contact?.verifiedName || contact?.pushName || contact?.username || "").trim();
  if (!name) return;
  for (const jid of uniqueUserJids([contact?.id, contact?.lid, contact?.phoneNumber])) {
    rememberContactName(jid, name);
  }
}

async function cachedGroupMetadata(groupJid) {
  if (!socketReady) return null;
  const cached = groupMetadataCache.get(groupJid);
  if (cached && Date.now() - cached.at < GROUP_METADATA_TTL_MS) {
    groupMetadataCache.delete(groupJid);
    groupMetadataCache.set(groupJid, cached);
    return cached.metadata;
  }
  if (cached) groupMetadataCache.delete(groupJid);
  if (groupMetadataRequests.has(groupJid)) return groupMetadataRequests.get(groupJid);
  const owner = sock;
  const request = Promise.resolve().then(async () => {
    const metadata = await owner?.groupMetadata?.(groupJid);
    if (metadata && owner === sock && socketReady) {
      setBoundedMapEntry(groupMetadataCache, groupJid, { metadata, at: Date.now() }, GROUP_METADATA_CACHE_CAP);
    }
    return metadata ?? null;
  }).finally(() => {
    if (groupMetadataRequests.get(groupJid) === request) groupMetadataRequests.delete(groupJid);
  });
  groupMetadataRequests.set(groupJid, request);
  return request;
}

function rememberMessageSender(message) {
  const name = String(message?.pushName ?? "").trim();
  if (!name) return;
  const key = message?.key ?? {};
  for (const jid of uniqueUserJids([key.participantAlt, key.participant, key.remoteJidAlt, key.remoteJid])) {
    rememberContactName(jid, name);
  }
}

function voterFromUpdate(update) {
  const key = update?.pollUpdateMessageKey;
  if (!key) return null;
  // Keep the real routing identity from the event even for fromMe=true. The
  // connected account is allowed to participate and must not be discarded.
  return key.participantAlt || key.participant || (key.fromMe ? sock?.user?.id : null) || key.remoteJidAlt || key.remoteJid || null;
}

async function resolveVoterIdentity(update) {
  const key = update?.pollUpdateMessageKey;
  if (!key) return null;
  const raw = voterFromUpdate(update);
  if (!raw || String(raw).endsWith("@g.us")) return null;

  const candidates = uniqueUserJids([
    key.participantAlt,
    key.participant,
    key.remoteJidAlt,
    key.fromMe ? sock?.user?.id : null,
    key.fromMe ? sock?.user?.lid : null,
    raw,
  ]);
  const groupJid = [key.remoteJid, key.remoteJidAlt].find(jid => String(jid ?? "").endsWith("@g.us"));
  let groupParticipant = null;

  if (groupJid && sock?.groupMetadata) {
    try {
      const metadata = await cachedGroupMetadata(groupJid);
      groupParticipant = metadata?.participants?.find(person => {
        const ids = uniqueUserJids([person?.id, person?.lid, person?.phoneNumber]);
        return ids.some(id => candidates.includes(id));
      }) ?? null;
      if (groupParticipant) {
        rememberContact(groupParticipant);
        for (const jid of uniqueUserJids([groupParticipant.id, groupParticipant.lid, groupParticipant.phoneNumber])) {
          if (!candidates.includes(jid)) candidates.push(jid);
        }
      }
    } catch {}
  }

  const mapping = sock?.signalRepository?.lidMapping;
  for (const jid of [...candidates]) {
    try {
      if (isLidJid(jid) && typeof mapping?.getPNForLID === "function") {
        const pn = normalizeUserJid(await mapping.getPNForLID(jid));
        if (pn && !candidates.includes(pn)) candidates.push(pn);
      } else if (isPhoneJid(jid) && typeof mapping?.getLIDForPN === "function") {
        const lid = normalizeUserJid(await mapping.getLIDForPN(jid));
        if (lid && !candidates.includes(lid)) candidates.push(lid);
      }
    } catch {}
  }

  const phoneJid = candidates.find(isPhoneJid) || normalizeUserJid(groupParticipant?.phoneNumber) || null;
  const canonicalJid = phoneJid || normalizeUserJid(raw);
  const phoneE164 = phoneFromJid(phoneJid);
  const cachedName = candidates.map(jid => contactNames.get(jid)).find(Boolean);
  const keyName = key.participantUsername || key.remoteJidUsername;
  const metadataName = groupParticipant?.notify || groupParticipant?.name || groupParticipant?.verifiedName || groupParticipant?.username;
  const ownName = key.fromMe ? (sock?.user?.name || sock?.user?.notify || sock?.user?.verifiedName) : null;
  const displayName = String(cachedName || metadataName || keyName || ownName || phoneE164 || jidDigits(canonicalJid) || "Participante WhatsApp").trim();
  return {
    voterJid: canonicalJid,
    rawJid: normalizeUserJid(raw),
    aliases: uniqueUserJids(candidates),
    phoneE164,
    displayName,
  };
}

async function getStoredPollMessage(key) {
  if (!key?.id) return undefined;
  const cached = pollMessageCache.get(key.id);
  if (cached?.message) return cached.message;
  return (await loadDispatchForPoll(key.id)).cached?.message;
}

async function processCommand(command) {
  const { data, error } = await db.rpc("process_auction_command", { p_command: command, p_admin_user_id: ADMIN_USER_ID });
  if (error) throw new Error(error.message || "database_command_failed");
  return data;
}

async function ensureParticipant(identity) {
  const identities = uniqueUserJids([identity.voterJid, identity.rawJid, ...(identity.aliases ?? [])]);
  const { data, error } = await db.rpc("resolve_whatsapp_participant", {
    p_identities: identities,
    p_phone_e164: identity.phoneE164 || null,
    p_display_name: identity.displayName || "Participante WhatsApp",
    p_seen_at: new Date().toISOString(),
  });
  if (error || !data) throw new Error(error?.message || "participant_resolve_failed");
  return data;
}

const syncAuctionGroup = createGroupSync({ sync: async groupJid => {
  trackedGroupJids.add(groupJid);
  try {
    const result = await syncGroupParticipants({ sock, groupJid, ensureParticipant,
      contactNames: { get: jid => contactNames.get(jid), set: rememberContactName }, getMetadata: cachedGroupMetadata,
      onError: error => reportServiceError('Falha ao sincronizar participante do grupo', error) });
    console.log(`👥 Grupo sincronizado: ${result.subject} · ${result.synced}/${result.total} membros identificados`);
    return result;
  } catch (error) {
    console.warn("Não foi possível sincronizar participantes do grupo:", error?.message || error);
    return null;
  }
} });

async function syncOpenAuctionGroups() {
  const { data, error } = await db.from("auctions")
    .select("whatsapp_group_id")
    .eq("status", "open")
    .not("whatsapp_group_id", "is", null)
    .limit(20);
  if (error) throw new Error(error.message);
  const groupJids = [...new Set((data ?? []).map(row => row.whatsapp_group_id).filter(Boolean))];
  for (const groupJid of groupJids) await syncAuctionGroup(groupJid);
}

async function claimDispatch() {
  const { data, error } = await db.rpc("claim_whatsapp_dispatch", { p_worker_id: WORKER_ID });
  if (error) throw new Error(error.message);
  return Array.isArray(data) ? data[0] ?? null : data ?? null;
}

async function fetchDispatchById(dispatchId) {
  const { data, error } = await db.from("whatsapp_dispatches").select("*").eq("id", dispatchId).maybeSingle();
  if (error) throw new Error(error.message);
  return data ?? null;
}

async function heartbeatDispatchClaim(dispatchId) {
  // Keep the 'sending' claim FRESH while a BullMQ job owns the dispatch:
  // stale-lock recovery in claim_chatsapp_dispatch re-claims rows whose
  // locked_at is older than 2 minutes — without this heartbeat a
  // slow-retrying queue job would have its dispatch stolen back, burning
  // SQL attempts and eventually stranding the lot as 'failed'.
  await db.from("whatsapp_dispatches")
    .update({ locked_at: new Date().toISOString() })
    .eq("id", dispatchId)
    .eq("status", "sending");
}

async function notifyAdminsDispatchFailed(dispatch, error) {
  // DM aos admins quando um lote falha DE VEZ (irrecuperável ou tentativas
  // esgotadas): sem isso ninguém é avisado — o erro só fica visível olhando
  // a fila. Idempotente por external_event_id (um aviso por dispatch).
  try {
    const { data: context } = await db.from("auctions")
      .select("lot_number,card_id,cards(name)")
      .eq("id", dispatch.auction_id)
      .maybeSingle();
    const lotFromTitle = String(dispatch.poll_title ?? "").split(".")[0].trim();
    await db.from("admin_notifications").upsert({
      participant_id: null,
      kind: "DISPATCH_FAILED",
      external_event_id: `dispatch-failed:${dispatch.id}`.slice(0, 200),
      payload: {
        lot_number: context?.lot_number ?? (lotFromTitle || null),
        card_name: context?.cards?.name ?? null,
        attempts: Number(dispatch.attempts) || null,
        error: String(error?.message || error).slice(0, 500),
        queue_id: dispatch.queue_id ?? null,
        event_at: new Date().toISOString(),
      },
    }, { onConflict: "external_event_id", ignoreDuplicates: true });
  } catch (reason) {
    // Avisar os admins é complemento: nunca pode derrubar o fluxo de falha.
    console.warn("Falha ao enfileirar aviso de lote falho:", describeError(reason));
  }
}

async function markDispatchFailed(dispatch, error) {
  // Falha terminal (irrecuperável ou tentativas esgotadas): o lote NÃO volta
  // para a fila — o erro fica visível no painel para decisão humana.
  await db.from("whatsapp_dispatches").update({
    status: "failed",
    locked_at: null,
    locked_by: null,
    last_error: String(error?.message || error).slice(0, 1000),
    updated_at: new Date().toISOString(),
  }).eq("id", dispatch.id);
  await notifyAdminsDispatchFailed(dispatch, error);
}

async function deliverDispatch(dispatch) {
  // Transporte preferido: fila persistente (BullMQ/Redis) — o lote sobrevive
  // a quedas de socket e reinícios do processo. Sem Redis (ou se ele falhar
  // no momento do enfileiramento) o envio inline original é usado: um
  // disparo nunca é perdido por causa da camada de transporte.
  if (dispatchQueue) {
    try {
      await dispatchQueue.enqueue(dispatch);
      return;
    } catch (error) {
      console.warn(`[queue] enfileiramento falhou (${error?.message || error}); enviando direto`);
    }
  }
  await sendDispatch(dispatch);
}

async function markDispatchRetry(dispatch, error) {
  const temporary = /timeout|fetch failed|temporariamente indisponível|connection|socket|database.*unavailable|52[0-6]|50[234]/i.test(String(error?.message ?? error)) || /^(08|53|57|PGRST00)/.test(error?.code ?? '');
  const failed = !temporary && Number(dispatch.attempts) >= 5;
  const { error: saveError } = await db.from("whatsapp_dispatches").update({
    status: failed ? "failed" : "scheduled",
    scheduled_at: failed ? dispatch.scheduled_at : new Date(Date.now() + 10_000).toISOString(),
    locked_at: null,
    locked_by: null,
    last_error: String(error?.message || error).slice(0, 1000),
    ...(temporary ? { attempts: Math.max(0, Number(dispatch.attempts) - 1) } : {}),
    updated_at: new Date().toISOString(),
  }).eq("id", dispatch.id);
  if (saveError) throw saveError;
  // Tentativas esgotadas = falha terminal: avisa os admins (mesma DM da
  // falha irrecuperável — idempotente por dispatch).
  if (failed) await notifyAdminsDispatchFailed(dispatch, error);
}

async function fetchAuctionContext(dispatch) {
  const [{ data: group, error: groupError }, { data: auction, error: auctionError }] = await Promise.all([
    db.from("whatsapp_groups").select("id,group_jid,name,active").eq("id", dispatch.group_id).single(),
    db.from("auctions").select("*,dispatches:whatsapp_dispatches(queue:auction_publish_queues(ends_at))").eq("id", dispatch.auction_id).single(),
  ]);
  if (groupError && groupError.code !== 'PGRST116') throw groupError;
  if (!group?.active) throw new Error("whatsapp_group_unavailable");
  if (auctionError && auctionError.code !== 'PGRST116') throw auctionError;
  if (!auction) throw new Error("auction_not_found");
  const { data: card, error: cardError } = await db.from("cards").select("*").eq("id", auction.card_id).single();
  if (cardError && cardError.code !== 'PGRST116') throw cardError;
  if (!card) throw new Error("card_not_found");
  return { group, auction, card };
}

async function persistDispatchMessageIds(dispatch) {
  const announcementMessageId = dispatchMessageId(dispatch.id, "announcement");
  const pollMessageId = dispatchMessageId(dispatch.id, "poll");
  // Before this hardening, poll_message_id was overwritten with the actual
  // WhatsApp ID after the send. On an old in-flight dispatch that means a retry
  // would use a NEW generated ID. Preserve that legacy value as the remote ID,
  // then restore the deterministic idempotency key for future retries.
  const legacyPollRemoteId = dispatch.poll_remote_message_id
    || (dispatch.poll_message_id && dispatch.poll_message_id !== pollMessageId ? dispatch.poll_message_id : null);
  const currentMatches = dispatch.announcement_message_id === announcementMessageId
    && dispatch.poll_message_id === pollMessageId
    && (dispatch.poll_remote_message_id || null) === (legacyPollRemoteId || null);
  if (currentMatches) {
    return {
      ...dispatch,
      announcement_message_id: announcementMessageId,
      poll_message_id: pollMessageId,
      poll_remote_message_id: legacyPollRemoteId,
    };
  }
  const { data, error } = await db.from("whatsapp_dispatches").update({
    announcement_message_id: announcementMessageId,
    poll_message_id: pollMessageId,
    poll_remote_message_id: legacyPollRemoteId,
    updated_at: new Date().toISOString(),
  }).eq("id", dispatch.id).select("*").single();
  if (error || !data) throw new Error(error?.message || "dispatch_message_ids_failed");
  return data;
}

async function drainPendingPollVotes(pollMessageId) {
  // The received events are already on disk, including votes received while
  // the poll is being published. Drain respects each poll's own FIFO/backoff.
  await voteInbox.drain();
}

async function sendDispatchInternal(claimedDispatch) {
  let dispatch = await persistDispatchMessageIds(claimedDispatch);
  const { group, auction, card } = await fetchAuctionContext(dispatch);
  trackedGroupJids.add(group.group_jid);
  const linkedDispatches = Array.isArray(auction.dispatches) ? auction.dispatches : [auction.dispatches];
  const commonEnd = linkedDispatches.find(row => row?.queue?.ends_at)?.queue.ends_at;
  const checkCommonEnd = () => { if (commonEnd && Date.parse(commonEnd) <= Date.now()) throw new Error("auction_deadline_passed"); };
  checkCommonEnd();
  if (!["draft", "open"].includes(auction.status)) throw new Error("auction_not_publishable");
  const options = Array.isArray(dispatch.poll_options) ? dispatch.poll_options : [];
  if (!options.length || options.length > 12) throw new Error("invalid_poll_options");
  const caption = buildAuctionCaption(card, auction);
  let announcementJustSent = false;

  if (!dispatch.announcement_sent_at) {
    const announcement = card.image_url
      ? await sock.sendMessage(group.group_jid, { image: { url: card.image_url }, caption }, { messageId: dispatch.announcement_message_id })
      : await sock.sendMessage(group.group_jid, { text: caption }, { messageId: dispatch.announcement_message_id });
    if (!announcement?.key?.id) throw new Error("announcement_send_failed");
    // P-08: fotos de detalhe (até 4) em sequência logo após a principal,
    // ANTES de persistir announcement_sent_at — um crash no meio reenvia
    // anúncio+extras com os MESMOS messageIds estáveis (WhatsApp deduplica).
    // Álbuns nativos são instáveis no Baileys; sequência é 100% confiável.
    const extraImages = Array.isArray(card.extra_images)
      ? card.extra_images.filter(url => typeof url === "string" && /^https:\/\//.test(url)).slice(0, 4)
      : [];
    for (let index = 0; index < extraImages.length; index++) {
      const extra = await sock.sendMessage(group.group_jid, { image: { url: extraImages[index] } }, { messageId: dispatchMessageId(dispatch.id, `extra-${index + 1}`) });
      if (!extra?.key?.id) throw new Error("extra_image_send_failed");
    }
    const sentAt = new Date().toISOString();
    const remoteMessageId = String(announcement.key.id);
    const { error } = await db.from("whatsapp_dispatches").update({
      announcement_remote_message_id: remoteMessageId,
      announcement_sent_at: sentAt,
      updated_at: sentAt,
    }).eq("id", dispatch.id);
    if (error) throw new Error(error.message);
    dispatch = { ...dispatch, announcement_remote_message_id: remoteMessageId, announcement_sent_at: sentAt };
    announcementJustSent = true;
  }

  const pollPending = !dispatch.poll_sent_at || !dispatch.poll_message_json;
  if (pollPending) {
    // Foto primeiro, enquete depois: espera o atraso configurado APENAS
    // quando o anúncio acabou de sair nesta mesma execução — numa
    // retentativa (anúncio já enviado antes, enquete pendente) o envio é
    // imediato, sem queimar tempo de retry.
    if (announcementJustSent && POLL_AFTER_PHOTO_MS > 0) await sleep(POLL_AFTER_PHOTO_MS);
    checkCommonEnd();
  }

  // A enquete passa a ser votável assim que o WhatsApp a recebe. Abra o
  // leilão ANTES do envio para que started_at nunca fique depois do horário
  // real do primeiro voto (o SQL rejeitaria esse evento como stale_event).
  // Também cobre o crash entre o envio da enquete e a atualização do dispatch:
  // se o poll já existe mas a abertura não foi confirmada, abre na retentativa.
  if (auction.status === "draft") {
    await processCommand({ type: "AUCTION_OPEN", eventId: `wa-open:${dispatch.id}`, auctionId: auction.id });
    auction.status = "open";
  }

  if (pollPending) {
    const poll = await sock.sendMessage(group.group_jid, {
      poll: {
        name: dispatch.poll_title,
        values: options.map(option => String(option.label)),
        selectableCount: 1,
        messageSecret: dispatchPollSecret(dispatch.id),
      },
    }, { messageId: dispatch.poll_message_id });
    if (!poll?.key?.id || !poll.message) throw new Error("poll_send_failed");
    const sentAt = new Date().toISOString();
    const realPollMessageId = poll.key.id;
    const serializedPoll = serializeMessage(poll.message);
    dispatch = { ...dispatch, poll_remote_message_id: realPollMessageId, poll_message_json: serializedPoll, poll_sent_at: sentAt };
    pollMessageCache.set(realPollMessageId, { key: poll.key, message: poll.message, dispatch: pollDispatchIdentity(dispatch), ready: false });
    // Keep the decoded message and vote fields only. Never evict a mid-send entry.
    trimPollMessageCache();
    const { error } = await db.from("whatsapp_dispatches").update({
      poll_remote_message_id: realPollMessageId,
      poll_message_json: serializedPoll,
      poll_sent_at: sentAt,
      updated_at: sentAt,
    }).eq("id", dispatch.id);
    if (error) throw new Error(error.message);
  }

  await syncPublicationProjection({ db, auctionId: auction.id, reportError: reportServiceError, values: {
    whatsapp_group_id: group.group_jid,
    poll_id: dispatch.poll_remote_message_id || dispatch.poll_message_id,
    message_id: dispatch.announcement_remote_message_id || dispatch.announcement_message_id,
    updated_at: new Date().toISOString(),
  } });

  const now = new Date().toISOString();
  const { data: sentDispatch, error } = await db.from("whatsapp_dispatches").update({
    status: "sent",
    sent_at: now,
    locked_at: null,
    locked_by: null,
    last_error: null,
    updated_at: now,
  }).eq("id", dispatch.id).select("*").single();
  if (error) throw new Error(error.message);
  dispatch = sentDispatch || { ...dispatch, status: "sent", sent_at: now };

  const remotePollId = dispatch.poll_remote_message_id || dispatch.poll_message_id;
  const cached = pollMessageCache.get(remotePollId);
  if (cached) pollMessageCache.set(remotePollId, { ...cached, dispatch: pollDispatchIdentity(dispatch), ready: true });
  trimPollMessageCache();
  auctionNoticeDrain.wake();
  console.log(`📤 Enquete enviada: ${card.name} → ${group.name}`);
  await drainPendingPollVotes(remotePollId);
  void syncAuctionGroup(group.group_jid);
}

async function sendDispatch(claimedDispatch) {
  const dispatchId = String(claimedDispatch?.id || "");
  if (!dispatchId) return sendDispatchInternal(claimedDispatch);
  const running = dispatchInFlight.get(dispatchId);
  if (running) return running;
  const promise = sendDispatchInternal(claimedDispatch);
  dispatchInFlight.set(dispatchId, promise);
  try {
    return await promise;
  } finally {
    if (dispatchInFlight.get(dispatchId) === promise) dispatchInFlight.delete(dispatchId);
  }
}

async function runScheduler() {
  // Não claimamos lotes com o WhatsApp desconectado: o claim gastaria as 5
  // tentativas do SQL em falhas de socket. Lotes devidos são claimados na
  // reconexão; lotes já enfileirados no Redis esperam lá (com backoff).
  if (!sock || !socketReady || schedulerBusy) return;
  schedulerBusy = true;
  try {
    for (let i = 0; i < 5; i++) {
      const dispatch = await claimDispatch();
      if (!dispatch) break;
      try { await deliverDispatch(dispatch); }
      catch (error) {
        console.error("Falha no disparo:", describeError(error));
        await markDispatchRetry(dispatch, error);
      }
    }
  } catch (error) { reportServiceError("Falha no agendador", error); }
  finally { schedulerBusy = false; }
}

async function auditLateVote(auctionId, participantId, type, eventId, payload) {
  const expected = { auction_id: auctionId, participant_id: participantId, admin_user_id: ADMIN_USER_ID, event_type: type, external_event_id: eventId, payload };
  const { error } = await db.from("auction_events").insert(expected);
  if (!error) return;
  if (error.code !== "23505") throw new Error(error.message);
  // A committed insert can lose its HTTP acknowledgement. Read back the
  // immutable audit before accepting a replay; another unique collision or
  // another event must remain a failure for the durable inbox to handle.
  const { data: existing, error: readError } = await db.from("auction_events")
    .select("auction_id,participant_id,admin_user_id,event_type,external_event_id,payload")
    .eq("external_event_id", eventId).maybeSingle();
  if (readError) throw new Error(readError.message);
  const identity = ["auction_id", "participant_id", "admin_user_id", "event_type", "external_event_id"];
  // Names, rejection wording and winner snapshots can change after delivery.
  // The voter, event time and submitted choice must still identify this vote.
  const vote = ["voter_jid", "phone_e164", "event_at", "option", "amount"];
  if (!existing || !payload.event_at || !payload.voter_jid ||
      identity.some(key => existing[key] !== expected[key]) ||
      vote.some(key => (existing.payload?.[key] ?? null) !== (payload[key] ?? null))) {
    throw new Error("audit_replay_conflict");
  }
}

function logResolvedParticipant(message, participant) {
  if (!voteDebugEnabled || !voteDebugGroup || message?.key?.remoteJid !== voteDebugGroup) return;
  console.log(`[diagnóstico de voto] participante resolvido: ${participant.id.slice(0, 8)}`);
}

async function handlePollVote(dispatch, pollUpdate, originalMessage, delivery, message) {
  const selection = decodeAuctionSelection(pollUpdate.vote, originalMessage, dispatch.poll_options, pollUpdate.emptyPayloadAuthenticated);
  if (selection.kind === 'invalid') throw new VoteReviewError('vote_option_unrecognized');
  if (delivery.hasSourceTimestamp === false || !Number.isSafeInteger(pollUpdate.senderTimestampMs)
      || pollUpdate.senderTimestampMs <= 0 || pollUpdate.senderTimestampMs > 8.64e15) {
    throw new VoteReviewError('vote_timestamp_missing');
  }
  const occurredAt = eventTime(pollUpdate.senderTimestampMs);
  const identity = await resolveVoterIdentity(pollUpdate);
  if (!identity) throw new VoteReviewError('vote_identity_unresolved');
  let participant;
  try {
    participant = await ensureParticipant(identity);
  } catch (error) {
    if (String(error?.message ?? error).includes('whatsapp_identity_conflict')) {
      const { error: auditError } = await db.from('auction_events').upsert({
        auction_id: dispatch.auction_id, admin_user_id: ADMIN_USER_ID,
        event_type: 'WHATSAPP_IDENTITY_CONFLICT', external_event_id: `wa-identity-conflict:${delivery.id}`,
        payload: { identities: uniqueUserJids([identity.voterJid, identity.rawJid, ...(identity.aliases ?? [])]) },
      }, { onConflict: 'external_event_id', ignoreDuplicates: true });
      if (auditError) throw auditError;
      throw new VoteReviewError('whatsapp_identity_conflict');
    }
    throw error;
  }
  logResolvedParticipant(message, participant);

  const option = selection.option;
  const withdrew = selection.kind === 'withdraw';
  const amount = option ? Number(option.amount) : null;
  const isBuyout = Boolean(option && (option.isBuyout || /ARREMATE/i.test(option.label) || option.label.includes('🔥')));
  // Preserve the legacy command ID so a response lost during an upgrade
  // can be reconciled against processed_commands without placing a bid twice.
  const stablePart = `${dispatch.poll_message_id}:${participant.id}:${pollUpdate.senderTimestampMs}`.slice(0, 170);
  const eventId = (withdrew ? `wa-withdraw:${stablePart}` : `wa-vote:${stablePart}:${amount}`).slice(0, 200);
  const lot = String(dispatch.poll_title ?? '—').split('.')[0].trim() || '—';
  const bidder = `participante ${participant.id.slice(0, 8)}`;
  const { data, error } = await db.rpc('apply_whatsapp_auction_vote', {
    p_dispatch_id: dispatch.id,
    p_group_jid: message.key.remoteJid,
    p_participant_id: participant.id,
    p_voter_jid: identity.voterJid,
    p_option_label: option?.label ?? null,
    p_event_id: eventId,
    p_occurred_at: occurredAt,
    p_admin_user_id: ADMIN_USER_ID,
  });
  if (error) {
    const reason = String(error.message ?? 'database_command_failed');
    const closed = /auction_not_open|deadline_expired/.test(reason);
    const expired = reason.includes('withdrawal_window_expired');
    const buyoutRemoval = reason.includes('buyout_withdraw_attempt');
    if (!closed && !expired && !buyoutRemoval && !/participant_not_eligible|stale_event|bid_increment_required/.test(reason)) {
      if (/vote_timestamp_conflict|vote_identity_projection_conflict|vote_bid_origin_mismatch|vote_poll_context_mismatch|invalid_vote_option|invalid_event_time|event_id_conflict/.test(reason)) {
        throw new VoteReviewError(reason);
      }
      throw new Error(reason);
    }
    const rejectedType = buyoutRemoval ? 'BUYOUT_WITHDRAW_ATTEMPT'
      : withdrew && expired ? 'BID_WITHDRAWN_AFTER_WINDOW'
      : withdrew && closed ? 'BID_WITHDRAWN_AFTER_CLOSE'
      : isBuyout && closed ? 'BUYOUT_LOST_RACE' : 'WHATSAPP_VOTE_REJECTED';
    const payload = { voter_jid: identity.voterJid, phone_e164: participant.phone_e164,
      display_name: participant.display_name, event_at: occurredAt, reason: reason.slice(0, 200) };
    if (option) Object.assign(payload, { option: option.label, amount });
    if (isBuyout && closed) {
      const { data: auction, error: readError } = await db.from('auctions')
        .select('winner_participant_id,final_price').eq('id', dispatch.auction_id).maybeSingle();
      if (readError) throw readError;
      Object.assign(payload, { winner_participant_id: auction?.winner_participant_id ?? null,
        final_price: auction?.final_price ?? null });
    }
    let provablyLate = false;
    if (withdrew && closed) {
      const { data: auction, error: readError } = await db.from('auctions').select('scheduled_end_at')
        .eq('id', dispatch.auction_id).maybeSingle();
      if (readError) throw readError;
      const deadline = Date.parse(auction?.scheduled_end_at ?? '');
      provablyLate = Number.isFinite(deadline) && Date.parse(occurredAt) >= deadline;
    }
    await auditLateVote(dispatch.auction_id, participant.id, rejectedType, eventId, payload);
    if (withdrew && closed && delivery.attempts > 0 && !provablyLate) {
      return { review: true, reason: 'withdrawal_rejected_after_retry' };
    }
    if (!withdrew && delivery.attempts > 0) {
      return { review: true, reason: reason.slice(0, 200) };
    }
    console.log(`⚠️ ${withdrew ? 'Retirada recusada' : 'Voto rejeitado'} · lote ${lot} · ${describeError(reason, 100)}`);
    return;
  }

  if (!['applied', 'unchanged', 'replayed', 'stale'].includes(data?.status)) throw new Error('invalid_vote_confirmation');
  if (data.status !== 'applied') return;
  if (data.type === 'BUYOUT_CONFIRMED') {
    console.log(`🏆 ARREMATE: ${bidder} → ${brl(data.amount)} · lote ${lot}`);
    auctionNoticeDrain.wake();
    void auctionNoticeDrain.tick();
    return;
  }
  let action;
  if (data.type === 'BID_WITHDRAWN') {
    action = `❌ Voto removido: ${bidder} → ${brl(data.previousAmount)} · lote ${lot}`;
  } else if (data.type === 'BID_CHANGED') {
    action = `🔄 Voto alterado: ${bidder} → ${brl(data.previousAmount)} → ${brl(data.amount)} · lote ${lot}`;
  } else {
    action = describeVoteReceived({displayName: bidder, amount: data.amount, lot, withdrawnAmount: data.withdrawnAmount});
  }
  const leader = data.leader ? `participante ${data.leader.participantId.slice(0, 8)} → ${brl(data.leader.amount)}` : 'sem lances ativos';
  console.log(`${action} | Maior lance: ${leader}`);
}

async function loadDispatchForPoll(pollMessageId) {
  const cached = pollMessageCache.get(pollMessageId);
  if(cached?.ready && cached.gamePoll)return {gamePoll:cached.gamePoll,cached};
  if (cached?.ready && cached.dispatch) return { dispatch: cached.dispatch, cached };
  const columns = 'id,auction_id,poll_message_id,poll_title,poll_options,poll_message_json';
  const remember = dispatch => {
    if (!dispatch.poll_message_json) return { dispatch, cached };
    const entry = { dispatch: pollDispatchIdentity(dispatch), message: reviveStoredMessage(dispatch.poll_message_json), ready: true };
    pollMessageCache.set(pollMessageId, entry);
    trimPollMessageCache();
    return { dispatch: entry.dispatch, cached: entry };
  };
  const primary = await db.from("whatsapp_dispatches").select(columns).eq("poll_message_id", pollMessageId).maybeSingle();
  if (primary.error) throw new Error(primary.error.message);
  if (primary.data) return remember(primary.data);
  const remote = await db.from("whatsapp_dispatches").select(columns).eq("poll_remote_message_id", pollMessageId).maybeSingle();
  if (remote.error) throw new Error(remote.error.message);
  if(remote.data)return remember(remote.data);
  const game=await db.from('whatsapp_quick_polls').select('id,game_kind,options,correct_index,poll_message_json,winner_event_id,group:whatsapp_groups(group_jid)').eq('poll_message_id',pollMessageId).maybeSingle();
  if(game.error)throw new Error(game.error.message);
  if(game.data){
    pollMessageCache.set(pollMessageId,{gamePoll:game.data,message:game.data.poll_message_json?reviveStoredMessage(game.data.poll_message_json):null,ready:true});
    trimPollMessageCache();
    return {gamePoll:game.data,cached:pollMessageCache.get(pollMessageId)};
  }
  return {dispatch:null,cached};
}

function requestVoteDrain() {
  voteDrainRequested = true;
  if (voteDrainRunning) return voteQueue;
  voteDrainRunning = true;
  voteQueue = voteQueue.catch(error => reportServiceError('Fila de votos', error)).then(async () => {
    while (voteDrainRequested) {
      voteDrainRequested = false;
      await voteInbox.drainReady();
    }
  }).finally(() => { voteDrainRunning = false; });
  return voteQueue;
}

async function applyIncomingPollMessage(message, delivery = {}) {
  // Votos chegam às vezes ENCAPSULADOS (ephemeralMessage etc.) — o conteúdo
  // real é extraído uma vez aqui e em handleIncomingMessages com o MESMO
  // helper, para o voto nunca mais cair no fluxo de "mensagem comum".
  const content = unwrapMessageContent(message?.message);
  const creationKey = content?.pollUpdateMessage?.pollCreationMessageKey;
  const pollMessageId = creationKey?.id;
  if (!pollMessageId) return;

  const cached = pollMessageCache.get(pollMessageId);
  if (cached && !cached.ready) {
    throw new VoteNotReadyError();
  }

  if(!cached && unknownPollWarned.has(pollMessageId)){
    traceTestVote(message, 'enquete desconhecida em cache');
    return;
  }

  const loaded = await loadDispatchForPoll(pollMessageId);
  if(loaded.gamePoll){
    traceTestVote(message, 'enquete de brinde ou quiz localizada');
    const poll=loaded.gamePoll;
    if(poll.game_kind==='legacy'||poll.winner_event_id)return;
    const group=Array.isArray(poll.group)?poll.group[0]:poll.group;
    if(String(message?.key?.remoteJid)!==group?.group_jid){
      traceTestVote(message, 'grupo do voto não corresponde à enquete');
      return;
    }
    const original=loaded.cached?.message || (poll.poll_message_json?reviveStoredMessage(poll.poll_message_json):null);
    if(!original)throw new VoteNotReadyError();
    const decrypted=await decryptIncomingPollVote({sock,message,content,pollMessage:original,pollKey:loaded.cached?.key??creationKey});
    traceTestVote(message, decrypted ? 'voto do brinde decifrado' : 'envelope sem voto decifrável');
    if(decrypted && await handleGameVote({db,poll,pollUpdate:decrypted.pollUpdate,resolveIdentity:resolveVoterIdentity,ensureParticipant,eventTime}))auctionNoticeDrain.wake();
    return;
  }
  const dispatch = loaded.dispatch;
  if (!dispatch?.poll_message_json && !loaded.cached?.message) {
    if (dispatch) throw new VoteNotReadyError();
    traceTestVote(message, 'enquete não localizada');
    // Untracked polls and polls already cleaned up need no production log.
    if (!unknownPollWarned.has(pollMessageId)) {
      if (unknownPollWarned.size >= 200) unknownPollWarned.clear();
      unknownPollWarned.add(pollMessageId);
    }
    return;
  }

  const pollMessage = loaded.cached?.message || reviveStoredMessage(dispatch.poll_message_json);
  const pollKey = loaded.cached?.key || {
    id: pollMessageId,
    remoteJid: creationKey.remoteJid,
    remoteJidAlt: creationKey.remoteJidAlt,
    participant: creationKey.participant,
    participantAlt: creationKey.participantAlt,
    fromMe: creationKey.fromMe,
  };

  const decrypted = await decryptIncomingPollVote({ sock, message, content, pollMessage, pollKey });
  if (!decrypted) {
    throw new VoteReviewError('poll_vote_payload_missing');
  }
  traceTestVote(message, 'voto do leilão decifrado');
  return await handlePollVote(dispatch, decrypted.pollUpdate, pollMessage, delivery, message);
}

async function enrichParticipantFromMessage(message) {
  const groupJid = String(message?.key?.remoteJid ?? "");
  if (!trackedGroupJids.has(groupJid) || unwrapMessageContent(message?.message)?.pollUpdateMessage) return;
  const senderJids = uniqueUserJids([message?.key?.participant, message?.key?.participantAlt]);
  const now = Date.now();
  if (senderJids.length && senderJids.every(jid => {
    const at = enrichmentMemo.get(jid);
    if (at == null) return false;
    if (now - at < ENRICHMENT_TTL_MS) return true;
    enrichmentMemo.delete(jid);
    return false;
  })) return; // resolved recently: no wire call, no RPC
  const identity = await resolveVoterIdentity({ pollUpdateMessageKey: message.key });
  if (!identity) return;
  if (message.pushName && fallbackIdentityName(identity.displayName)) identity.displayName = message.pushName;
  await ensureParticipant(identity);
  for (const jid of uniqueUserJids([identity.voterJid, identity.rawJid, ...(identity.aliases ?? [])])) {
    setBoundedMapEntry(enrichmentMemo, jid, now, ENRICHMENT_CACHE_CAP);
  }
}

async function handleIncomingMessages(messages) {
  for (const message of messages ?? []) {
    rememberMessageSender(message);
    try { await maybeCaptureAnnouncementSticker(message); }
    catch (error) { reportServiceError('Falha ao processar figurinha/comando', error); }
    try { await enrichParticipantFromMessage(message); }
    catch (error) { reportServiceError('Falha ao enriquecer participante por mensagem', error); }
  }
}

// ---------------------------------------------------------------------------
// P-05 — captura da figurinha de abertura ("O leilão vai começar!").
// Fluxo: a conta conectada ou um administrador em BOT_ADMIN_WA_JIDS envia sua figurinha em uma
// conversa e digitar `!figurinha` na mesma conversa. O bot responde com a
// confirmação; a figurinha persiste em bot/data/announcement-sticker.json.
// ---------------------------------------------------------------------------
const maybeCaptureAnnouncementSticker = createStickerCapture({
  getSocket: () => sock,
  adminJids,
  save: saveAnnouncementSticker,
  confirmation: `✅ Figurinha de abertura salva! Ela será enviada ${ANNOUNCE_MINUTES_BEFORE > 0 ? `${ANNOUNCE_MINUTES_BEFORE} minuto(s) antes` : "junto"} do primeiro lote de cada fila, seguida da mensagem com @all.`,
});

// P-07 — Brindes: publica enquetes rápidas criadas no painel (título e
// opções livres com emoji, "quem clicar primeiro leva"). Tabela própria
// (whatsapp_quick_polls) — dispatches exige auction_id. Idempotência:
// sent_at só depois do envio confirmado; messageId estável por brinde.
// SEQUÊNCIA DE ABERTURA (regras + figurinha + @all) — ATÔMICA: uma função,
// uma chave de estado, uma janela. Nunca duplica, nunca inverte a ordem.
// Regras primeiro, figurinha + menções reais depois (3s de intervalo).
// A janela é a da figurinha (BOT_ANNOUNCE_MINUTES_BEFORE, default 5 min).
let openingBusy = false;
async function sendOpeningSequence() {
  if (!sock || !socketReady || openingBusy) return;
  const sticker = loadAnnouncementSticker();
  const rules = loadRulesMessage();
  if (!sticker && !rules.trim()) return;
  openingBusy = true;
  try {
    const windowMs = Math.max(0, ANNOUNCE_MINUTES_BEFORE) * 60_000;
    const horizon = new Date(Date.now() + windowMs).toISOString();
    const floor = new Date(Date.now() - ANNOUNCE_GRACE_MINUTES * 60_000).toISOString();
    const { data: queues, error } = await db.from("auction_publish_queues")
      .select("id,group_id,starts_at,status")
      .in("status", ["scheduled", "running"])
      .lte("starts_at", horizon)
      .gte("starts_at", floor)
      .order("starts_at", { ascending: true })
      .limit(5);
    if (error) throw new Error(error.message);
    const announced = loadAnnouncedQueueIds();
    for (const queue of queues ?? []) {
      if (announced.has(String(queue.id))) continue;
      const { data: group } = await db.from("whatsapp_groups").select("group_jid,active").eq("id", queue.group_id).maybeSingle();
      if (!group?.active) continue;
      try {
        // 1. REGRAS (sempre primeiro, nunca depois da figurinha)
        if (rules.trim()) {
          await sock.sendMessage(group.group_jid, { text: rules });
          console.log(`📘 Regras enviadas (fila ${queue.id}).`);
        }
        // 2. Figurinha (3s depois das regras)
        if (sticker) {
          await new Promise(resolve => setTimeout(resolve, 3_000));
          await sock.sendMessage(group.group_jid, { forward: sticker });
        }
        // 3. Native @all; large groups require the connected account to be admin.
        const opening = await sendOpeningMention({ socket: sock, groupJid: group.group_jid });
        console.log('__LEILAO_MENTION__'+JSON.stringify({issue:opening.collective?'':opening.reason}));
        // 4. Marca APÓS a sequência inteira — UMA chave, uma fila, sem duplicar.
        markQueueAnnounced(queue.id, announced);
        console.log(`📣 Abertura completa (fila ${queue.id}, ${opening.collective ? "@all nativo enviado" : "aviso simples, sem @all"}).`);
      } catch (error) {
        console.error(`Falha na abertura (fila ${queue.id}):`, error?.message || error);
      }
    }
  } catch (error) {
    reportServiceError("Abertura: falha no ciclo", error);
  } finally {
    openingBusy = false;
  }
}

let quickPollsBusy = false;
async function sendDueQuickPolls() {
  if (!sock || !socketReady || quickPollsBusy) return;
  quickPollsBusy = true;
  try {
    const nowIso = new Date().toISOString();
    const { data: pending, error } = await db.from("whatsapp_quick_polls")
      .select("id,group_id,title,options,image_url,scheduled_at,game_kind,correct_index,prize_name,winner_event_id,queue:auction_publish_queues(status),paused_queue:auction_publish_queues()")
      // Anti-join before LIMIT: paused queues cannot occupy both selected
      // slots. The empty embed also keeps standalone polls (no queue).
      .eq("paused_queue.status", "paused")
      .is("paused_queue", null)
      .is("sent_at", null)
      .lte("scheduled_at", nowIso)
      .order("scheduled_at", { ascending: true })
      .order("id", { ascending: true })
      .limit(2);
    if (error) throw new Error(error.message);
    for (const poll of pending ?? []) {
      // Brinde de uma fila PAUSADA espera (o resume re-agenda): sem isso o
      // brinde sairia mesmo com a fila pausada — dispatches não são claimados
      // pausados e os brindes não podem furar isso. Fila ausente = brinde
      // avulso do painel: publica normal.
      if (poll.queue?.status === "paused") continue;
      try {
        const { data: group, error: groupError } = await db.from("whatsapp_groups").select("group_jid,active").eq("id", poll.group_id).maybeSingle();
        if (groupError) throw new Error(`quick_poll_group_lookup_failed: ${groupError.message}`);
        const values = Array.isArray(poll.options) ? poll.options.map(value => String(value)).filter(Boolean).slice(0, 12) : [];
        // Keep unsent records pending. Only a real publication may complete the
        // queue; a missing/inactive group requires correction, never a fake send.
        if (!group?.active || !group.group_jid) throw new Error("quick_poll_group_unavailable");
        if (values.length < 2) throw new Error("quick_poll_invalid_options");
        // Brinde de carta (2026-09-24): a FOTO do prêmio sai antes da enquete,
        // com messageId estável — crash no meio reenvia imagem+enquete (o
        // WhatsApp deduplica os messageIds), igual ao fluxo de dispatches.
        if (typeof poll.image_url === "string" && /^https:\/\//.test(poll.image_url)) {
          const announcement = await sock.sendMessage(group.group_jid, { image: { url: poll.image_url }, caption: poll.game_kind === "quiz" ? `🧩 Quiz · ${poll.prize_name}\n\n${poll.title}` : String(poll.title) }, { messageId: dispatchMessageId(poll.id, "quick-announce") });
          if (!announcement?.key?.id) throw new Error("quick_poll_announcement_send_failed");
        } else if(poll.game_kind==='quiz') {
          const introduction=await sock.sendMessage(group.group_jid,{text:`🧩 Quiz · Prêmio: ${poll.prize_name}`},{messageId:dispatchMessageId(poll.id,'quick-announce')});
          if(!introduction?.key?.id)throw new Error('quick_poll_announcement_send_failed');
        }
        const stableId=dispatchMessageId(poll.id,'quick-poll');
        if(poll.game_kind!=='legacy')pollMessageCache.set(stableId,{gamePoll:poll,ready:false});
        const message = await sock.sendMessage(group.group_jid, {
          poll: { name: String(poll.title), values, selectableCount: 1, messageSecret: dispatchPollSecret(`quick-${poll.id}`) },
        }, { messageId: dispatchMessageId(poll.id, "quick-poll") });
        if (!message?.key?.id || poll.game_kind!=='legacy' && !message.message) throw new Error("quick_poll_send_failed");
        let {data:recorded,error:recordError}=await db.from("whatsapp_quick_polls")
          .update({ sent_at: new Date().toISOString(), poll_message_id: String(message.key.id),...(poll.game_kind!=='legacy'?{poll_message_json:serializeMessage(message.message)}:{}) })
          .eq("id", poll.id).select("id,sent_at,poll_message_id").maybeSingle();
        if (recordError) {
          // A timeout may hide a committed UPDATE. Confirm this exact message
          // once before leaving its local vote cache unready; no polling added.
          const confirmation = await db.from("whatsapp_quick_polls")
            .select("id,sent_at,poll_message_id").eq("id", poll.id).maybeSingle();
          if (confirmation.error) throw new Error(recordError.message);
          recorded = confirmation.data;
        }
        // A cancelled/deleted row or a filtered UPDATE can affect zero rows
        // without an API error. Do not activate votes/report success in that case.
        if(recorded?.id!==poll.id || !recorded.sent_at || recorded.poll_message_id!==String(message.key.id))throw new Error("quick_poll_publication_not_recorded");
        if(poll.game_kind!=='legacy'){
          const entry={gamePoll:{...poll,group:{group_jid:group.group_jid}},key:message.key,message:message.message,ready:false};
          pollMessageCache.set(stableId,entry);pollMessageCache.set(String(message.key.id),entry);
          trimPollMessageCache();
          voteQueue=voteQueue.catch(error=>reportServiceError('Quiz/brinde: fila de votos',error)).then(async()=>{
            entry.ready=true;
            await drainPendingPollVotes(stableId);
            if(message.key.id!==stableId)await drainPendingPollVotes(String(message.key.id));
          });
          await voteQueue;
        }
        auctionNoticeDrain.wake();
        console.log(`🎁 Brinde publicado: "${poll.title}" (${values.length} opções).`);
      } catch (error) {
        // Existing reporter limits this scope to one local line/minute. A bad
        // item must not prevent the other selected item from being attempted.
        reportServiceError("Brinde: falha ao publicar", error);
      }
    }
  } catch (error) {
    reportServiceError("Brinde: falha ao publicar", error);
  } finally {
    quickPollsBusy = false;
  }
}

async function finalizeDueAuctions() {
  if (!sock || !socketReady || finalizeBusy) return;
  finalizeBusy=true;
  try {
    await voteQueue;
    // Snapshot only deadlines already past in the previous scheduler window.
    // A request crossing the deadline must not finalize a newly due auction
    // whose last received vote arrived after this guard was captured.
    const dueBefore = new Date(Date.now() - 5000).toISOString();
    const guard = voteInbox.finalizationGuard();
    if (!guard.safe) return; // An unreadable/full inbox cannot certify any result.
    const {data,error}=await db.rpc("finalize_due_auction_batch_guarded", {
      p_admin_user_id: ADMIN_USER_ID, p_pending_poll_ids: guard.pollIds, p_due_before: dueBefore,
    });
    if(error)throw error;
    if(data>0)auctionNoticeDrain.wake();
  } catch(error){reportServiceError("Falha ao finalizar leilões vencidos",error);}
  finally{finalizeBusy=false;}
}

async function connect() {
  // Each socket gets its own retry guard; a failed replacement must retry too.
  let reconnecting = false;
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
  sock = makeWASocket({ auth: state, browser: Browsers.ubuntu("Chrome"), logger, markOnlineOnConnect: false, syncFullHistory: false, emitOwnEvents: true, getMessage: getStoredPollMessage });
  const activeSocket = sock;
  // Counts only: distinguish no inbound transport from undecryptable messages
  // and database processing, without logging contacts or message bodies.
  const ingress = { transport: 0, messages: 0, votes: 0, ciphertext: 0 };
  const countTransport = () => { ingress.transport++; };
  let ingressTimer;
  if (resourceDebug) {
    sock.ws.on('CB:message', countTransport);
    ingressTimer = setInterval(() => console.log(`[recepção WhatsApp] ${JSON.stringify(ingress)}`), 60_000);
    ingressTimer.unref();
  }

  // Fila persistente de disparos (Fase 3): sobe uma vez por processo, no
  // MESMO processo que é dono do socket. O Redis guarda os jobs entre
  // reinícios; o processor espera a reconexão em vez de falhar.
  if (queueEnabled() && !dispatchQueue) {
    try {
      dispatchQueue = await startQueueWorker({
        fetchDispatch: fetchDispatchById,
        isSocketReady: () => socketReady,
        send: sendDispatch,
        markFailed: markDispatchFailed,
        heartbeat: heartbeatDispatchClaim,
        log: (...args) => console.log(...args),
      });
      console.log("🗂️  Fila de disparos persistente ativa (BullMQ/Redis).");
    } catch (error) {
      console.warn(`Fila persistente indisponível (${describeError(error)}); usando envio direto.`);
      dispatchQueue = null;
    }
  }
  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("contacts.upsert", contacts => contacts.forEach(rememberContact));
  sock.ev.on("contacts.update", contacts => contacts.forEach(rememberContact));
  sock.ev.on("messages.upsert", ({ messages }) => {
    const ordinary = [];
    let receivedVotes = false;
    // Persist ALL poll events synchronously before any enrichment/database
    // await. A failure for one message must not discard the rest of a batch.
    for (const message of messages ?? []) {
      if (resourceDebug) {
        ingress.messages++;
        if (message.messageStubType === 2) ingress.ciphertext++;
      }
      const content = unwrapMessageContent(message?.message);
      if (!content?.pollUpdateMessage?.pollCreationMessageKey?.id) { ordinary.push(message); continue; }
      if (resourceDebug) ingress.votes++;
      rememberMessageSender(message);
      traceTestVote(message, 'evento recebido do WhatsApp');
      try {
        if (voteInbox.enqueue(message, content, { notifyImmediately: false })) {
          receivedVotes = true;
          traceTestVote(message, 'voto gravado na fila');
        }
      }
      catch (error) { reportServiceError('Falha ao guardar voto recebido; confira a fila local', error); }
    }
    if (receivedVotes) {
      voteInbox.status();
      void requestVoteDrain().catch(error => reportServiceError('Fila de votos', error));
    }
    if (ordinary.length) messageQueue = messageQueue.then(() => handleIncomingMessages(ordinary))
      .catch(error => reportServiceError('Fila de mensagens', error));
  });
  sock.ev.on("connection.update", ({ connection, qr, lastDisconnect }) => {
    if (sock !== activeSocket) return;
    if (qr) {
      console.log("\nLeia o QR Code pelo WhatsApp:\n");
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      reconnecting = false;
      socketReady = true;
      console.log(`\n✅ WhatsApp conectado. Worker: ${WORKER_ID}`);
      console.log("Aguardando agendamentos e votos...\n");
      clearInterval(schedulerTimer);
      // REGRAS antes da FIGURINHA, SEQUENCIALMENTE: quando as duas janelas
// estao abertas ao mesmo tempo (bot que subiu atrasado), disparar ambas em
// paralelo nao garante a ordem no grupo — o encadeamento espera as regras
// chegarem antes de soltar a figurinha + @all.
const schedulerCycle = createSerialCycle(async () => {
        // Retry saved votes even when discovery or opening announcements fail.
        await requestVoteDrain();
        const active = await hasPendingWork();
        if (active) await sendOpeningSequence();
        await Promise.all([
          active ? runScheduler() : Promise.resolve(),
          (async () => {
            if (active) await finalizeDueAuctions();
            // Notices can outlive their queue/auction; retain their own backoff.
            await auctionNoticeDrain.tick();
          })(),
          adminNotificationDrain.tick(),
          active ? sendDueQuickPolls() : Promise.resolve(),
          paymentReminderDrain.tick(),
        ]);
      });
schedulerTimer = setInterval(() => {
        // A sequência de abertura (regras + figurinha + @all) precisa TERMINAR
        // antes de qualquer dispatch ser publicado — se rodarem em paralelo,
        // o 1º lote chega no grupo antes do "O leilão vai começar!".
        void schedulerCycle().catch(error => console.error("Falha no ciclo (abertura/agendador):", describeError(error)));
      }, 5000);
      void syncOpenAuctionGroups().catch(error => console.warn("Falha ao sincronizar grupos abertos:", error?.message || error));
      // Disparos/finalize imediatos REMOVIDOS: rodavam em paralelo com a
      // sequência de abertura (regras → figurinha → @all) — invertiam a ordem
      // no grupo (foto/lote antes do @all), antecipavam o finalize e o
      // anúncio de encerrado ANTES da fila ser anunciada. O 1º tick (5s)
      // cobre a recuperação de reconexão com a ordem garantida.
    }
    if (connection === "close") {
      clearInterval(ingressTimer);
      if (ingressTimer) activeSocket.ws.off('CB:message', countTransport);
      groupMetadataCache.clear();
      groupMetadataRequests.clear();
      socketReady = false;
      clearInterval(schedulerTimer);
      const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.data?.reason;
      const cause = code === 408 ? 'timeout' : code === 440 ? 'session_replaced' : code === 401 ? 'logged_out' : 'connection_closed';
      console.log(`__LEILAO_CONNECTION__${JSON.stringify({ code: Number.isInteger(code) ? code : null, cause })}`);
      console.log(`Conexão encerrada (${code ?? "desconhecido"}).`);
      if (code === DisconnectReason.loggedOut) {
        console.error("A sessão foi desconectada pelo WhatsApp. Faça login novamente.");
        process.exit(1);
      }
      if (code === DisconnectReason.connectionReplaced || code === 440) {
        console.error("Erro 440: outra instância substituiu esta conexão. Feche os outros bots antes de iniciar novamente.");
        process.exit(2);
      }
      if (!reconnecting) {
        reconnecting = true;
        console.log("Reconectando em 5 segundos...");
        setTimeout(() => void connect().catch(error => {
          console.error("Falha ao recriar conexão:", describeError(error));
          process.exit(1); // Let the supervisor retry instead of staying disconnected.
        }), 5000);
      }
    }
  });
}

process.on("SIGINT", async () => {
  clearInterval(schedulerTimer);
  console.log("\nEncerrando bot...");
  if (dispatchQueue) await dispatchQueue.close();
  await sleep(100);
  process.exit(0);
});

connect().catch(error => {
  console.error("Erro fatal:", describeError(error));
  process.exit(1);
});
