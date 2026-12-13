begin;
set local lock_timeout = '5s';

do $migration$
declare
  definition text := replace(pg_get_functiondef('public.cleanup_old_auctions(integer,integer)'::regprocedure), chr(13), '');
  -- The hosted function and the migration have identical SQL tokens but
  -- different whitespace at these two boundaries.
  old_start text := $old$[[:blank:]]*if[[:space:]]+exists\([[:space:]]*with[[:space:]]+covered[[:space:]]+as[[:space:]]+materialized[[:space:]]*\([[:space:]]*select[[:space:]]+key[[:space:]]+as[[:space:]]+tbl,[[:space:]]*jsonb_object_keys\(value\)[[:space:]]+as[[:space:]]+fingerprint[[:space:]]+from[[:space:]]+jsonb_each\(receipt\.coverage\)[[:space:]]*\)[[:space:]]*select[[:space:]]+1[[:space:]]+from[[:space:]]+\($old$;
  old_end text := $old$[[:blank:]]*\)[[:space:]]*affected[[:space:]]+where[[:space:]]+not[[:space:]]+exists\([[:space:]]*select[[:space:]]+1[[:space:]]+from[[:space:]]+covered[[:space:]]+c[[:space:]]+where[[:space:]]+c\.tbl[[:space:]]*=[[:space:]]*affected\.tbl[[:space:]]+and[[:space:]]+c\.fingerprint[[:space:]]*=[[:space:]]*encode\(sha256\(convert_to\(affected\.row_data::text,[[:space:]]*'UTF8'\)\),[[:space:]]*'hex'\)\)\)[[:space:]]+then$old$;
  new_start text := $new$  if exists(select 1 from (
    select affected.tbl, array_agg(encode(sha256(convert_to(affected.row_data::text,'UTF8')),'hex')) as fingerprints
    from ($new$;
  new_end text := $new$    ) affected
    group by affected.tbl
  ) required where not coalesce((receipt.coverage->required.tbl) ?& required.fingerprints,false)) then$new$;
  old_declare text := '  eligible_ids uuid[];';
  old_checkpoint text := '  -- Check full rows, children, cascades and SET NULL preimages against ONE';
  new_checkpoint text := $new$  -- Large independent audit backlogs must not delay eligible auctions.
  -- Freeze this batch under the existing locks and reuse its exact IDs
  -- for both snapshot verification and deletion.
  select coalesce(array_agg(batch.id),'{}'::uuid[]) into audit_prune_ids from (
    select e.id from public.auction_events e where e.created_at<audit_cutoff
      and not exists(select 1 from public.auctions a where a.id=e.auction_id)
    order by e.created_at,e.id limit 5000
  ) batch;
  select coalesce(array_agg(batch.external_event_id),'{}'::text[]) into command_prune_ids from (
    select p.external_event_id from public.processed_commands p where p.created_at<audit_cutoff
    order by p.created_at,p.external_event_id limit 1000
  ) batch;
  -- Check full rows, children, cascades and SET NULL preimages against ONE$new$;
  old_audit_check text := 'or (t.created_at<audit_cutoff and not exists(select 1 from public.auctions a where a.id=t.auction_id and not(a.id=any(eligible_ids))))';
  old_commands_check text := 'from public.processed_commands t where t.created_at<audit_cutoff';
  old_audit_delete text := 'delete from public.auction_events e where e.created_at < audit_cutoff and not exists(select 1 from public.auctions kept where kept.id=e.auction_id)';
  old_commands_delete text := 'delete from public.processed_commands where created_at < audit_cutoff';
  marker text;
begin
  if (select count(*) from regexp_matches(definition,old_start,'g'))<>1
    or (select count(*) from regexp_matches(definition,old_end,'g'))<>1 then
    raise exception 'cleanup_coverage_definition_changed';
  end if;
  foreach marker in array array[old_declare,old_checkpoint,old_audit_check,old_commands_check,
                               old_audit_delete,old_commands_delete] loop
    if length(definition)-length(replace(definition,marker,''))<>length(marker) then
      raise exception 'cleanup_coverage_definition_changed';
    end if;
  end loop;
  -- Test membership in the existing JSONB keys per table. Keep the same
  -- business rows, immutable snapshot, lock order and all-or-nothing checks.
  definition := replace(definition,old_declare,old_declare||E'\n  audit_prune_ids uuid[];\n  command_prune_ids text[];');
  definition := replace(definition,old_checkpoint,new_checkpoint);
  definition := regexp_replace(regexp_replace(definition,old_start,new_start),old_end,new_end);
  definition := replace(definition,old_audit_check,'or t.id=any(audit_prune_ids)');
  definition := replace(definition,old_commands_check,'from public.processed_commands t where t.external_event_id=any(command_prune_ids)');
  definition := replace(definition,old_audit_delete,'delete from public.auction_events e where e.id=any(audit_prune_ids)');
  definition := replace(definition,old_commands_delete,'delete from public.processed_commands where external_event_id=any(command_prune_ids)');
  execute definition;
end
$migration$;

alter function public.cleanup_old_auctions(integer,integer) set statement_timeout = '12s';

notify pgrst, 'reload schema';
commit;
