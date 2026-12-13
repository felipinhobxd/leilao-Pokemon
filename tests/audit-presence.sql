-- Isolated regression: timestamp-only participant writes must not inflate audit
-- history, but identity/name changes must retain their complete before/after.
begin;
insert into public.participants(id,display_name,whatsapp_id)
values ('10000000-0000-0000-0000-000000000096','Presence fixture','presence-fixture');
do $$
declare before_count bigint; after_count bigint; event_payload jsonb;
begin
 select count(*) into before_count from public.auction_events
 where participant_id='10000000-0000-0000-0000-000000000096' and event_type='participants_UPDATE';
 update public.participants set last_seen_at=clock_timestamp(),updated_at=clock_timestamp()
 where id='10000000-0000-0000-0000-000000000096';
 select count(*) into after_count from public.auction_events
 where participant_id='10000000-0000-0000-0000-000000000096' and event_type='participants_UPDATE';
 if after_count<>before_count then raise exception 'presence_only_change_was_audited'; end if;
 update public.participants set display_name='Updated fixture',last_seen_at=clock_timestamp()
 where id='10000000-0000-0000-0000-000000000096';
 select count(*) into after_count from public.auction_events
 where participant_id='10000000-0000-0000-0000-000000000096' and event_type='participants_UPDATE';
 select payload into event_payload from public.auction_events
 where participant_id='10000000-0000-0000-0000-000000000096' and event_type='participants_UPDATE';
 if after_count<>before_count+1 or event_payload->'before'->>'display_name'<>'Presence fixture'
  or event_payload->'after'->>'display_name'<>'Updated fixture' then
  raise exception 'meaningful_participant_audit_missing';
 end if;
end $$;
rollback;
