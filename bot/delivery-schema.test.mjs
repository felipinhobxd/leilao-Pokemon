import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDeliverySchema, assertVoteSchema } from './delivery-schema.mjs';
test('delivery schema is checked once and missing migrations block connecting WhatsApp', async () => {
  let calls=0;
  await assertDeliverySchema({ async rpc(name){calls++;assert.equal(name,'bot_delivery_revision');return {data:2};} });
  assert.equal(calls,1);
  for(const result of [{data:0},{data:1},{error:{code:'PGRST202'}},{error:{code:'42883'}}]) {
    await assert.rejects(assertDeliverySchema({rpc:async()=>result}),{code:'delivery_schema_missing'});
  }
  await assert.rejects(assertDeliverySchema({rpc:async()=>({error:{code:'NETWORK'}})}),{code:'NETWORK'});
});

test('voting requires the atomic vote schema and distinguishes database outages', async () => {
  await assertVoteSchema({ async rpc(name) { assert.equal(name, 'bot_vote_revision'); return {data:1}; } });
  await assert.rejects(assertVoteSchema({rpc:async()=>({error:{code:'PGRST202'}})}),{code:'vote_schema_missing'});
  await assert.rejects(assertVoteSchema({rpc:async()=>({error:{code:'503'}})}),{code:'503'});
});
