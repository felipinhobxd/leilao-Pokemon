import {randomUUID,createHash} from 'node:crypto';
import {createGzip,gzip} from 'node:zlib';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {promisify} from 'node:util';
import {mkdir,open,rename,rm} from 'node:fs/promises';
import path from 'node:path';
export const compressBusinessBackup=promisify(gzip);
export const MAX_BACKUP_BYTES=256*1024*1024;

const transient = error => !error?.code || /^(08|53|57|PGRST00)/.test(error.code) || /timeout|fetch failed|connection|network|52[0-6]|50[234]/i.test(error.message ?? '');
async function readWithRetry(read,signal) {
  for(let attempt=0;;attempt++) {
    signal.throwIfAborted();
    const result=await read();
    if(!result.error || !transient(result.error) || attempt>=2)return result;
    await new Promise(resolve=>setTimeout(resolve,250*2**attempt));
  }
}

// A single database snapshot, transferred in bounded text chunks. PostgreSQL
// offsets count Unicode characters, not JS UTF-16 units or UTF-8 bytes.
export async function readBusinessBackup(db,{signal=AbortSignal.timeout(600_000),chunkCharacters=262144,asBuffer=false,onProgress=()=>{}}={}) {
  if(!Number.isSafeInteger(chunkCharacters)||chunkCharacters<1||chunkCharacters>262144)throw new Error('invalid_backup_chunk_size');
  let id;
  try {
    const exportId=randomUUID();
    const prepared=await db.rpc('prepare_business_backup',{p_export_id:exportId}).abortSignal(signal);
    if(prepared.error)throw new Error('backup_export_unavailable',{cause:prepared.error});
    const meta=prepared.data;id=meta?.id;
    if(!id || !Number.isSafeInteger(meta.characters) || meta.characters<1 || !Number.isSafeInteger(meta.bytes) || meta.bytes<meta.characters || meta.bytes>MAX_BACKUP_BYTES)throw new Error('backup_metadata_invalid');
    if(meta.checksum_scheme && (meta.checksum_scheme!=='sha256-chunks-v1' || chunkCharacters!==262144 || !/^[a-f0-9]{64}$/.test(meta.checksum??'')))throw new Error('backup_checksum_scheme_invalid');
    const manifest=meta.checksum_scheme?createHash('sha256'):null;
    const chunks=[];let bytes=0;
    for(let offset=1;offset<=meta.characters;offset+=chunkCharacters){
      // This RPC only reads an immutable snapshot. Retrying a lost chunk is
      // safe; preparation and business writes are never replayed here.
      const part=await readWithRetry(()=>db.rpc('read_business_backup_chunk',{p_export_id:id,p_offset:offset,p_length:chunkCharacters}).abortSignal(signal),signal);
      if(part.error)throw new Error('backup_chunk_unavailable',{cause:part.error});
      if(typeof part.data!=='string'||!part.data.length)throw new Error('backup_chunk_invalid');
      const chunk=Buffer.from(part.data,'utf8');bytes+=chunk.length;
      if(bytes>meta.bytes)throw new Error('backup_size_mismatch');
      if(manifest)manifest.update(createHash('sha256').update(chunk).digest('hex'),'utf8');
      chunks.push(chunk);onProgress({bytes,totalBytes:meta.bytes});
    }
    if(bytes!==meta.bytes)throw new Error('backup_size_mismatch');
    const confirmationDigest=manifest?.digest('hex');
    if(manifest && confirmationDigest!==meta.checksum)throw new Error('backup_checksum_mismatch');
    const buffer=Buffer.concat(chunks,bytes);
    return {payload:asBuffer?buffer:buffer.toString('utf8'),export_id:id,exported_at:meta.exported_at,bytes:meta.bytes,...(confirmationDigest?{confirmationDigest}:{})};
  }finally{
    if(id){try{await db.rpc('discard_business_backup',{p_export_id:id}).abortSignal(AbortSignal.timeout(10_000));}catch{}}
  }
}


// Stream a consistent export snapshot to disk one bounded chunk at a time.
// Unlike readBusinessBackup(), this never accumulates the full export in RAM.
export async function writeBusinessBackupFile(db,{filePath,signal=AbortSignal.timeout(600_000),chunkCharacters=262144,onProgress=()=>{},gzipFile=false}={}) {
  if(typeof filePath!=='string'||!filePath)throw new Error('backup_file_path_required');
  if(!Number.isSafeInteger(chunkCharacters)||chunkCharacters<1||chunkCharacters>262144)throw new Error('invalid_backup_chunk_size');
  let id,handle,tempPath;
  try {
    const exportId=randomUUID();
    const prepared=await db.rpc('prepare_business_backup',{p_export_id:exportId}).abortSignal(signal);
    if(prepared.error)throw new Error('backup_export_unavailable',{cause:prepared.error});
    const meta=prepared.data;id=meta?.id;
    if(!id||!Number.isSafeInteger(meta.characters)||meta.characters<1||!Number.isSafeInteger(meta.bytes)||meta.bytes<meta.characters||meta.bytes>MAX_BACKUP_BYTES)throw new Error('backup_metadata_invalid');
    if(meta.checksum_scheme&&(meta.checksum_scheme!=='sha256-chunks-v1'||chunkCharacters!==262144||!/^[a-f0-9]{64}$/.test(meta.checksum??'')))throw new Error('backup_checksum_scheme_invalid');

    await mkdir(path.dirname(filePath),{recursive:true});
    tempPath=`${filePath}.${process.pid}.${randomUUID()}.tmp`;
    const manifest=meta.checksum_scheme?createHash('sha256'):null;
    const payloadHash=createHash('sha256');
    let bytes=0;
    async function* verifiedChunks() {
      for(let offset=1;offset<=meta.characters;offset+=chunkCharacters){
        const part=await readWithRetry(()=>db.rpc('read_business_backup_chunk',{p_export_id:id,p_offset:offset,p_length:chunkCharacters}).abortSignal(signal),signal);
        if(part.error)throw new Error('backup_chunk_unavailable',{cause:part.error});
        if(typeof part.data!=='string'||!part.data.length)throw new Error('backup_chunk_invalid');
        const chunk=Buffer.from(part.data,'utf8');
        bytes+=chunk.length;
        if(bytes>meta.bytes)throw new Error('backup_size_mismatch');
        payloadHash.update(chunk);
        if(manifest)manifest.update(createHash('sha256').update(chunk).digest('hex'),'utf8');
        yield chunk;
        onProgress({bytes,totalBytes:meta.bytes});
      }
    }
    const output=createWriteStream(tempPath,{flags:'wx',mode:0o600});
    if (gzipFile) await pipeline(verifiedChunks(),createGzip(),output,{signal});
    else await pipeline(verifiedChunks(),output,{signal});
    if(bytes!==meta.bytes)throw new Error('backup_size_mismatch');
    const confirmationDigest=manifest?manifest.digest('hex'):payloadHash.digest('hex');
    if(manifest&&confirmationDigest!==meta.checksum)throw new Error('backup_checksum_mismatch');
    handle=await open(tempPath,'r+');
    await handle.sync();
    await handle.close();handle=null;
    await rename(tempPath,filePath);tempPath=null;
    return {export_id:id,exported_at:meta.exported_at,bytes:meta.bytes,confirmationDigest};
  } finally {
    if(handle)await handle.close().catch(()=>{});
    if(tempPath)await rm(tempPath,{force:true}).catch(()=>{});
    if(id){try{await db.rpc('discard_business_backup',{p_export_id:id}).abortSignal(AbortSignal.timeout(10_000));}catch{}}
  }
}
