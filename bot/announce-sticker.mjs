import { finiteNumber } from './numeric-config.mjs';
// P-05 — Figurinha de abertura do leilão: capturada pelo próprio operador e
// retransmitida pelo bot antes do primeiro lote de cada fila.
//
// COMO FUNCIONA (o WhatsApp não mostra ID de figurinha para ninguém):
//   1. Com o bot rodando (`npm run start`), o operador envia a figurinha em
//      QUALQUER conversa (vale "mensagem para você mesmo") e em seguida
//      digita `!figurinha` NA MESMA conversa.
//   2. O bot guarda a última figurinha vista nesse chat (mensagem serializada
//      + key) em bot/data/announcement-sticker.json — persiste entre restarts.
//   3. No agendamento: quando o PRIMEIRO lote de uma fila está a caminho
//      (default: 5 minutos, BOT_ANNOUNCE_MINUTES_BEFORE; 0 = na hora), o bot
//      retransmite a figurinha no grupo + @all nativo (mentionAll), após
//      validar a permissão da conta com groupMetadata.
//
// Estado "já anunciado" por fila em bot/data/announce-state.json (idempotência
// entre restarts; arquivo local como sessão/logs/backups — não é dado do
// negócio, é estado de operação do PC).
//
// BOT_DATA_DIR permite aos TESTES redirecionar o diretório para um temp:
// sem isso a suíte escrevia no estado REAL do operador (bug real: a figurinha
// de produção virou "ABC" de teste — doctor acusou capturada sem captura).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeUserJid } from "./poll-identities.mjs";

const here = join(fileURLToPath(new URL(".", import.meta.url)));
export const DATA_DIR = process.env.BOT_DATA_DIR ? join(process.env.BOT_DATA_DIR) : join(here, "data");
export const STICKER_FILE = join(DATA_DIR, "announcement-sticker.json");
export const ANNOUNCE_STATE_FILE = join(DATA_DIR, "announce-state.json");

export const ANNOUNCE_MINUTES_BEFORE = finiteNumber(process.env.BOT_ANNOUNCE_MINUTES_BEFORE, 5, 0);
// Após o início da fila, o bot ainda avisa por esta janela (restart atrasado
// cobre); além disso a fila fica em silêncio — "vai começar" tardio seria
// mentira. Desacoplado do dispatch: fila "Agora" tem o 1º lote claimado
// antes do anúncio, e fila começando com BRINDE nem tem dispatch na pos. 1.
export const ANNOUNCE_GRACE_MINUTES = finiteNumber(process.env.BOT_ANNOUNCE_GRACE_MINUTES, 15, 0);
// REGRAS DO LEILÃO: enviadas ANTES da figurinha+"O leilão vai começar!" —
// o operador pediu "uns 2 minutos antes" (do anúncio), sempre antes dele.
// O texto é o da operadora (verbatim); sobreponível em
// bot/data/rules-message.json {"text": "..."} sem tocar no código.
export const ANNOUNCE_RULES_MINUTES_BEFORE = Number(process.env.BOT_RULES_MINUTES_BEFORE ?? 2);

// Texto padrão original de 2026-09-25, atualizado pelas decisões de 2026-10-27.
export const DEFAULT_RULES_MESSAGE = `╭── 📘 *REGRAS DO LEILÃO* ୭ ࣪♡
│ Nossa família de focas está pronta? 🦭
┈─╯

Nosso leilão acontece com a ajuda de um bot personalizado. Leiam as regras com atenção e, se surgir alguma dúvida, falem com este número ou com um dos ADMs! ♡

→ As fotos e enquetes chegam em intervalos de aproximadamente *30 a 40 segundos*. Fiquem de olho! ;)

╭── 🗯️ *LANCES E ARREMATES* ୭ ࣪♡

♡ *1.* A última opção da enquete será sempre o *ARREMATE* 🦭. Ao selecioná-la, a carta é sua e o bot anuncia o resultado na hora!

♡ *2.* Se duas pessoas arrematarem quase ao mesmo tempo, vale o *primeiro registro confirmado pelo bot*. Se houver alguma falha, os ADMs vão conferir.

♡ *3.* Nos lances sem arremate, se você selecionar um valor maior e depois mudar para um menor, sem que outra pessoa tenha dado lance, valerá o *maior valor selecionado*. O bot registra as mudanças e avisa quando alguém altera o voto. Isso não permite desfazer um arremate nem retirar um lance após o prazo de *1 minuto*.

♡ *4.* Os lances valem até o horário de encerramento anunciado para a fila. No dia seguinte, enviamos os relatórios no privado de cada participante.

♡ *5.* Os brindes vão para quem clicar primeiro, desde que tenha arrematado pelo menos uma carta no leilão. Caso contrário, o brinde passa para o próximo.

╭── 💳 *PAGAMENTOS* ୭ ࣪♡

♡ *6.* O prazo para pagar é de *até 10 dias*. A data de vencimento será informada em cada leilão. Aceitamos *PIX, OLX e cartão de crédito* — consultem as taxas com a gente!

♡ *7.* A falta de pagamento, sem justificativa ou resposta após *3 tentativas de contato*, resultará em banimento e inclusão na blacklist global de grupos de TCG.

→ Aconteceu algum imprevisto? Conversem com a gente! Para dúvidas sobre cobranças, lances, arremates ou o funcionamento do bot, procurem o *ADM Murilo*. ♡

╭── 📦 *ENVIO E CAIXINHA* ୭ ࣪♡

♡ *8.* *FRETE GRÁTIS* em compras acima de *R$ 300* para Sul e Sudeste ou *R$ 450* para as demais regiões.

♡ *9.* Guardamos suas cartas por *tempo ilimitado*.

♡ *10.* Vocês podem pedir suas cartas a qualquer momento! Fazemos postagens nos dias *15 e 30* de cada mês. Se a data cair em um fim de semana ou surgir algum imprevisto, avisaremos a nova data de envio.

┈─╮
Obrigada por fazerem parte da nossa família de focas. *Bons lances!* 🦭♡
╰── ୭ ࣪♡`;

