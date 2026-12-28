-- F5-C 案 B の試験用：1 回目（手順 1〜4）を正常に終えた後の DB の状態を再現する（トランザクションの中で使う）
insert into public.menus (name, price_yen, duration_min) values ('F5C試験カット', 4400, 60);
insert into public.faq (category, question, answer) values ('price', 'F5C試験カットの料金はいくらですか', 'F5C試験カットは4,400円です。');
insert into private.content_approvals (kind, target_id, revision, sha256)
select 'menu', id, 1, repeat('a', 64) from public.menus where name = 'F5C試験カット';
insert into private.content_approvals (kind, target_id, revision, sha256, requires)
select 'faq', id, 1, repeat('b', 64), array[repeat('a', 64)] from public.faq where question = 'F5C試験カットの料金はいくらですか';
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp)
values ('F5C00000000000000000000001', 'succeeded', 'sent', now(), now());
