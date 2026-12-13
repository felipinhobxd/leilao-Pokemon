begin;
insert into auth.users(id) values ('00000000-0000-0000-0000-000000000071');
insert into public.admin_profiles(user_id,display_name) values ('00000000-0000-0000-0000-000000000071','Vote test');
create function pg_temp.vote_check(ok boolean,message text) returns void language plpgsql as $$
begin if ok is distinct from true then raise exception 'ASSERT: %',message; end if; end $$;
create function pg_temp.vote_command(command jsonb) returns jsonb language sql as $$
select public.process_auction_command(command,'00000000-0000-0000-0000-000000000071') $$;
create function pg_temp.whatsapp_vote(dispatch uuid,person uuid,jid text,label text,event_id text,event_at timestamptz)
returns jsonb language sql as $$
select public.apply_whatsapp_auction_vote(dispatch,'vote-test@g.us',person,jid,label,event_id,event_at,'00000000-0000-0000-0000-000000000071') $$;

set local role service_role;
do $$
declare
  card uuid; auction uuid; dispatch uuid; wa_group uuid; first_person uuid; second_person uuid; third_person uuid;
  stamp timestamptz := clock_timestamp()-interval '2 minutes';
  result jsonb;
begin
  card := (pg_temp.vote_command('{"type":"CARD_CREATE","eventId":"atomic-card","data":{"name":"Test","starting_price":10,"buyout_price":100}}')->>'id')::uuid;
  auction := (pg_temp.vote_command(jsonb_build_object('type','AUCTION_CREATE','eventId','atomic-auction','data',jsonb_build_object('card_id',card)))->>'id')::uuid;
  perform pg_temp.vote_command(jsonb_build_object('type','AUCTION_OPEN','eventId','atomic-open','auctionId',auction));
  update public.auctions set started_at=stamp-interval '1 second',scheduled_end_at=clock_timestamp()+interval '10 minutes' where id=auction;
  first_person := (pg_temp.vote_command('{"type":"PARTICIPANT_CREATE","eventId":"atomic-p1","data":{"display_name":"First","whatsapp_id":"atomic-p1"}}')->>'id')::uuid;
  second_person := (pg_temp.vote_command('{"type":"PARTICIPANT_CREATE","eventId":"atomic-p2","data":{"display_name":"Second","whatsapp_id":"atomic-p2"}}')->>'id')::uuid;
  third_person := (pg_temp.vote_command('{"type":"PARTICIPANT_CREATE","eventId":"atomic-p3","data":{"display_name":"Third","whatsapp_id":"atomic-p3"}}')->>'id')::uuid;
  insert into public.whatsapp_groups(group_jid,name) values('vote-test@g.us','Test') returning id into wa_group;
  insert into public.whatsapp_dispatches(auction_id,group_id,scheduled_at,poll_message_id,status,poll_options)
  values(auction,wa_group,stamp,'fixture','sent','[{"label":"20","amount":20},{"label":"30","amount":30},{"label":"40","amount":40},{"label":"ARREMATE","amount":100,"isBuyout":true}]')
  returning id into dispatch;

  result := pg_temp.whatsapp_vote(dispatch,second_person,'2@lid','20','wa-vote:other',stamp);
  perform pg_temp.vote_check(result->>'type'='BID_PLACED' and result#>>'{leader,participantId}'=second_person::text,'first vote becomes leader');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid','30','wa-vote:first',stamp+interval '1 second');
  perform pg_temp.vote_check(result#>>'{leader,participantId}'=first_person::text,'higher bid becomes leader');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'5511000000000@s.whatsapp.net','40','wa-vote:change',stamp+interval '2 seconds');
  perform pg_temp.vote_check(result->>'type'='BID_CHANGED' and (result->>'previousAmount')::numeric=30,'PN resolves to the same state as LID');
  perform pg_temp.vote_check((select count(*)=1 from public.whatsapp_vote_state where auction_id=auction and participant_id=first_person),'one canonical state shared by aliases');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:first',stamp+interval '3 seconds');
  perform pg_temp.vote_check(result->>'type'='BID_WITHDRAWN' and result#>>'{leader,participantId}'=second_person::text,'withdrawal changes the highest bidder immediately');
  perform pg_temp.vote_check(not exists(select 1 from public.bids where auction_id=auction and participant_id=first_person and status='active'),'withdrawn leader no longer active');
  perform pg_temp.vote_check((select not active and amount is null from public.whatsapp_vote_state where auction_id=auction and participant_id=first_person),'withdrawal clears state in the same transaction');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:first',stamp+interval '3 seconds');
  perform pg_temp.vote_check(result->>'status'='replayed','same withdrawal is safe to retry after lost acknowledgement');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid','40','wa-vote:delayed',stamp+interval '2 seconds');
  perform pg_temp.vote_check(result->>'status'='stale','older vote cannot restore withdrawn offer');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'5511000000000@s.whatsapp.net','30','wa-vote:rebid',stamp+interval '4 seconds');
  perform pg_temp.vote_check(result->>'type'='BID_PLACED' and result#>>'{leader,participantId}'=first_person::text,'rebid is new active leader');
  perform pg_temp.vote_check((select count(*)=1 from public.participant_warnings where auction_id=auction and participant_id=first_person),'reduction after withdrawal still issues its warning');
  perform pg_temp.vote_check(pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:first',stamp+interval '3 seconds')->>'status'='replayed','old replay cannot erase rebid');
  begin
    perform pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:ambiguous',stamp+interval '4 seconds');
    raise exception 'EXPECTED_ERROR';
  exception when others then if sqlerrm<>'vote_timestamp_conflict' then raise; end if; end;
  begin
    perform pg_temp.whatsapp_vote(dispatch,first_person,'1@lid','unknown','wa-vote:bad',stamp+interval '5 seconds');
    raise exception 'EXPECTED_ERROR';
  exception when others then if sqlerrm<>'invalid_vote_option' then raise; end if; end;
  begin
    perform pg_temp.whatsapp_vote(dispatch,third_person,'1@lid','40','wa-vote:projection-collision',stamp+interval '6 seconds');
    raise exception 'EXPECTED_ERROR';
  exception when others then if sqlerrm<>'vote_identity_projection_conflict' then raise; end if; end;
  perform pg_temp.vote_check(not exists(select 1 from public.bids where auction_id=auction and participant_id=third_person)
    and not exists(select 1 from public.processed_commands where external_event_id='wa-vote:projection-collision'),
    'projection failure rolls back the financial command');

  -- A legacy command committed but its independent projection did not.
  perform pg_temp.vote_command(jsonb_build_object('type','BID_PLACED','eventId','wa-vote:legacy','auctionId',auction,
    'participantId',third_person,'amount',40,'occurredAt',stamp+interval '7 seconds'));
  result := pg_temp.whatsapp_vote(dispatch,third_person,'3@lid','40','wa-vote:legacy',stamp+interval '7 seconds');
  perform pg_temp.vote_check(result->>'status'='replayed'
    and exists(select 1 from public.whatsapp_vote_state where auction_id=auction and participant_id=third_person and active),
    'legacy split write is repaired without repeating the financial command');

  -- Model a historical tie whose older bid has only its processing timestamp.
  update public.bids set amount=30,whatsapp_event_at=null,processed_at=stamp+interval '1 second'
    where auction_id=auction and participant_id=second_person and status='active';
  result := pg_temp.whatsapp_vote(dispatch,third_person,'3@lid',null,'wa-withdraw:legacy',stamp+interval '8 seconds');
  perform pg_temp.vote_check(result#>>'{leader,participantId}'=second_person::text,
    'legacy processing time breaks a tie after the leader withdraws');

  update public.auctions set scheduled_end_at=clock_timestamp()-interval '1 second' where id=auction;
  begin
    perform pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:closed',clock_timestamp());
    raise exception 'EXPECTED_ERROR';
  exception when others then if sqlerrm<>'deadline_expired' then raise; end if; end;
  perform pg_temp.vote_check((select active and amount=30 from public.whatsapp_vote_state where auction_id=auction and participant_id=first_person),'rejected withdrawal keeps prior state');

  card := (pg_temp.vote_command('{"type":"CARD_CREATE","eventId":"atomic-buyout-card","data":{"name":"Buyout test","starting_price":10,"buyout_price":100}}')->>'id')::uuid;
  auction := (pg_temp.vote_command(jsonb_build_object('type','AUCTION_CREATE','eventId','atomic-buyout-auction','data',jsonb_build_object('card_id',card)))->>'id')::uuid;
  perform pg_temp.vote_command(jsonb_build_object('type','AUCTION_OPEN','eventId','atomic-buyout-open','auctionId',auction));
  stamp := clock_timestamp();
  insert into public.whatsapp_dispatches(auction_id,group_id,scheduled_at,poll_message_id,status,poll_options)
  values(auction,wa_group,stamp,'fixture-buyout','sent','[{"label":"ARREMATE","amount":100,"isBuyout":true}]')
  returning id into dispatch;
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid','ARREMATE','wa-vote:buyout',stamp);
  perform pg_temp.vote_check(result->>'type'='BUYOUT_CONFIRMED' and (result->>'amount')::numeric=100,'buyout uses the authoritative sale amount');
  result := pg_temp.whatsapp_vote(dispatch,first_person,'1@lid','ARREMATE','wa-vote:buyout',stamp);
  perform pg_temp.vote_check(result->>'status'='replayed' and
    (select count(*)=1 from public.purchases where auction_id=auction),'buyout retry creates one purchase');
  begin
    perform pg_temp.whatsapp_vote(dispatch,first_person,'1@lid',null,'wa-withdraw:buyout',clock_timestamp());
    raise exception 'EXPECTED_ERROR';
  exception when others then if sqlerrm<>'buyout_withdraw_attempt' then raise; end if; end;
  perform pg_temp.vote_check((select active and is_buyout from public.whatsapp_vote_state where auction_id=auction and participant_id=first_person),
    'already accepted buyout cannot be removed by a poll');

  perform pg_temp.vote_check(not has_function_privilege('authenticated',
    'public.apply_whatsapp_auction_vote(uuid,text,uuid,text,text,text,timestamptz,uuid)','execute'),'voting RPC remains service-only');
end $$;
rollback;
