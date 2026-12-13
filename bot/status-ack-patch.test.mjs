import test from 'node:test';
import assert from 'node:assert/strict';
import { patchStatusAck } from './status-ack-patch.mjs';

test('status uses the same ordered delivery path for live and offline messages', async () => {
  const source = "    // recv a message\n    ws.on('CB:message', async node => {});";
  const patched = patchStatusAck(source);
  assert.equal(patchStatusAck(patched), patched);
  const handlers = new Map(), calls = [];
  const handleMessage = async () => {};
  Function('ws', 'processNode', 'handleMessage', patched)(
    { on: (event, fn) => handlers.set(event, fn) },
    async (...args) => calls.push(args), handleMessage);
  for (const attrs of [{}, { offline: '1' }]) {
    const node = { tag: 'status', attrs };
    await handlers.get('CB:status')(node);
    assert.deepEqual(calls.at(-1), ['message', node, 'processing status', handleMessage]);
  }
});

test('unknown dependency layouts fail closed', () => {
  assert.throws(() => patchStatusAck('unknown'), /Unknown/);
});
