-- F5-C の事前・事後 SQL の試験用：手順 2〜9 を最後まで正常に行った後の DB の状態を再現する（トランザクションの中で使う）
-- 承認の行は管理画面（admin_approve・admin_revoke）が作る形と同じ順・件数（メニュー 2・FAQ 2、すべて取り消し済み）
insert into public.menus (name, price_yen, duration_min) values ('F5C試験カット', 4400, 60);
insert into public.faq (category, question, answer) values ('price', 'F5C試験カットの料金はいくらですか', 'F5C試験カットは4,400円です。');
insert into private.content_approvals (kind, target_id, revision, sha256, revoked_at)
select 'menu', id, 1, repeat('a', 64), now() from public.menus where name = 'F5C試験カット'
union all select 'faq', id, 1, repeat('b', 64), now() from public.faq where question = 'F5C試験カットの料金はいくらですか'
union all select 'menu', id, 2, repeat('c', 64), now() from public.menus where name = 'F5C試験カット'
union all select 'faq', id, 2, repeat('d', 64), now() from public.faq where question = 'F5C試験カットの料金はいくらですか';
update public.menus set price_yen = 4950 where name = 'F5C試験カット';
update public.faq set answer = 'F5C試験カットは4,950円です。' where question = 'F5C試験カットの料金はいくらですか';
-- LINE の 4 件（Q1〜Q4）：すべて返信済み
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp)
select 'F5C0000000000000000000000' || g, 'succeeded', 'sent', now(), now() from generate_series(1, 4) g;
-- Q2・Q4 の対応待ち（Q2 だけ通知に含めて送信済み）→ 手順 8 で対応済み
insert into private.handoffs (event_id, reason, status, resolved_at, notified_at) values
  ('F5C0000000000000000000000Q', 'staff', 'done', now(), now()),
  ('F5C0000000000000000000000R', 'staff', 'done', now(), null);
insert into private.owner_notifications (token, open_count, result, http_status, finished_at)
values (gen_random_uuid(), 1, 'sent', 200, clock_timestamp());
-- 手順 9：無効化
update public.menus set active = false where name = 'F5C試験カット';
update public.faq set active = false where question = 'F5C試験カットの料金はいくらですか';
