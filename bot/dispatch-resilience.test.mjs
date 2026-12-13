import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source=readFileSync(new URL('./index.mjs',import.meta.url),'utf8');

test('a timed-out card query is preserved as a transport error rather than a terminal missing card',async()=>{
  const failure={message:'TypeError: fetch failed',code:''};
  const db={from(table){const q={select(){return q;},eq(){return q;},async single(){return table==='cards'?{error:failure}:{data:table==='whatsapp_groups'?{active:true}:{card_id:'card'}};}};return q;}};
  const context=vm.createContext({db});
  vm.runInContext(source.slice(source.indexOf('async function fetchAuctionContext('),source.indexOf('async function persistDispatchMessageIds(')),context);
  await assert.rejects(context.fetchAuctionContext({}),error=>error===failure);
});

test('database downtime does not exhaust publication attempts; permanent send errors retain the limit',async()=>{
  let patch,alerts=0;
  const db={from(){return {update(value){patch=value;return {async eq(){return {};}};}};}};
  const context=vm.createContext({db,Date,notifyAdminsDispatchFailed:async()=>{alerts++;}});
  vm.runInContext(source.slice(source.indexOf('async function markDispatchRetry('),source.indexOf('async function fetchAuctionContext(')),context);
  await context.markDispatchRetry({id:'id',attempts:5},new Error('TimeoutError: operation aborted'));
  assert.equal(patch.status,'scheduled');assert.equal(patch.attempts,4);assert.equal(alerts,0);
  await context.markDispatchRetry({id:'id',attempts:5},new Error('poll_send_failed'));
  assert.equal(patch.status,'failed');assert.equal(alerts,1);
});
