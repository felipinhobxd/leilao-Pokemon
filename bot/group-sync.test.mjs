import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupSync } from './group-sync.mjs';

test('a batch of 89 cards shares one complete group sync; another group stays independent', async () => {
  let calls = 0, now = 0;
  const sync = createGroupSync({ now: () => now, sync: async () => { calls++; return { synced: 194, total: 194 }; } });
  await Promise.all(Array.from({ length: 89 }, () => sync('auction')));
  await sync('auction');
  assert.equal(calls, 1);
  await sync('other');
  assert.equal(calls, 2);
  now = 600_000;
  await sync('auction');
  assert.equal(calls, 3);
});

test('partial and failed syncs retry after a cooldown, with no unhandled rejection', async () => {
  let calls = 0, now = 0;
  const sync = createGroupSync({ now: () => now, sync: async () => {
    calls++;
    if (calls === 1) throw Error('offline');
    return { synced: calls === 2 ? 1 : 2, total: 2 };
  } });
  await assert.rejects(sync('auction'), /offline/);
  await sync('auction'); assert.equal(calls, 1);
  now = 60_000; await sync('auction'); assert.equal(calls, 2);
  now = 120_000; await sync('auction'); assert.equal(calls, 3);
});
