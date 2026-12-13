-- Disposable PostgreSQL only. The backlog is independent of expired auctions.
begin;
insert into public.auction_events(event_type,payload,created_at)
select 'cleanup_batch_fixture',jsonb_build_object('index',i),now()-interval '8 days'+i*interval '1 millisecond'
from generate_series(1,5001)i;
insert into public.processed_commands(external_event_id,request,result,created_at)
select 'cleanup-batch-'||i,'{}','{}',now()-interval '8 days'+i*interval '1 millisecond'
from generate_series(1,1001)i;
insert into public.auction_events(event_type) values('recent_cleanup_batch_fixture');
with card as (insert into public.cards(name,starting_price) values('Cleanup batch fixture',1) returning id)
insert into public.auctions(card_id,status,starting_price,ended_at)
select id,'closed',1,now()-interval '13 hours' from card;
set local role service_role;
do $$
declare result jsonb;
begin
  perform public.test_confirm_backup();
  result:=public.cleanup_old_auctions();
  if (result->'deleted'->>'auctions')::integer is distinct from 1
     or (result->'deleted'->>'audit_events')::integer is distinct from 5000
     or (result->'deleted'->>'processed_commands')::integer is distinct from 1000
     or not exists(select 1 from public.auction_events where event_type='cleanup_batch_fixture' and payload->>'index'='5001')
     or not exists(select 1 from public.processed_commands where external_event_id='cleanup-batch-1001') then
    raise exception 'audit_batch_did_not_preserve_remaining_rows: %',result;
  end if;
  result:=public.cleanup_old_auctions();
  if (result->'deleted'->>'audit_events')::integer is distinct from 1
     or (result->'deleted'->>'processed_commands')::integer is distinct from 1
     or not exists(select 1 from public.auction_events where event_type='recent_cleanup_batch_fixture') then
    raise exception 'next_batch_did_not_complete_old_audit_safely: %',result;
  end if;
end $$;
rollback;
