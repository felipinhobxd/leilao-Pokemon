begin;

-- Serialize overlapping PN/LID resolutions before looking up an owner. The
-- resolver is also called by background group sync while votes are arriving.
do $patch$
declare definition text; marker text := 'select array_agg(distinct candidate) into matched';
begin
  select pg_get_functiondef('public.resolve_whatsapp_participant(text[],text,text,timestamptz)'::regprocedure)
    into strict definition;
  if (length(definition)-length(replace(definition,marker,'')))/length(marker)<>1 then
    raise exception 'whatsapp_identity_resolver_definition_mismatch';
  end if;
  execute replace(definition,marker,$lock$
    perform pg_advisory_xact_lock(alias_lock)
    from (select distinct hashtextextended(alias,1) as alias_lock from unnest(ids) alias) locks
    order by alias_lock;
    select array_agg(distinct candidate) into matched
  $lock$);
end $patch$;

-- The financial command, poll watermark and leader share one transaction.
-- Keep the existing financial RPC responsible for deadlines, warnings and sales.
create function public.apply_whatsapp_auction_vote(
  p_dispatch_id uuid, p_group_jid text, p_participant_id uuid, p_voter_jid text,
  p_option_label text, p_event_id text, p_occurred_at timestamptz, p_admin_user_id uuid
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  dispatch public.whatsapp_dispatches;
  auction public.auctions;
  previous public.whatsapp_vote_state;
  active_bid public.bids;
  prior public.processed_commands;
  choice jsonb;
  amount numeric;
  old_amount numeric;
  is_buyout boolean := false;
  command_type text;
  command_result jsonb;
  leader jsonb;
  replay boolean := false;
  checked_at timestamptz;
begin
  if not exists (select 1 from public.admin_profiles where user_id=p_admin_user_id and active and role in ('admin','operator')) then
    raise exception 'forbidden';
  end if;
  if p_event_id is null or length(p_event_id) not between 1 and 200 or p_occurred_at is null
     or nullif(p_voter_jid,'') is null or p_participant_id is null then
    raise exception 'invalid_vote_event';
  end if;
  select d.* into dispatch from public.whatsapp_dispatches d join public.whatsapp_groups g on g.id=d.group_id
    where d.id=p_dispatch_id and g.group_jid=p_group_jid;
  if not found then raise exception 'vote_poll_context_mismatch'; end if;
  if p_option_label is not null then
    select item into strict choice from jsonb_array_elements(dispatch.poll_options) item
      where item->>'label'=p_option_label;
    amount := (choice->>'amount')::numeric;
    is_buyout := coalesce((choice->>'isBuyout')::boolean,false) or p_option_label ~* 'ARREMATE' or strpos(p_option_label,'🔥')>0;
    if amount is null or amount::text in ('NaN','Infinity','-Infinity') then raise exception 'invalid_vote_option'; end if;
  end if;

  -- Same lock order as process_auction_command, including legacy retries.
  perform pg_advisory_xact_lock(hashtextextended(p_event_id,0));
  select * into auction from public.auctions where id=dispatch.auction_id for update;
  if not found then raise exception 'auction_not_found'; end if;
  if exists (select 1 from public.participant_identities where identity=p_voter_jid and participant_id<>p_participant_id) then
    raise exception 'vote_identity_projection_conflict';
  end if;
  select s.* into previous from public.whatsapp_vote_state s
    where s.auction_id=auction.id and s.participant_id=p_participant_id
    order by s.last_event_at desc nulls last, s.updated_at desc, s.voter_jid limit 1;
  select b.* into active_bid from public.bids b
    where b.auction_id=auction.id and b.participant_id=p_participant_id and b.status='active';
  select * into prior from public.processed_commands where external_event_id=p_event_id;

  if found then
    if prior.request->>'actor' is distinct from p_admin_user_id::text
       or prior.request->>'auctionId' is distinct from auction.id::text
       or prior.request->>'participantId' is distinct from p_participant_id::text
       or (prior.request->>'occurredAt')::timestamptz is distinct from p_occurred_at
       or (p_option_label is null and prior.request->>'type' is distinct from 'BID_WITHDRAWN')
       or (is_buyout and prior.request->>'type' is distinct from 'BUYOUT_CONFIRMED')
       or (p_option_label is not null and not is_buyout and
         (coalesce(prior.request->>'type','') not in ('BID_PLACED','BID_CHANGED') or (prior.request->>'amount')::numeric is distinct from amount)) then
      raise exception 'event_id_conflict';
    end if;
    -- A legacy command may have committed before its separate projection write.
    -- Repair only if current bids and the audit still confirm this event.
    if previous.last_event_id=p_event_id or previous.last_event_at>=p_occurred_at or
       (p_option_label is null and (active_bid.id is not null or exists (
         select 1 from public.auction_events e where e.auction_id=auction.id
           and e.participant_id=p_participant_id
           and e.event_type in ('BID_PLACED','BID_CHANGED','BID_WITHDRAWN','BUYOUT_CONFIRMED')
           and (e.payload->>'event_at')::timestamptz>=p_occurred_at and e.external_event_id<>p_event_id
       ))) or
       (p_option_label is not null and active_bid.whatsapp_event_id is distinct from p_event_id) then
      return jsonb_build_object('status','replayed');
    end if;
    replay := true;
  else
    if previous.last_event_id=p_event_id then
      if previous.last_event_at=p_occurred_at and previous.option_label is not distinct from p_option_label then
        return jsonb_build_object('status','replayed');
      end if;
      raise exception 'event_id_conflict';
    end if;
    checked_at := clock_timestamp();
    if p_option_label is null and auction.status='sold' and auction.win_type='buyout'
       and auction.winner_participant_id=p_participant_id then raise exception 'buyout_withdraw_attempt'; end if;
    if auction.status<>'open' then raise exception 'auction_not_open'; end if;
    if auction.scheduled_end_at<=checked_at or (p_option_label is null and auction.scheduled_end_at<=p_occurred_at) then
      raise exception 'deadline_expired';
    end if;
    if p_occurred_at<auction.started_at or p_occurred_at<previous.last_event_at then
      return jsonb_build_object('status','stale');
    end if;
    if p_occurred_at>checked_at+interval '5 minutes' then raise exception 'invalid_event_time'; end if;
    if previous.last_event_at=p_occurred_at then raise exception 'vote_timestamp_conflict'; end if;

    if p_option_label is null then
      if active_bid.id is not null then
        -- A poll removal must never withdraw an unrelated/admin-entered bid.
        if active_bid.kind='buyout' or coalesce(active_bid.whatsapp_event_id,'') not like 'wa-vote:%' then
          raise exception 'vote_bid_origin_mismatch';
        end if;
        command_type := 'BID_WITHDRAWN';
      end if;
    elsif is_buyout then
      command_type := 'BUYOUT_CONFIRMED';
    elsif active_bid.id is null then
      command_type := 'BID_PLACED';
      select b.amount into old_amount from public.bids b
        where b.auction_id=auction.id and b.participant_id=p_participant_id and b.status='withdrawn'
        order by b.processed_at desc,b.confirmation_order desc limit 1;
    elsif active_bid.amount<>amount then
      command_type := 'BID_CHANGED';
    end if;

    if command_type is not null then
      command_result := public.process_auction_command(jsonb_build_object(
        'type',command_type,'eventId',p_event_id,'auctionId',auction.id,'participantId',p_participant_id,'occurredAt',p_occurred_at
      ) || case when command_type in ('BID_PLACED','BID_CHANGED') then jsonb_build_object('amount',amount) else '{}'::jsonb end, p_admin_user_id);
    end if;
  end if;

  insert into public.whatsapp_vote_state(auction_id,voter_jid,participant_id,option_label,amount,is_buyout,active,last_event_id,last_event_at)
  values(auction.id,coalesce(previous.voter_jid,p_voter_jid),p_participant_id,p_option_label,amount,is_buyout,p_option_label is not null,p_event_id,p_occurred_at)
  on conflict (auction_id,voter_jid) do update set
    option_label=excluded.option_label, amount=excluded.amount, is_buyout=excluded.is_buyout,
    active=excluded.active,last_event_id=excluded.last_event_id,last_event_at=excluded.last_event_at,updated_at=clock_timestamp()
  where whatsapp_vote_state.participant_id=excluded.participant_id;
  if not found then raise exception 'vote_identity_projection_conflict'; end if;
  if replay then return jsonb_build_object('status','replayed'); end if;
  if command_type is null then return jsonb_build_object('status','unchanged'); end if;

  if not is_buyout then
    select jsonb_build_object('participantId',b.participant_id,'amount',b.amount) into leader
      from public.bids b join public.participants p on p.id=b.participant_id
      where b.auction_id=auction.id and b.status='active' and p.status='active'
        and (p.suspension_until is null or p.suspension_until<=clock_timestamp())
      order by b.amount desc,coalesce(b.whatsapp_event_at,b.processed_at),b.processed_at,b.confirmation_order,b.id limit 1;
  end if;
  return jsonb_build_object('status','applied','type',command_type,'leader',leader,
    'amount',coalesce((command_result->'bid'->>'amount')::numeric,amount),'previousAmount',active_bid.amount,'withdrawnAmount',old_amount);
exception when no_data_found or too_many_rows then
  raise exception 'invalid_vote_option';
end $$;

revoke all on function public.apply_whatsapp_auction_vote(uuid,text,uuid,text,text,text,timestamptz,uuid) from public,anon,authenticated;
grant execute on function public.apply_whatsapp_auction_vote(uuid,text,uuid,text,text,text,timestamptz,uuid) to service_role;
create function public.bot_vote_revision() returns integer language sql stable security invoker set search_path = '' as $$ select 1 $$;
revoke all on function public.bot_vote_revision() from public,anon,authenticated;
grant execute on function public.bot_vote_revision() to service_role;
notify pgrst, 'reload schema';
commit;
