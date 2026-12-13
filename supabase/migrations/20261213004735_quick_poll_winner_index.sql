-- Covers the prize/quiz winner FK for participant lookups and ON DELETE SET NULL.
-- The production quick-poll table had 173 rows at installation; fail quickly
-- instead of waiting behind another transaction during this small index build.
set lock_timeout = '2s';
set statement_timeout = '10s';
create index if not exists whatsapp_quick_polls_winner_participant_idx
  on public.whatsapp_quick_polls (winner_participant_id);
reset lock_timeout;
reset statement_timeout;
