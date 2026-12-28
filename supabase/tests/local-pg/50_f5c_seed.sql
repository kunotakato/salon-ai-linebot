-- F5-C の事前・事後 SQL の試験用：試験前の状態（20_fixture.sql の後に適用。架空のデータのみ）
-- 以前の運用の記録を少し入れておき、02_after.sql が「試験前との差」で判定できることを確かめる
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp)
select 'OLD0000000000000000000000' || g, 'succeeded', 'sent', now() - interval '3 hours', now() - interval '3 hours'
from generate_series(1, 3) g;
insert into private.handoffs (event_id, reason, status, resolved_at, notified_at, received_at)
values ('OLD0000000000000000000000H', 'staff', 'done', now() - interval '2 hours', now() - interval '3 hours', now() - interval '3 hours');
insert into private.owner_notifications (token, attempted_at, open_count, result, http_status, finished_at)
values (gen_random_uuid(), clock_timestamp() - interval '3 hours', 1, 'sent', 200, clock_timestamp() - interval '3 hours');
