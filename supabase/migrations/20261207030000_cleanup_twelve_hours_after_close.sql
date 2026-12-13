begin;

do $migration$
declare
  definition text := replace(pg_get_functiondef('public.cleanup_old_auctions(integer,integer)'::regprocedure), chr(13), '');
  -- Accept pretty-printed and single-line function bodies; require one exact policy.
  previous text := $old$where[[:space:]]*coalesce\(d\.poll_sent_at,d\.sent_at,a\.started_at,d\.announcement_sent_at,a\.ended_at,a\.created_at\)<cutoff[[:space:]]*and[[:space:]]*\(a\.status[[:space:]]*in[[:space:]]*\('closed','sold','cancelled'\)[[:space:]]*or[[:space:]]*\(a\.status='draft'[[:space:]]*and[[:space:]]*d\.status[[:space:]]*in[[:space:]]*\('failed','cancelled'\)[[:space:]]*and[[:space:]]*d\.announcement_sent_at[[:space:]]*is[[:space:]]*not[[:space:]]*null\)\)$old$;
  replacement text := $new$where (
      (a.status in ('closed','sold','cancelled') and a.ended_at <= cutoff)
      or (a.status='draft' and d.status in ('failed','cancelled') and d.announcement_sent_at <= cutoff)
    )$new$;
begin
  if (select count(*) from regexp_matches(definition, previous, 'g')) <> 1 then
    raise exception 'cleanup_candidate_policy_changed';
  end if;
  execute regexp_replace(definition, previous, replacement);
end
$migration$;

commit;
