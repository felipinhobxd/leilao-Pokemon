// Backup automático dos dados de leilão: o supervisor baixa TODAS as tabelas de
// negócio via RPC export_business_backup e grava bot/backups/backup-YYYY-MM-DD.json.
// Motivação: o painel tem um "Excluir TUDO" com frase de confirmação — e não
// existia NENHUMA cópia dos dados. O bot roda 24h na máquina do operador, então
// é ele quem tira a cópia diária de segurança (independe da Vercel/Supabase UI).
// Retenção: os 30 arquivos mais recentes (BOT_BACKUP_KEEP).
//
// 2026-09-24: o backup também SOBE para o Supabase Storage (bucket privado
// "business-backups", cria se não existir, retenção BOT_BACKUP_CLOUD_KEEP=7) —
// o disco local deixa de ser o único ponto de guarda. Bucket privado + acesso
// apenas com service key (o painel nunca tem a key).
import { createReadStream, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { createGzip } from "node:zlib";
import { Transform } from "node:stream";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { backupRetention } from './numeric-config.mjs';
import { resolveBotResourceProfile } from "./resource-profile.mjs";
import { describeError } from "./error-log.mjs";
import { writeBusinessBackupFile, compressBusinessBackup } from "../lib/business-backup.mjs";

const here = join(fileURLToPath(new URL(".", import.meta.url)));
export const BACKUPS_DIR = join(here, "backups");
export const BACKUP_BUCKET = "business-backups";

export async function uploadBackupToCloud(db, payload, now = new Date(), exportId, confirmationDigest) {
  if (!exportId) throw new Error('backup_export_id_missing');
  const { data: buckets } = await db.storage.listBuckets();
  if (!Array.isArray(buckets) || !buckets.some(bucket => bucket.name === BACKUP_BUCKET)) {
    const { error } = await db.storage.createBucket(BACKUP_BUCKET, { public: false });
    if (error) throw new Error(`bucket_create_failed: ${error.message}`);
  }
  const pad = value => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const compressed = await compressBusinessBackup(payload);
  const { error } = await db.storage
    .from(BACKUP_BUCKET)
    .upload(`backups/backup-${stamp}.json.gz`, compressed, { contentType: "application/gzip", upsert: true });
  if (error) throw new Error(error.message);
  // A successful upload alone does not prove which database snapshot it holds.
  // Register its digest/size/version before authorizing any automatic cleanup.
  const confirmed = await db.rpc('confirm_business_backup', {
    p_export_id: exportId,
    p_payload_sha256: confirmationDigest ?? createHash('sha256').update(payload, 'utf8').digest('hex'),
    p_object_name: `backups/backup-${stamp}.json.gz`,
    p_compressed_bytes: compressed.length,
  }).abortSignal(AbortSignal.timeout(10_000));
  if (confirmed.error || confirmed.data !== true) throw new Error('backup_cloud_confirmation_failed', {cause:confirmed.error});
  // Retenção na nuvem: mantém os N mais recentes (padrão 7 — ponto de
  // recuperação externo semanal; o disco continua guardando 30).
  const keep = backupRetention(process.env.BOT_BACKUP_CLOUD_KEEP, 7);
  const { data: listed } = await db.storage.from(BACKUP_BUCKET).list("backups", { limit: 100, sortBy: { column: "name", order: "desc" } });
  for (const stale of (listed ?? []).slice(keep)) {
    if (!/^backup-\d{8}-\d{4}\.json(?:\.gz)?$/.test(String(stale.name))) continue;
    await db.storage.from(BACKUP_BUCKET).remove([`backups/${stale.name}`]);
  }
  return `backups/backup-${stamp}.json.gz`;
}

export async function uploadBackupFileToCloud(db, filePath, now = new Date(), exportId, confirmationDigest) {
  if (!exportId) throw new Error('backup_export_id_missing');
  const { data: buckets } = await db.storage.listBuckets();
  if (!Array.isArray(buckets) || !buckets.some(bucket => bucket.name === BACKUP_BUCKET)) {
    const { error } = await db.storage.createBucket(BACKUP_BUCKET, { public: false });
    if (error) throw new Error(`bucket_create_failed: ${error.message}`);
  }
  const pad = value => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  let compressedBytes = 0;
  const source = createReadStream(filePath);
  const gzip = filePath.endsWith('.gz') ? null : createGzip();
  const meter = new Transform({
    transform(chunk, encoding, callback) {
      compressedBytes += chunk.length;
      callback(null, chunk);
    },
  });
  source.once("error", error => meter.destroy(error));
  gzip?.once("error", error => meter.destroy(error));
  meter.once("error", () => { source.destroy(); gzip?.destroy(); });
  (gzip ? source.pipe(gzip) : source).pipe(meter);
  try {
    const { error } = await db.storage.from(BACKUP_BUCKET).upload(
      `backups/backup-${stamp}.json.gz`,
      meter,
      { contentType: "application/gzip", upsert: false, duplex: "half" }
    );
    if (error) throw new Error(error.message);
  } catch (error) {
    source.destroy();
    gzip?.destroy();
    meter.destroy();
    throw error;
  }

  const confirmed = await db.rpc('confirm_business_backup', {
    p_export_id: exportId,
    p_payload_sha256: confirmationDigest,
    p_object_name: `backups/backup-${stamp}.json.gz`,
    p_compressed_bytes: compressedBytes,
  }).abortSignal(AbortSignal.timeout(10_000));
  if (confirmed.error || confirmed.data !== true) throw new Error('backup_cloud_confirmation_failed', {cause:confirmed.error});

  const keep = backupRetention(process.env.BOT_BACKUP_CLOUD_KEEP, 7);
  const { data: listed } = await db.storage.from(BACKUP_BUCKET).list("backups", { limit: 100, sortBy: { column: "name", order: "desc" } });
  for (const stale of (listed ?? []).slice(keep)) {
    if (!/^backup-\d{8}-\d{4}\.json(?:\.gz)?$/.test(String(stale.name))) continue;
    await db.storage.from(BACKUP_BUCKET).remove([`backups/${stale.name}`]);
  }
  return `backups/backup-${stamp}.json.gz`;
}

export async function runBusinessBackup(db, now = new Date()) {
  const pad = value => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  mkdirSync(BACKUPS_DIR, { recursive: true });

  const profile = resolveBotResourceProfile();
  const keep = backupRetention(process.env.BOT_BACKUP_KEEP, profile.localBackupKeep);
  const listSnapshots = () => readdirSync(BACKUPS_DIR)
    .filter(name => /^backup-\d{8}-\d{4}\.json(?:\.gz)?$/.test(name))
    .sort()
    .reverse();
  const existing = listSnapshots();
  // Remove abandoned temporary exports from crashed processes, never a valid
  // snapshot. A 24h age guard avoids touching a backup still being written.
  for (const name of readdirSync(BACKUPS_DIR)) {
    if (!/^backup-\d{8}-\d{4}\.json(?:\.gz)?\.\d+\.[a-f0-9-]+\.tmp$/.test(name)) continue;
    try {
      if (Date.now() - statSync(join(BACKUPS_DIR, name)).mtimeMs > 24 * 60 * 60_000) {
        rmSync(join(BACKUPS_DIR, name), { force: true });
      }
    } catch { /* best effort; a failed cleanup must not block the backup */ }
  }
  // Keep the newest previous valid local snapshot while building its
  // replacement. This frees old copies before the temporary export consumes
  // disk, yet preserves one known-good local recovery point if the new export
  // fails or the cloud upload cannot be confirmed.
  const preserveBeforeNew = Math.max(1, keep - 1);
  for (const stale of existing.slice(preserveBeforeNew)) {
    try { rmSync(join(BACKUPS_DIR, stale), { force: true }); } catch { /* best effort */ }
  }

  const gzipFile = profile.profile === 'low-memory';
  const path = join(BACKUPS_DIR, `backup-${stamp}.json${gzipFile ? '.gz' : ''}`);
  const { export_id, confirmationDigest, bytes } = await writeBusinessBackupFile(db, { filePath: path, gzipFile });

  const files = listSnapshots();
  for (const stale of files.slice(keep)) {
    try { rmSync(join(BACKUPS_DIR, stale), { force: true }); } catch { /* melhor deixar o arquivo do que falhar o backup */ }
  }
  let cloudPath = null;
  try {
    cloudPath = await uploadBackupFileToCloud(db, path, now, export_id, confirmationDigest);
  } catch (reason) {
    // Keep the local snapshot if the remote copy cannot be confirmed.
    console.warn("Backup: falha ao subir para o Storage (fica só o local):", describeError(reason));
  }
  return { path, bytes, kept: Math.min(files.length, keep), cloudPath };
}
