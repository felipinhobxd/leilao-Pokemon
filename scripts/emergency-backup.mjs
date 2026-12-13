// Read-only recovery copy when the atomic database exporter is unavailable.
// These files NEVER receive a cleanup receipt: tables are read at different times.
import { createClient } from '@supabase/supabase-js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { RECOVERY_TABLES } from '../lib/recovery-package.mjs';

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw Error('Configure o ambiente privado do bot.');
const directory = resolve(process.argv[2] ?? `bot/backups/emergency-${new Date().toISOString().replace(/[:.]/g,'-')}`);
mkdirSync(directory, {recursive:true});
const manifestPath=join(directory,'manifest.json');
const manifest=existsSync(manifestPath)?JSON.parse(readFileSync(manifestPath,'utf8')):{
  started_at:new Date().toISOString(),source_origin:process.env.SUPABASE_URL,
  snapshot_consistency:'non_atomic',cleanup_authorized:false,tables:{},
};
if(manifest.source_origin!==process.env.SUPABASE_URL || manifest.snapshot_consistency!=='non_atomic')throw Error('Destino incompatível.');
const checkpoint=()=>writeFileSync(manifestPath,JSON.stringify(manifest,null,2),{mode:0o600});
const db=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{
  db:{retry:false},auth:{persistSession:false,autoRefreshToken:false},
  global:{fetch:(url,init)=>fetch(url,{...init,signal:AbortSignal.timeout(6000)})},
});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function readPage(table,keys,cursor) {
  for(let attempt=0;;attempt++) {
    let query=db.from(table).select('*').limit(1000);
    for(const key of keys)query=query.order(key,{ascending:true});
    if(cursor) {
      if(keys.length===1)query=query.gt(keys[0],cursor[keys[0]]);
      else query=query.or(`${keys[0]}.gt.${cursor[keys[0]]},and(${keys[0]}.eq.${cursor[keys[0]]},${keys[1]}.gt.${cursor[keys[1]]})`);
    }
    const result=await query;
    if(!result.error)return result.data;
    if(attempt>=4 || (result.error.code && !/^(08|53|57|PGRST00)/.test(result.error.code)))throw Error(`${table}: ${result.error.message}`);
    await pause(500*(attempt+1));
  }
}

// Copy operational records before the large audit history.
const tables=[...RECOVERY_TABLES.filter(t=>!['auction_events','processed_commands'].includes(t)),'processed_commands','auction_events'];
try {
  for(const table of tables) {
    if(manifest.tables[table]?.complete)continue;
    const keys=table==='participant_identities'?['identity']:table==='processed_commands'?['external_event_id']:table==='whatsapp_vote_state'?['auction_id','voter_jid']:['id'];
    const partial=join(directory,`${table}.partial.json`),file=join(directory,`${table}.json`);
    let cursor=null,count=0,bytes=0;const hash=createHash('sha256');
    const write=text=>{bytes+=Buffer.byteLength(text);if(bytes>256*1024*1024)throw Error('Limite de tamanho da tabela excedido.');appendFileSync(partial,text);hash.update(text);};
    writeFileSync(partial,'',{mode:0o600});write('[');
    let lastLog=0;
    for(;;) {
      const rows=await readPage(table,keys,cursor);
      if(!rows.length)break;
      for(const row of rows){write(`${count?',':''}${JSON.stringify(row)}`);count++;}
      cursor=rows.at(-1);
      if(Date.now()-lastLog>15000){console.log(`${table}: ${count} registros copiados`);lastLog=Date.now();}
      if(rows.length<1000)break;
    }
    write(']');renameSync(partial,file);
    manifest.tables[table]={complete:true,rows:count,bytes,sha256:hash.digest('hex'),read_completed_at:new Date().toISOString()};checkpoint();
  }
  manifest.completed_at=new Date().toISOString();manifest.complete=true;checkpoint();
  // Keep individual tables and also provide a compact private cloud copy.
  const assembled=join(directory,'recovery.json');
  writeFileSync(assembled,JSON.stringify({format_version:2,exported_at:manifest.started_at,snapshot_consistency:'non_atomic',cleanup_authorized:false,complete_audit:false}).slice(0,-1)+',"tables":{',{mode:0o600});
  for(const [index,table] of RECOVERY_TABLES.entries()) {
    appendFileSync(assembled,`${index?',':''}${JSON.stringify(table)}:`);
    const stream=createReadStream(join(directory,`${table}.json`));
    for await(const bytes of stream)appendFileSync(assembled,bytes);
  }
  appendFileSync(assembled,'}}');
  const gzip=join(directory,'recovery.json.gz');
  await pipeline(createReadStream(assembled),createGzip(),createWriteStream(gzip,{mode:0o600}));
  const bucket=await db.storage.getBucket('business-backups');
  if(bucket.error || bucket.data?.public!==false)throw Error('Cópia local pronta; não foi possível confirmar o bucket privado.');
  const cloudPath=`emergency/${manifest.started_at.replace(/[:.]/g,'-')}.json.gz`;
  const uploaded=await db.storage.from('business-backups').upload(cloudPath,readFileSync(gzip),{contentType:'application/gzip',upsert:false});
  if(uploaded.error)throw Error(`Cópia local pronta; upload falhou: ${uploaded.error.message}`);
  manifest.cloud_path=cloudPath;checkpoint();
  console.log(`EMERGENCY_COPY_COMPLETE ${directory}; cloud=${cloudPath}; snapshot_consistency=non_atomic; cleanup_authorized=false`);
} catch(error) {
  manifest.last_error=error.message;manifest.failed_at=new Date().toISOString();checkpoint();
  console.error(error.message);process.exitCode=1;
}
