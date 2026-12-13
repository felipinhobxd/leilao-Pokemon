// Share in-flight work and reuse a complete sync during a batch of cards.
// Failed/partial syncs get a shorter cooldown, rather than hammering all members.
export function createGroupSync({ sync, now = Date.now, ttlMs = 600_000, retryMs = 60_000 }) {
  const groups = new Map();
  return async groupJid => {
    const previous = groups.get(groupJid);
    if (previous?.running) return previous.running;
    if (previous && now() < previous.until) return previous.result;
    for (const [jid, entry] of groups) {
      if (!entry.running && now() >= entry.until) groups.delete(jid);
    }
    const entry = { until: 0 };
    groups.set(groupJid, entry);
    entry.running = Promise.resolve().then(() => sync(groupJid)).then(result => {
      entry.result = result;
      entry.until = now() + (result && result.synced === result.total ? ttlMs : retryMs);
      return result;
    }).catch(error => {
      entry.until = now() + retryMs;
      throw error;
    }).finally(() => { entry.running = null; });
    return entry.running;
  };
}
