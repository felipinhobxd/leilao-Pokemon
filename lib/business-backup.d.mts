import type {SupabaseClient} from '@supabase/supabase-js';
export declare const MAX_BACKUP_BYTES:number;
type BackupOptions={signal?:AbortSignal;chunkCharacters?:number;onProgress?:(progress:{bytes:number;totalBytes:number})=>void};
export declare function readBusinessBackup(db:SupabaseClient,options:BackupOptions & {asBuffer:true}):Promise<{payload:Buffer;export_id:string;exported_at:string;bytes:number;confirmationDigest?:string}>;
export declare function readBusinessBackup(db:SupabaseClient,options?:BackupOptions & {asBuffer?:false}):Promise<{payload:string;export_id:string;exported_at:string;bytes:number;confirmationDigest?:string}>;
export declare function compressBusinessBackup(payload:string|Buffer):Promise<Buffer>;
