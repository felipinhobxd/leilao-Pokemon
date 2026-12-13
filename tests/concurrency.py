"""Real multi-connection PostgreSQL checks. Run only against disposable CI DB."""
import concurrent.futures
import json
import os
import subprocess
import threading
import uuid
from urllib.parse import urlparse

URL = os.environ['TEST_DATABASE_URL']
assert urlparse(URL).path == '/leilao_test', 'Use a disposable leilao_test database'

def sql(statement, check=True):
    result = subprocess.run(['psql', URL, '-X', '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', statement], text=True, capture_output=True)
    if check and result.returncode:
        raise AssertionError(result.stderr)
    return result

def uid():
    return str(uuid.uuid4())

admin, p1, p2 = uid(), uid(), uid()
sql(f"insert into auth.users values('{admin}'); insert into admin_profiles(user_id,display_name) values('{admin}','CI'); insert into participants(id,display_name,whatsapp_id) values('{p1}','A','{p1}'),('{p2}','B','{p2}');")

def run_race(same_event=False):
    card, auction = uid(), uid()
    sql(f"insert into cards(id,name,starting_price,buyout_price) values('{card}','Race',1,100); insert into auctions(id,card_id,status,starting_price,buyout_price,started_at) values('{auction}','{card}','open',1,100,clock_timestamp());")
    first = {'type':'BUYOUT_CONFIRMED','eventId':uid(),'auctionId':auction,'participantId':p1}
    second = first if same_event else {**first,'eventId':uid(),'participantId':p2}
    barrier = threading.Barrier(2)
    def call(command):
        barrier.wait(timeout=10)
        payload = json.dumps(command).replace("'", "''")
        return sql(f"begin; set local role service_role; select process_auction_command('{payload}'::jsonb,'{admin}'); select pg_sleep(0.2); commit;", check=False)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(call, [first, second]))
    successes = sum(r.returncode == 0 for r in results)
    assert successes == (2 if same_event else 1), [r.stderr for r in results]
    for r in results:
        if r.returncode: assert 'auction_not_open' in r.stderr, r.stderr
    counts = sql(f"select (select count(*) from purchases where auction_id='{auction}'),(select count(*) from auctions where id='{auction}' and status='sold' and winner_participant_id is not null),(select count(*) from deliveries where purchase_id in (select id from purchases where auction_id='{auction}')); ").stdout.strip()
    assert counts == '1|1|1', counts

for _ in range(5):
    run_race()
run_race(same_event=True)
print('PASS: 5 competing buyout races and 1 duplicate-event race; one winner/purchase/delivery each.')


def concurrent_votes(statements):
    barrier = threading.Barrier(len(statements))

    def call(statement):
        barrier.wait(timeout=10)
        return sql(f"begin; set local role service_role; {statement}; select pg_sleep(0.15); commit;").stdout.splitlines()

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(statements)) as pool:
        return list(pool.map(call, statements))


group, card, auction, dispatch = uid(), uid(), uid(), uid()
group_jid = f'{group}@g.us'
sql(f"""
insert into whatsapp_groups(id,group_jid,name) values('{group}','{group_jid}','Concurrent votes');
insert into cards(id,name,starting_price,buyout_price) values('{card}','Vote race',10,100);
insert into auctions(id,card_id,status,starting_price,buyout_price,started_at,scheduled_end_at)
values('{auction}','{card}','open',10,100,clock_timestamp()-interval '30 seconds',clock_timestamp()+interval '1 hour');
insert into whatsapp_dispatches(id,auction_id,group_id,scheduled_at,status,poll_options)
values('{dispatch}','{auction}','{group}',clock_timestamp(),'sent','[{{"label":"20","amount":20}},{{"label":"30","amount":30}}]');
""")


def vote(label, event, delta):
    option = 'null' if label is None else f"'{label}'"
    return (
        "select apply_whatsapp_auction_vote("
        f"'{dispatch}','{group_jid}','{p1}','10000000123@lid',{option},'{event}',"
        f"(select started_at from auctions where id='{auction}')+interval '{delta} seconds','{admin}')->>'status'"
    )


first_vote = vote('20', 'wa-vote:' + uid(), 1)
results = concurrent_votes([first_vote, first_vote])
assert sorted(lines[0] for lines in results) == ['applied', 'replayed'], results
results = concurrent_votes([vote('30', 'wa-vote:' + uid(), 2), vote(None, 'wa-withdraw:' + uid(), 3)])
assert all(lines[0] in ('applied', 'stale') for lines in results), results
state = sql(f"""
select (select count(*) from bids where auction_id='{auction}' and status='active'),
       (select count(*) from whatsapp_vote_state where auction_id='{auction}' and not active and option_label is null);
""").stdout.strip()
assert state == '0|1', state
print('PASS: concurrent duplicate vote and reordered withdrawal leave one canonical inactive state.')

digits = uuid.uuid4().int % 10**10
phone = f'1{digits:010d}'
lid, pn = f'2{digits:010d}@lid', f'{phone}@s.whatsapp.net'
def resolve_aliases(aliases, phone):
    values = ','.join(f"'{value}'" for value in aliases)
    return f"select resolve_whatsapp_participant(array[{values}],{phone},'Concurrent alias',clock_timestamp())->>'id'"

alias_results = concurrent_votes([resolve_aliases([lid], 'null'), resolve_aliases([pn, lid], f"'+{phone}'")])
assert alias_results[0][0] == alias_results[1][0], alias_results
owners = sql(f"select count(distinct participant_id) from participant_identities where identity in ('{lid}','{pn}');").stdout.strip()
assert owners == '1', owners
print('PASS: overlapping PN and LID resolutions create a single participant.')
