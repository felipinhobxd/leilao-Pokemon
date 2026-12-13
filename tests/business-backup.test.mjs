import test from 'node:test';
import assert from 'node:assert/strict';
import {readBusinessBackup,writeBusinessBackupFile,MAX_BACKUP_BYTES} from '../lib/business-backup.mjs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

test('ordered snapshot checksum detects corruption even when byte counts match',async()=>{
  const payload='a'.repeat(262143)+'😊'+'tail',characters=Array.from(payload);
  const pieces=[characters.slice(0,262144).join(''),characters.slice(262144).join('')];
  const manifest=createHash('sha256');for(const piece of pieces)manifest.update(createHash('sha256').update(piece).digest('hex'));
  const checksum=manifest.digest('hex');let corrupt=false;
  const db={rpc(name,args){return {async abortSignal(){
    if(name==='prepare_business_backup')return {data:{id:'snapshot',characters:characters.length,bytes:Buffer.byteLength(payload),checksum_scheme:'sha256-chunks-v1',checksum}};
    if(name==='read_business_backup_chunk'){const part=pieces[(args.p_offset-1)/262144];return {data:corrupt?part.replace(/^a/,'b'):part};}return {};
  }}}};
  const result=await readBusinessBackup(db,{asBuffer:true});assert.equal(result.payload.toString(),payload);assert.equal(result.confirmationDigest,checksum);
  corrupt=true;await assert.rejects(readBusinessBackup(db),/backup_checksum_mismatch/);
});

test('large snapshot metadata above the old 100 MB limit reaches the bounded chunk reader',async()=>{
  const db={rpc(name){return {async abortSignal(){
    if(name==='prepare_business_backup')return {data:{id:'large',characters:110_000_000,bytes:110_000_000}};
    if(name==='read_business_backup_chunk')return {error:{code:'42501',message:'fixture stop'}};
    return {};
  }}}};
  await assert.rejects(readBusinessBackup(db),/backup_chunk_unavailable/);
  const tooLarge={rpc(){return {async abortSignal(){return {data:{id:'huge',characters:MAX_BACKUP_BYTES+1,bytes:MAX_BACKUP_BYTES+1}};}}}};
  await assert.rejects(readBusinessBackup(tooLarge),/backup_metadata_invalid/);
});

test('a lost read-only chunk retries without preparing a second snapshot and returns UTF-8 bytes',async()=>{
  const payload='Pokémon 😊', chars=Array.from(payload);let preparations=0,reads=0;
  const db={rpc(name,args){return {async abortSignal(){
    if(name==='prepare_business_backup'){preparations++;return {data:{id:'snapshot',characters:chars.length,bytes:Buffer.byteLength(payload)}};}
    if(name==='read_business_backup_chunk'){
      reads++;if(reads===1)return {error:{message:'TypeError: fetch failed'}};
      return {data:chars.slice(args.p_offset-1,args.p_offset-1+args.p_length).join('')};
    }return {};
  }}}};
  const backup=await readBusinessBackup(db,{chunkCharacters:3,asBuffer:true});
  assert.ok(Buffer.isBuffer(backup.payload));assert.equal(backup.payload.toString(),payload);assert.equal(preparations,1);
});

test('snapshot chunks use PostgreSQL Unicode offsets and are discarded after reading',async()=>{
  const payload=JSON.stringify({exported_at:'now',tables:{cards:[{name:'Pikachu 😊 ação'}]}}),characters=Array.from(payload),calls=[];
  const db={rpc(name,args){calls.push({name,args});return {async abortSignal(){
    if(name==='prepare_business_backup')return {data:{id:'snapshot',characters:characters.length,bytes:Buffer.byteLength(payload),exported_at:'now'}};
    if(name==='read_business_backup_chunk')return {data:characters.slice(args.p_offset-1,args.p_offset-1+args.p_length).join('')};
    return {};
  }}}};
  const read=await readBusinessBackup(db,{chunkCharacters:7});assert.equal(read.payload,payload);
  assert.equal(calls.at(-1).name,'discard_business_backup');
  assert.deepEqual(calls.filter(c=>c.name==='read_business_backup_chunk').slice(0,3).map(c=>c.args.p_offset),[1,8,15]);
});
test('incomplete snapshot fails and still releases its temporary row',async()=>{
  let discarded=false;
  const db={rpc(name){return {async abortSignal(){if(name==='prepare_business_backup')return {data:{id:'id',characters:3,bytes:3}};if(name==='read_business_backup_chunk')return {error:{message:'outage'}};discarded=true;return {};}}}};
  await assert.rejects(readBusinessBackup(db),/backup_chunk_unavailable/);assert.equal(discarded,true);
});


test('streaming snapshot writer persists UTF-8 chunks without building a full payload buffer',async()=>{
  const payload=JSON.stringify({pokemon:'Pikachu 😊',price:123.45,notes:'ação e evolução'}),characters=Array.from(payload);
  const directory=await mkdtemp(path.join(tmpdir(),'leilao-backup-stream-'));
  const filePath=path.join(directory,'snapshot.json');
  const calls=[];
  const db={rpc(name,args){calls.push({name,args});return {async abortSignal(){
    if(name==='prepare_business_backup')return {data:{id:'streamed',characters:characters.length,bytes:Buffer.byteLength(payload),exported_at:'now'}};
    if(name==='read_business_backup_chunk')return {data:characters.slice(args.p_offset-1,args.p_offset-1+args.p_length).join('')};
    return {};
  }}}};
  try{
    const result=await writeBusinessBackupFile(db,{filePath,chunkCharacters:7});
    assert.equal(await readFile(filePath,'utf8'),payload);
    assert.equal(result.bytes,Buffer.byteLength(payload));
    assert.equal(result.confirmationDigest,createHash('sha256').update(payload).digest('hex'));
    assert.equal(calls.at(-1).name,'discard_business_backup');
    assert.deepEqual(await readdir(directory),['snapshot.json']);
  }finally{await rm(directory,{recursive:true,force:true});}
});

test('streaming snapshot writer rejects corrupted checksums and removes its temporary file',async()=>{
  const payload='a'.repeat(262143)+'😊'+'tail',characters=Array.from(payload);
  const pieces=[characters.slice(0,262144).join(''),characters.slice(262144).join('')];
  const manifest=createHash('sha256');for(const piece of pieces)manifest.update(createHash('sha256').update(piece).digest('hex'));
  const checksum=manifest.digest('hex');
  const directory=await mkdtemp(path.join(tmpdir(),'leilao-backup-corrupt-'));
  const filePath=path.join(directory,'snapshot.json');
  const db={rpc(name,args){return {async abortSignal(){
    if(name==='prepare_business_backup')return {data:{id:'broken',characters:characters.length,bytes:Buffer.byteLength(payload),checksum_scheme:'sha256-chunks-v1',checksum}};
    if(name==='read_business_backup_chunk')return {data:pieces[(args.p_offset-1)/262144].replace(/^a/,'b')};
    return {};
  }}}};
  try{
    await assert.rejects(writeBusinessBackupFile(db,{filePath}),/backup_checksum_mismatch/);
    assert.deepEqual(await readdir(directory),[]);
  }finally{await rm(directory,{recursive:true,force:true});}
});