/** Texto das regras: arquivo em bot/data/rules-message.json vence o default
 * (a operadora pode editar sem redeploy); ausente/corrompido = default. */
export const RULES_MESSAGE_FILE = join(DATA_DIR, "rules-message.json");

export function loadRulesMessage() {
  const override = readJson(RULES_MESSAGE_FILE);
  const text = typeof override?.text === "string" ? override.text.trim() : "";
  return text || DEFAULT_RULES_MESSAGE;
}

function readJson(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null; // arquivo corrompido = sem figurinha; o operador recaptura
  }
}

function writeJson(path, value) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 1), "utf8");
}

/** Última figurinha capturada: { key, message } serializáveis (WAMessage). */
export function loadAnnouncementSticker() {
  const sticker = readJson(STICKER_FILE);
  if (!sticker?.key?.id || !sticker?.message) return null;
  return sticker;
}

export function saveAnnouncementSticker(key, message) {
  if (!key?.id || !message) throw new Error("sticker_key_or_message_missing");
  writeJson(STICKER_FILE, { key, message, saved_at: new Date().toISOString() });
  return { key, message };
}

/** Filas que já receberam a figurinha de abertura (idempotência). */
export function loadAnnouncedQueueIds() {
  const state = readJson(ANNOUNCE_STATE_FILE);
  if (!Array.isArray(state?.announced)) return new Set();
  return new Set(state.announced);
}

export function markQueueAnnounced(queueId, announced = loadAnnouncedQueueIds()) {
  announced.add(String(queueId));
  // Compacta: listas enormes de filas antigas não justificam arquivo crescido.
  const list = [...announced].slice(-500);
  writeJson(ANNOUNCE_STATE_FILE, { announced: list });
  return announced;
}

/** Filas que já receberam as REGRAS (mesmo arquivo, chave própria). */
export function loadRulesAnnouncedQueueIds() {
  const state = readJson(ANNOUNCE_STATE_FILE);
  if (!Array.isArray(state?.rules_announced)) return new Set();
  return new Set(state.rules_announced);
}

export function markQueueRulesAnnounced(queueId, announced = loadRulesAnnouncedQueueIds()) {
  announced.add(String(queueId));
  const state = readJson(ANNOUNCE_STATE_FILE) ?? {};
  const stickers = Array.isArray(state?.announced) ? state.announced : [];
  writeJson(ANNOUNCE_STATE_FILE, { announced: stickers, rules_announced: [...announced].slice(-500) });
  return announced;
}

/** Native collective mention, not a hidden list of individual JIDs. */
export function buildOpeningMessage(mentionAll = true) {
  const text = `📣 ${mentionAll ? "@all " : ""}O leilão vai começar!\nPreparem os lances — o primeiro lote chega em instantes. 🃏🔥`;
  return { text, mentionAll };
}

export function openingMentionPermission(metadata, user) {
  if (!Array.isArray(metadata?.participants) || !metadata.participants.length) {
    return { allowed: false, code: "metadata_unavailable", reason: "Não foi possível confirmar os participantes do grupo." };
  }
  const count = Math.max(Number(metadata.size) || 0, metadata.participants.length);
  if (count <= 32) return { allowed: true, reason: null };
  const own = new Set([user?.id, user?.lid].map(normalizeUserJid).filter(Boolean));
  const self = metadata.participants.find(member =>
    [member.id, member.lid, member.phoneNumber].some(jid => own.has(normalizeUserJid(jid))));
  const isAdmin = self?.admin === "admin" || self?.admin === "superadmin" || own.has(normalizeUserJid(metadata.owner));
  return isAdmin
    ? { allowed: true, reason: null }
    : { allowed: false, code: self ? "mention_denied" : "membership_unconfirmed", reason: "O bot precisa ser administrador para usar @all em grupos com mais de 32 participantes." };
}

/** Used by the real opening sequence and tested without a WhatsApp socket. */
export async function sendOpeningMention({ socket, groupJid, warn = console.warn }) {
  let permission;
  try {
    const metadata = await socket.groupMetadata(groupJid);
    permission = openingMentionPermission(metadata, socket.user);
  } catch {
    permission = { allowed: false, reason: "Falha ao consultar o grupo; não foi possível validar a permissão de @all." };
  }
  if (!permission.allowed) warn(`⚠️ Abertura sem @all: ${permission.reason} Enviando aviso simples.`);
  // Forward the entire payload: rebuilding only text/mentions drops mentionAll.
  await socket.sendMessage(groupJid, buildOpeningMessage(permission.allowed));
  return { collective: permission.allowed, reason: permission.reason };
}
