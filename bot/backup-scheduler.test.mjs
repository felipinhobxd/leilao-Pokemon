import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('./service.mjs',import.meta.url),'utf8');
function fixture() {
  const state={exports:0,checks:0,events:[],running:0,maxRunning:0,cleanup:[],rpcCalls:[]};
  const now=new Date();
  const context=vm.createContext({Date,process:{env:{BOT_BACKUP_HOUR:'0'}},backupBusy:false,shuttingDown:false,lastBackupDay:'',
    backupRetryBlocked:()=>false,clearBackupFailure(){},markBackupFailure(){},describeError:String,
    getTodayKey:async()=> 'fixture-day',
    hasTodaysCloudBackup:async()=>{state.checks++;return false;},
    runBusinessBackup:async()=>{state.exports++;state.running++;state.maxRunning=Math.max(state.maxRunning,state.running);await Promise.resolve();state.running--;return {path:'private-fixture',bytes:1,kept:1,cloudPath:'private-fixture'};},
    db:{},cleanupBusy:false,lastCleanupAttempt:0,
    operationHealth:{backup:(...args)=>state.events.push(args),cleanup:(...args)=>state.cleanup.push(args)},
    console:{log(){},error(){},warn(){}}});
  vm.runInContext(source.slice(source.indexOf('async function dailyBackup()'),source.indexOf('async function pollBotCommands()')),context);
  return {context,state,now};
}

test('real daily backup and cleanup guard share a single export after asynchronous day lookup',async()=>{
  for(const order of ['cleanup-first','daily-first','two-daily']) {
    const {context:c,state,now}=fixture();
    const calls=order==='cleanup-first'?[c.ensureCloudBackupForCleanup(now),c.dailyBackup()]
      :order==='daily-first'?[c.dailyBackup(),c.ensureCloudBackupForCleanup(now)]:[c.dailyBackup(),c.dailyBackup()];
    await Promise.all(calls);
    assert.equal(state.exports,1,order);assert.equal(state.checks,1,order);assert.equal(state.maxRunning,1);
    assert.equal(c.backupBusy,false);assert.equal(c.lastBackupDay,'fixture-day');
    assert.equal(state.events.filter(row=>row[0]==='failed').length,0);
  }
});

test('shutdown during day lookup cannot launch a daily backup',async()=>{
  const {context:c,state}=fixture();
  c.getTodayKey=async()=>{c.shuttingDown=true;return 'fixture-day';};
  await c.dailyBackup();assert.equal(state.exports,0);assert.equal(state.checks,0);
});

test('existing daily receipt skips export; unavailable backup never certifies cleanup',async()=>{
  const {context:c,state,now}=fixture();c.hasTodaysCloudBackup=async()=>true;
  assert.equal(await c.ensureCloudBackupForCleanup(now),'existing');await c.dailyBackup();assert.equal(state.exports,0);
  const failed=fixture();failed.context.runBusinessBackup=async()=>{throw Error('offline');};
  assert.equal(await failed.context.ensureCloudBackupForCleanup(now),false);
  assert.equal(failed.context.lastBackupDay,'');assert.equal(failed.context.backupBusy,false);
});

const incomplete = { blocked: true, reason: 'backup_coverage_incomplete', deleted: { auctions: 0 } };

function cleanupResponses(context, state, results) {
  context.db.rpc = async (name, args) => {
    assert.equal(name, 'cleanup_old_auctions');
    assert.equal(args.p_hours, 12);
    state.rpcCalls.push(state.exports);
    assert.ok(results.length, 'unexpected additional cleanup');
    return { data: results.shift() };
  };
}

test('a stale same-day snapshot is refreshed once before retrying cleanup', async () => {
  const { context:c,state } = fixture();
  c.lastBackupDay = 'fixture-day';
  cleanupResponses(c,state,[incomplete,{ deleted: { auctions: 2 } }]);
  await Promise.all([c.cleanupOldAuctions(),c.cleanupOldAuctions(),c.dailyBackup()]);
  assert.deepEqual(state.rpcCalls,[0,1]);
  assert.equal(state.exports,1);
  assert.equal(state.checks,0);
  assert.deepEqual(state.cleanup,[['blocked','backup_coverage_incomplete'],['completed',undefined,2]]);
});

test('an upload without a cloud confirmation never authorizes the cleanup retry', async () => {
  const { context:c,state } = fixture();
  c.lastBackupDay = 'fixture-day';
  c.runBusinessBackup = async () => { state.exports++; return {cloudPath:null}; };
  cleanupResponses(c,state,[incomplete]);
  await c.cleanupOldAuctions();
  assert.deepEqual(state.rpcCalls,[0]);
  assert.equal(state.exports,1);
  assert.deepEqual(state.cleanup,[['blocked','backup_coverage_incomplete']]);
  assert.equal(state.events.at(-1)[0],'failed');
});

test('changed records after the refreshed copy stay blocked without another export', async () => {
  const { context:c,state } = fixture();
  c.lastBackupDay='fixture-day';
  cleanupResponses(c,state,[incomplete,incomplete]);
  await c.cleanupOldAuctions();
  assert.deepEqual(state.rpcCalls,[0,1]);
  assert.equal(state.exports,1);
  assert.deepEqual(state.cleanup.at(-1),['blocked','backup_coverage_incomplete',0]);
});

test('a fresh initial backup and a locked database never trigger a redundant refresh', async () => {
  const newBackup=fixture();
  cleanupResponses(newBackup.context,newBackup.state,[incomplete]);
  await newBackup.context.cleanupOldAuctions();
  assert.deepEqual(newBackup.state.rpcCalls,[1]);
  assert.equal(newBackup.state.exports,1);

  const busy=fixture();
  busy.context.lastBackupDay='fixture-day';
  cleanupResponses(busy.context,busy.state,[{ ...incomplete, reason:'maintenance_busy' }]);
  await busy.context.cleanupOldAuctions();
  assert.deepEqual(busy.state.rpcCalls,[0]);
  assert.equal(busy.state.exports,0);
});
