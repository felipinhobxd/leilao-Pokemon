import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { posix } from 'node:path';

const mib = bytes => (bytes / 1048576).toFixed(1);

export function createProcessMonitor() {
  let lastTime = performance.now();
  let lastCpu = process.cpuUsage();
  return () => {
    const now = performance.now();
    const cpu = process.cpuUsage();
    const used = cpu.user - lastCpu.user + cpu.system - lastCpu.system;
    const percent = (used / Math.max(1, now - lastTime) / 10).toFixed(1);
    lastTime = now;
    lastCpu = cpu;
    const memory = process.memoryUsage();
    return `RSS=${mib(memory.rss)} MiB; heap=${mib(memory.heapUsed)}/${mib(memory.heapTotal)} MiB; external=${mib(memory.external)} MiB; arrayBuffers=${mib(memory.arrayBuffers)} MiB; CPU=${percent}% de uma CPU lógica`;
  };
}

export function createContainerMonitor() {
  const group = process.platform === 'linux' && readFile('/proc/self/cgroup', 'utf8')
    .then(value => value.match(/^0::(\/[^\n]*)$/m)?.[1] ?? null, () => null);
  let previous;
  return async () => {
    const location = await group;
    if (!location) return null;
    const root = posix.join('/sys/fs/cgroup', location);
    const read = name => readFile(posix.join(root, name), 'utf8').then(value => value.trim(), () => '');
    const [memory, peak, limit, cpuStat, cpuLimit] = await Promise.all([
      read('memory.current'), read('memory.peak'), read('memory.max'), read('cpu.stat'), read('cpu.max'),
    ]);
    const used = cpuStat.match(/^usage_usec (\d+)$/m)?.[1];
    const throttled = cpuStat.match(/^nr_throttled (\d+)$/m)?.[1];
    const [quota, period] = cpuLimit.split(/\s+/);
    const cores = Number(quota) > 0 && Number(period) > 0 ? Number(quota) / Number(period) : null;
    const now = performance.now();
    const readings = [];
    if (memory) readings.push(`RAM=${mib(Number(memory))} MiB`);
    if (peak) readings.push(`pico=${mib(Number(peak))} MiB`);
    if (limit && limit !== 'max') readings.push(`limite RAM=${mib(Number(limit))} MiB`);
    if (cores) readings.push(`cota CPU cgroup=${(cores * 100).toFixed(1)}% de uma CPU lógica`);
    if (used && previous) {
      const percent = (Number(used) - previous.used) / Math.max(1, now - previous.time) / 10;
      if (percent >= 0) {
        readings.push(`CPU total=${percent.toFixed(1)}% de uma CPU lógica`);
        if (cores) readings.push(`utilização da cota CPU=${(percent / cores).toFixed(1)}%`);
      }
      if (throttled && previous.throttled != null) readings.push(`períodos com limitação=${Number(throttled) - previous.throttled}`);
    }
    if (used) previous = {time: now, used: Number(used), throttled: throttled == null ? null : Number(throttled)};
    return readings.join('; ') || null;
  };
}
