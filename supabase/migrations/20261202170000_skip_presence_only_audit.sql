-- Presence timestamps change on almost every WhatsApp identity resolution.
-- Keep the participant row and all meaningful audit events, but avoid copying
-- the entire before/after participant payload for timestamp-only updates.
create or replace function public.audit_admin_change() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  actor uuid;
  auction_id uuid;
  participant_id uuid;
begin
  if tg_table_name = 'participants' and tg_op = 'UPDATE'
     and (to_jsonb(old) - 'last_seen_at' - 'updated_at')
       = (to_jsonb(new) - 'last_seen_at' - 'updated_at') then
    return new;
  end if;
  actor := nullif(current_setting('app.admin_user_id', true), '')::uuid;
  if tg_table_name = 'auctions' then auction_id := new.id; end if;
  if tg_table_name = 'participants' then participant_id := new.id; end if;
  insert into public.auction_events
    (auction_id, participant_id, admin_user_id, event_type, payload)
  values
    (auction_id, participant_id, actor, tg_table_name || '_' || tg_op,
     jsonb_build_object('before', case when tg_op = 'UPDATE' then to_jsonb(old) else null end,
                        'after', to_jsonb(new)));
  return new;
end $$;
