import { readFileSync } from "node:fs";
import { finiteNumber } from "./numeric-config.mjs";

const CGROUP_MEMORY_PATHS = [
  "/sys/fs/cgroup/memory.max",
  "/sys/fs/cgroup/memory/memory.limit_in_bytes",
  "/sys/fs/cgroup/memory.limit_in_bytes",
];
const UNLIMITED_SENTINEL_BYTES = 2n ** 60n;
const MEBIBYTE = 1024 * 1024;

export function parseCgroupMemoryLimitBytes(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "max") return null;

  try {
    const bytes = BigInt(raw);
    if (bytes <= 0n || bytes >= UNLIMITED_SENTINEL_BYTES) return null;
    if (bytes > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(bytes);
  } catch {
    return null;
  }
}

export function detectContainerMemoryLimitMb({
  env = process.env,
  readFile = file => readFileSync(file, "utf8"),
} = {}) {
  const configuredMb = Number(env.BOT_MEMORY_LIMIT_MB);
  if (String(env.BOT_MEMORY_LIMIT_MB ?? "").trim() && Number.isFinite(configuredMb) && configuredMb > 0) {
    return Math.floor(configuredMb);
  }

  for (const file of CGROUP_MEMORY_PATHS) {
    try {
      const bytes = parseCgroupMemoryLimitBytes(readFile(file));
      if (bytes !== null) return Math.max(1, Math.floor(bytes / MEBIBYTE));
    } catch {
      // Try the next cgroup layout. Some hosts expose v1, others v2.
    }
  }
  return null;
}

export function resolveBotResourceProfile({
  env = process.env,
  readFile = file => readFileSync(file, "utf8"),
} = {}) {
  const memoryLimitMb = detectContainerMemoryLimitMb({ env, readFile });
  const requested = String(env.BOT_MEMORY_PROFILE ?? "auto").trim().toLowerCase();
  const forceLow = ["low", "small", "512mb", "512m"].includes(requested);
  const forceStandard = ["standard", "normal", "default"].includes(requested);
  const lowMemory = forceLow || (!forceStandard && memoryLimitMb !== null && memoryLimitMb <= 768);

  const maxOldSpaceMb = finiteNumber(
    env.BOT_MAX_OLD_SPACE_MB,
    lowMemory ? 160 : 384,
    128,
    lowMemory ? 192 : 768,
  );
  const maxSemiSpaceMb = finiteNumber(
    env.BOT_MAX_SEMI_SPACE_MB,
    lowMemory ? 4 : 8,
    2,
    lowMemory ? 8 : 16,
  );

  const cacheLimits = {
    contactNames: finiteNumber(env.BOT_CONTACT_CACHE_MAX, lowMemory ? 1200 : 5000, 100, lowMemory ? 3000 : 10000),
    groupMetadata: finiteNumber(env.BOT_GROUP_METADATA_CACHE_MAX, lowMemory ? 16 : 64, 1, lowMemory ? 32 : 256),
    enrichmentMemo: finiteNumber(env.BOT_ENRICHMENT_CACHE_MAX, lowMemory ? 1500 : 5000, 100, lowMemory ? 5000 : 20000),
    pollMessages: finiteNumber(env.BOT_POLL_MESSAGE_CACHE_MAX, lowMemory ? 48 : 200, 16, lowMemory ? 96 : 500),
  };

  return Object.freeze({
    profile: lowMemory ? "low-memory" : "standard",
    memoryLimitMb,
    maxOldSpaceMb,
    maxSemiSpaceMb,
    memoryLogIntervalMs: finiteNumber(env.BOT_MEMORY_LOG_INTERVAL_SECONDS, 300, 60, 3600) * 1000,
    diskLogIntervalMs: finiteNumber(env.BOT_DISK_LOG_INTERVAL_SECONDS, 600, 60, 3600) * 1000,
    logRetentionDays: finiteNumber(env.BOT_LOG_RETENTION_DAYS, lowMemory ? 2 : 14, 1, lowMemory ? 4 : 30),
    localBackupKeep: finiteNumber(env.BOT_BACKUP_KEEP, lowMemory ? 1 : 30, 1, lowMemory ? 2 : 30),
    cacheLimits: Object.freeze(cacheLimits),
  });
}
