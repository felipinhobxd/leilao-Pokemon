-- One MVCC snapshot, spilled temporary rows, bounded output buffers.
-- A SHA-256 manifest binds every ordered immutable chunk to its receipt.
begin;
alter table public.business_backup_receipts add column if not exists checksum_scheme text not null default 'sha256-payload-v1';
create or replace function public.prepare_business_backup(p_export_id uuid) returns jsonb
language plpgsql security invoker
set search_path='' set timezone='UTC' set statement_timeout='55s' set work_mem='4MB' as $function$
declare
 stamp timestamptz:=clock_timestamp(); names text[]:=array[
 'cards','participants','participant_identities','auctions','bids','purchases','payments','deliveries',
 'warnings','value_change_log','participant_warnings','admin_notifications','auction_events',
 'processed_commands','whatsapp_groups','whatsapp_dispatches','auction_publish_queues',
 'whatsapp_vote_state','whatsapp_quick_polls','payment_reminders','auction_drafts','whatsapp_auction_notices'];
 covered text[]:=array['purchases','payments','deliveries','payment_reminders','auctions','cards','bids',
 'warnings','whatsapp_vote_state','whatsapp_dispatches','auction_publish_queues','value_change_log',
 'participant_warnings','whatsapp_auction_notices','auction_events','processed_commands'];
 name text; ordering text; source_sql text:=''; i integer; piece record;
 buffer text:=''; buffer_characters integer:=0; part text; characters bigint:=0; total_bytes bigint:=0; chunk_index integer:=0;
 chunk_hashes text:=''; checksum text; fingerprints jsonb:='{}'; hashes jsonb;
begin
 if p_export_id is null then raise exception 'invalid_backup_id'; end if;
 if not pg_try_advisory_xact_lock(hashtextextended('business-backup-prepare',0)) then raise exception 'backup_busy'; end if;
 delete from public.business_backup_exports where created_at<clock_timestamp()-interval '30 minutes';
 if exists(select 1 from public.business_backup_exports) then raise exception 'backup_busy'; end if;
 delete from public.business_backup_receipts where created_at<clock_timestamp()-interval '48 hours'
   or (confirmed_at is null and created_at<clock_timestamp()-interval '1 hour');
 -- CTAS is ONE statement: payloads and fingerprints see exactly the same
 -- source rows, including concurrent bids. No large json/jsonb aggregate.
 for i in 1..array_length(names,1) loop
  name:=names[i];
  ordering:=case name when 'participant_identities' then 't.identity'
   when 'processed_commands' then 't.external_event_id'
   when 'value_change_log' then 't.occurred_at desc,t.id desc'
   when 'participant_warnings' then 't.created_at desc,t.id desc'
   when 'admin_notifications' then 't.created_at desc,t.id desc'
   when 'payment_reminders' then 't.last_reminded_at desc nulls last'
   when 'whatsapp_vote_state' then 't.auction_id,t.voter_jid' else 't.id' end;
  source_sql:=source_sql||case when i>1 then ' union all ' else '' end||
   format('select %s as table_order, %L::text as table_name, row_number() over(order by %s) as row_order, to_jsonb(t)::text as row_text from public.%I t',i,name,ordering,name);
 end loop;
 execute 'create temporary table leilao_backup_rows on commit drop as '||source_sql;
 create index on pg_temp.leilao_backup_rows(table_order,row_order);
 -- Coverage is small (one SHA-256 per row); compute it from the exact staged
 -- JSON used below, never by rereading changing business tables.
 foreach name in array covered loop
  select coalesce(jsonb_object_agg(encode(sha256(convert_to(row_text,'UTF8')),'hex'),true),'{}'::jsonb)
   into hashes from pg_temp.leilao_backup_rows where table_order=array_position(names,name);
  fingerprints:=fingerprints||jsonb_build_object(name,hashes);
 end loop;
 insert into public.business_backup_exports(id,payload,created_at) values(p_export_id,'',stamp);
 for piece in
  select content from (
   select 0 as table_order,0::bigint as row_order,
    '{"format_version":2,"audit_window_days":null,"complete_audit":true,"includes_image_bytes":false,"exported_at":'||to_json(stamp)::text||',"tables":{' as content
   union all select n,0::bigint,case when n>1 then ',' else '' end||to_json(names[n])::text||':[' from generate_subscripts(names,1) n
   union all select table_order,row_order,case when row_order>1 then ',' else '' end||row_text from pg_temp.leilao_backup_rows
   union all select n,9223372036854775807::bigint,']' from generate_subscripts(names,1) n
   union all select array_length(names,1)+1,0::bigint,'}}'
  ) parts order by table_order,row_order
 loop
  buffer:=buffer||piece.content;
  buffer_characters:=buffer_characters+length(piece.content);
  while buffer_characters>=262144 loop
   part:=substring(buffer from 1 for 262144);
   total_bytes:=total_bytes+octet_length(part);characters:=characters+length(part);
   if total_bytes>268435456 then raise exception 'backup_too_large'; end if;
   insert into public.business_backup_export_chunks(export_id,position,content) values(p_export_id,chunk_index,part);
   chunk_hashes:=chunk_hashes||encode(sha256(convert_to(part,'UTF8')),'hex');
   chunk_index:=chunk_index+1;buffer:=substring(buffer from 262145);buffer_characters:=buffer_characters-262144;
  end loop;
 end loop;
 if buffer<>'' then
  total_bytes:=total_bytes+octet_length(buffer);characters:=characters+length(buffer);
  if total_bytes>268435456 then raise exception 'backup_too_large'; end if;
  insert into public.business_backup_export_chunks(export_id,position,content) values(p_export_id,chunk_index,buffer);
  chunk_hashes:=chunk_hashes||encode(sha256(convert_to(buffer,'UTF8')),'hex');
 end if;
 checksum:=encode(sha256(convert_to(chunk_hashes,'UTF8')),'hex');
 insert into public.business_backup_receipts(export_id,created_at,payload_sha256,payload_bytes,coverage,checksum_scheme)
 values(p_export_id,stamp,checksum,total_bytes,fingerprints,'sha256-chunks-v1');
 drop table pg_temp.leilao_backup_rows;
 return jsonb_build_object('id',p_export_id,'characters',characters,'bytes',total_bytes,'exported_at',stamp,
  'checksum_scheme','sha256-chunks-v1','checksum',checksum);
end $function$;
revoke all on function public.prepare_business_backup(uuid) from public,anon,authenticated;
grant execute on function public.prepare_business_backup(uuid) to service_role;
notify pgrst,'reload schema';
commit;
