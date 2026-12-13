import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { backupRetention } from './numeric-config.mjs';
import { uploadBackupFileToCloud } from './backup.mjs';
const source = readFileSync(new URL('./backup.mjs', import.meta.url), 'utf8');

test('actual local backup preserves the new copy and all previous copies with invalid retention', async () => {
  for (const value of ['invalid', '0', '-1', '1.5', 'Infinity']) {
    const removed=[]; let written;
    const context=vm.createContext({process:{env:{BOT_BACKUP_KEEP:value}},Date,backupRetention,
      resolveBotResourceProfile:()=>({localBackupKeep:30}),
      writeBusinessBackupFile:async(_db,{filePath})=>{written=filePath;return {bytes:2,export_id:'fixture'};},
      join:path.join,BACKUPS_DIR:'FICTIONAL-DIRECTORY',mkdirSync(){},
      readdirSync:()=>['backup-20261026-1200.json','backup-20261027-1200.json',...(written?[path.basename(written)]:[])],
      rmSync:file=>removed.push(file),uploadBackupFileToCloud:async()=> 'fixture-cloud',Buffer,console:{warn(){}}});
    vm.runInContext(source.slice(source.indexOf('export async function runBusinessBackup')).replace('export async function','async function'),context);
    const result=await context.runBusinessBackup({},new Date('2026-10-28T12:00:00Z'));
    assert.ok(written);assert.equal(removed.length,0);assert.equal(result.kept,3);
  }
});

test('actual cloud backup confirms the upload but never prunes with invalid cloud retention', async () => {
  let uploaded=false,confirmed=false;const removed=[];
  const context=vm.createContext({process:{env:{BOT_BACKUP_CLOUD_KEEP:'invalid'}},Date,backupRetention,createHash,
    BACKUP_BUCKET:'business-backups',compressBusinessBackup:async()=>Buffer.from('compressed'),AbortSignal});
  const db={storage:{async listBuckets(){return {data:[{name:'business-backups'}]};},from(){return {
    async upload(){uploaded=true;return {};},
    async list(){return {data:[{name:'backup-20261028-1200.json.gz'},{name:'backup-20261027-1200.json.gz'}]};},
    async remove(names){removed.push(...names);return {};},
  };}},rpc(){return {async abortSignal(){confirmed=true;return {data:true};}};}};
  const fn=source.slice(source.indexOf('export async function uploadBackupToCloud'),source.indexOf('export async function uploadBackupFileToCloud'));
  vm.runInContext(fn.replace('export async function','async function'),context);
  await context.uploadBackupToCloud(db,'{}',new Date('2026-10-28T12:00:00Z'),'fixture');
  assert.equal(uploaded,true);assert.equal(confirmed,true);assert.deepEqual(removed,[]);
});


for (const extension of ['.json', '.json.gz']) {
test(`streamed cloud backup from ${extension} confirms the exact gzip size`, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'leilao-cloud-backup-'));
  const filePath = path.join(directory, 'backup' + extension);
  const payload = JSON.stringify({ cards: [{ name: 'Pikachu 😊' }], version: 1 });
  const compressed = gzipSync(payload);
  await writeFile(filePath, extension === '.json.gz' ? compressed : payload);
  let uploaded = Buffer.alloc(0), confirmation = null;
  const removed = [];
  const bucket = {
    async upload(_name, body, options) {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      uploaded = Buffer.concat(chunks);
      assert.equal(options.contentType, 'application/gzip');
      assert.equal(options.duplex, 'half', 'Node fetch requires duplex for streamed request bodies');
      assert.equal(options.upsert, false, 'a new backup must not replace an already confirmed object');
      return { error: null };
    },
      async list() { return { data: [{ name: 'backup-20261213-1200.json.gz' }] }; },
    async remove(names) { removed.push(...names); return { error: null }; },
  };
  const db = {
    storage: {
      async listBuckets() { return { data: [{ name: 'business-backups' }] }; },
      from(name) { assert.equal(name, 'business-backups'); return bucket; },
    },
    rpc(name, args) {
      assert.equal(name, 'confirm_business_backup');
      confirmation = args;
      return { async abortSignal() { return { data: true, error: null }; } };
    },
  };
  try {
    const result = await uploadBackupFileToCloud(
      db, filePath, new Date(2026, 11, 13, 12), 'export-1',
      createHash('sha256').update(payload).digest('hex')
    );
    assert.equal(result, 'backups/backup-20261213-1200.json.gz');
    assert.equal(gunzipSync(uploaded).toString('utf8'), payload);
    if (extension === '.json.gz') assert.deepEqual(uploaded, compressed);
    assert.equal(confirmation.p_compressed_bytes, uploaded.length);
    assert.equal(confirmation.p_export_id, 'export-1');
    assert.equal(removed.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
}


test('low-memory backup prunes old local copies before writing but keeps the newest valid recovery point', async () => {
  const removed=[]; let written=false;
  const files=['backup-20261210-1200.json','backup-20261211-1200.json','backup-20261212-1200.json'];
  const context=vm.createContext({
    process:{env:{BOT_BACKUP_KEEP:'1'}},Date,backupRetention,
    resolveBotResourceProfile:()=>({localBackupKeep:1}),
    writeBusinessBackupFile:async()=>{written=true;assert.deepEqual(files,['backup-20261212-1200.json']);throw new Error('simulated disk full');},
    join:path.join,BACKUPS_DIR:'FICTIONAL-DIRECTORY',mkdirSync(){},
    readdirSync:()=>[...files],
    statSync:()=>({mtimeMs:0}),
    rmSync:file=>{removed.push(path.basename(file));const i=files.indexOf(path.basename(file));if(i>=0)files.splice(i,1);},
    uploadBackupFileToCloud:async()=>null,Buffer,console:{warn(){}},
  });
  vm.runInContext(source.slice(source.indexOf('export async function runBusinessBackup')).replace('export async function','async function'),context);
  await assert.rejects(context.runBusinessBackup({},new Date('2026-12-13T12:00:00Z')),/simulated disk full/);
  assert.equal(written,true);
  assert.deepEqual(removed,['backup-20261211-1200.json','backup-20261210-1200.json']);
  assert.deepEqual(files,['backup-20261212-1200.json']);
});
