\set A '''00000000-0000-4000-8000-00000000a001'''
\set U '''00000000-0000-4000-8000-00000000b002'''
-- ===== 1. 権限 =====
select t.eq('1 private ' || r || ' ' || tb, t.q(r, null, 'select count(*) from private.' || tb), 'err:42501')
from unnest(array['anon','authenticated','service_role']) r,
     unnest(array['content_approvals','handoffs','owner_notifications','admin_users','processed_events']) tb;
select t.eq('1 faq select anon',         t.q('anon', null, 'select count(*) from public.faq'), 'err:42501');
select t.eq('1 faq select service_role', t.q('service_role', null, 'select count(*) from public.faq'), 'err:42501');
select t.eq('1 faq select non-admin',    t.q('authenticated', :U, 'select count(*) from public.faq'), 'ok:0');
select t.eq('1 faq select admin',        t.q('authenticated', :A, 'select count(*) from public.faq'), 'ok:4');
select t.eq('1 faq delete admin',        t.q('authenticated', :A, 'delete from public.faq where id = 1'), 'err:42501');
select t.eq('1 faq insert non-admin',    t.q('authenticated', :U, $q$insert into public.faq (category, question, answer) values ('hours','x','y')$q$), 'err:42501');
select t.eq('1 faq update non-admin',    t.q('authenticated', :U, $q$with u as (update public.faq set answer = 'z' where id = 1 returning 1) select count(*) from u$q$), 'ok:0');
select t.eq('1 approvals still 0',       (select count(*)::text from private.content_approvals), '0');
-- 関数の実行権限の一覧（期待と完全一致）
create temp table want (fn text, role text);
insert into want values
 ('am_i_admin','authenticated'),('is_admin','authenticated'),
 ('admin_approve','authenticated'),('admin_revoke','authenticated'),('admin_list_approvals','authenticated'),
 ('admin_list_handoffs','authenticated'),('admin_set_handoff_status','authenticated'),('admin_list_notifications','authenticated'),
 ('claim_event','service_role'),('begin_reply','service_role'),('finish_reply','service_role'),('end_without_reply','service_role'),
 ('bot_list_active_faqs','service_role'),('bot_list_active_menus','service_role'),('bot_list_approvals','service_role'),
 ('record_handoff','service_role'),('notify_try_acquire','service_role'),('notify_finish','service_role');
-- STEP4：検証するマイグレーションの本数を、試験の実行側が明示する（PGOPTIONS='-c t.expect_migrations=4'・5・6）。
-- 4：従来の期待と完全一致。5・6：従来の期待＋一斉配信の 6 関数（authenticated のみ）と完全一致（6 は live の追加。関数の数・権限は 5 と同じ）。
-- 指定なし・それ以外の値、5 を指定して配信の表がない（適用漏れ）、4 を指定して表がある場合は不合格
select t.ok('1 expect_migrations specified', current_setting('t.expect_migrations', true) in ('4', '5', '6'), coalesce(current_setting('t.expect_migrations', true), '<unset>'));
select t.eq('1 broadcasts table matches expect_migrations', (to_regclass('private.broadcasts') is not null)::text, (current_setting('t.expect_migrations', true) in ('5', '6'))::text);
insert into want
  select fn, 'authenticated'
  from unnest(array['admin_broadcast_create','admin_broadcast_begin','admin_broadcast_finish','admin_broadcast_resolve',
                    'admin_list_broadcasts','admin_get_broadcast']) fn
  where current_setting('t.expect_migrations', true) in ('5', '6');
create temp table got as
  select p.proname::text fn, r role from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon','authenticated','service_role']) r
  where n.nspname in ('public','private') and has_function_privilege(r, p.oid, 'execute');
select t.ok('1 execute grants exact', not exists (select * from want except select * from got) and not exists (select * from got except select * from want),
  (select string_agg(x, ',') from (select '+' || fn || '/' || role x from got except select '+' || fn || '/' || role from want union all select '-' || fn || '/' || role from want except select '-' || fn || '/' || role from got) d));
select t.ok('1 no PUBLIC execute', not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where n.nspname in ('public','private') and a.grantee = 0 and a.privilege_type = 'EXECUTE'));
select t.ok('1 private tables RLS on', not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity));
-- ===== 2. 管理者以外の承認操作の拒否 =====
select t.eq('2 approve anon',          t.q('anon', null, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2 approve non-admin',     t.q('authenticated', :U, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2 approve no uid',        t.q('authenticated', null, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2 approve service_role',  t.q('service_role', null, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2 revoke non-admin',      t.q('authenticated', :U, $q$select public.admin_revoke('faq', 1)$q$), 'err:42501');
select t.eq('2 list non-admin',        t.q('authenticated', :U, $q$select count(*) from public.admin_list_approvals()$q$), 'err:42501');
select t.eq('2 handoff set non-admin', t.q('authenticated', :U, $q$select public.admin_set_handoff_status(1, 'done')$q$), 'err:42501');
select t.eq('2 notif list non-admin',  t.q('authenticated', :U, $q$select count(*) from public.admin_list_notifications(5)$q$), 'err:42501');
select t.eq('2 bot fn by admin',       t.q('authenticated', :A, $q$select count(*) from public.bot_list_approvals()$q$), 'err:42501');
select t.eq('2 notify by admin',       t.q('authenticated', :A, $q$select count(*) from public.notify_try_acquire()$q$), 'err:42501');
select t.eq('2 approvals still 0',     (select count(*)::text from private.content_approvals), '0');
-- ===== 2b. セッション（ログアウト後の古いトークン・期限切れ・管理者の取り消し） =====
select t.eq('2b admin with session',       t.q('authenticated', :A, $q$select public.am_i_admin()$q$), 'ok:true');
select set_config('t.session', '00000000-0000-4000-8000-0000000005ff', false);   -- 存在しないセッション＝ログアウト後の古いトークン
select t.eq('2b logged out: am_i_admin',   t.q('authenticated', :A, $q$select public.am_i_admin()$q$), 'ok:false');
select t.eq('2b logged out: approve',      t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2b logged out: list',         t.q('authenticated', :A, $q$select count(*) from public.admin_list_approvals()$q$), 'err:42501');
select t.eq('2b logged out: REST select',  t.q('authenticated', :A, $q$select count(*) from public.faq$q$), 'ok:0');
select t.eq('2b logged out: REST update',  t.q('authenticated', :A, $q$with u as (update public.faq set answer = 'z' where id = 1 returning 1) select count(*) from u$q$), 'ok:0');
select t.eq('2b other user session',       (select set_config('t.session', '00000000-0000-4000-8000-0000000005b2', false)) || t.q('authenticated', :A, $q$select public.am_i_admin()$q$), '00000000-0000-4000-8000-0000000005b2ok:false');
select set_config('t.session', '', false);
-- 実際のログアウト（セッションの行の削除）
insert into auth.sessions (id, user_id) values ('00000000-0000-4000-8000-0000000005a9', '00000000-0000-4000-8000-00000000a001');
select set_config('t.session', '00000000-0000-4000-8000-0000000005a9', false);
select t.eq('2b before logout',            t.q('authenticated', :A, $q$select public.am_i_admin()$q$), 'ok:true');
delete from auth.sessions where id = '00000000-0000-4000-8000-0000000005a9';
select t.eq('2b after logout',             t.q('authenticated', :A, $q$select public.am_i_admin()$q$), 'ok:false');
select set_config('t.session', '', false);
update auth.sessions set not_after = now() - interval '1 minute' where id = '00000000-0000-4000-8000-0000000005a1';
select t.eq('2b session not_after passed', t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
update auth.sessions set not_after = null, created_at = now() - interval '13 hours' where id = '00000000-0000-4000-8000-0000000005a1';
select t.eq('2b session over 12h',         t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
update auth.sessions set created_at = now() where id = '00000000-0000-4000-8000-0000000005a1';
delete from private.admin_users where user_id = '00000000-0000-4000-8000-00000000a001';
select t.eq('2b admin revoked',            t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'err:42501');
select t.eq('2b admin revoked: REST',      t.q('authenticated', :A, $q$select count(*) from public.faq$q$), 'ok:0');
insert into private.admin_users (user_id) values ('00000000-0000-4000-8000-00000000a001');
select t.eq('2b admin restored',           t.q('authenticated', :A, $q$select public.am_i_admin()$q$), 'ok:true');
select t.eq('2b approvals still 0',        (select count(*)::text from private.content_approvals), '0');
-- ===== 3. ID・版・ハッシュの結び付き（DB の部分） =====
select t.eq('3 approve admin ok',      t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, repeat('a',64), '{}')$q$), 'ok:1');
select t.eq('3 approved_by = uid',     (select approved_by::text from private.content_approvals where id = 1), '00000000-0000-4000-8000-00000000a001');
select t.eq('3 wrong revision',        t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 2, repeat('a',64), '{}')$q$), 'err:40001');
select t.eq('3 missing id',            t.q('authenticated', :A, $q$select public.admin_approve('faq', 999, 1, repeat('a',64), '{}')$q$), 'err:22023');
select t.eq('3 bad hash',              t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 1, 'ABC', '{}')$q$), 'err:22023');
select t.eq('3 menu with requires',    t.q('authenticated', :A, $q$select public.admin_approve('menu', 1, 1, repeat('a',64), array[repeat('b',64)])$q$), 'err:22023');
select t.eq('3 bot sees approval',     t.q('service_role', null, $q$select count(*) from public.bot_list_approvals()$q$), 'ok:1');
select t.eq('3 bot gets target_id',    t.q('service_role', null, $q$select kind || ':' || target_id || ':' || left(sha256, 4) from public.bot_list_approvals()$q$), 'ok:faq:1:aaaa');
select t.eq('3 sort_order no bump',    t.q('authenticated', :A, $q$with u as (update public.faq set sort_order = 5 where id = 1 returning revision) select revision from u$q$), 'ok:1');
select t.eq('3 active off no bump',    t.q('authenticated', :A, $q$with u as (update public.faq set active = false where id = 1 returning revision) select revision from u$q$), 'ok:1');
select t.eq('3 inactive hidden',       t.q('service_role', null, $q$select count(*) from public.bot_list_approvals()$q$), 'ok:0');
select t.eq('3 active on again',       t.q('authenticated', :A, $q$with u as (update public.faq set active = true where id = 1 returning revision) select revision from u$q$), 'ok:1');
select t.eq('3 visible again',         t.q('service_role', null, $q$select count(*) from public.bot_list_approvals()$q$), 'ok:1');
select t.eq('3 forced revision kept',  t.q('authenticated', :A, $q$with u as (update public.faq set revision = 99 where id = 1 returning revision) select revision from u$q$), 'ok:1');
select t.eq('3 edit bumps',            t.q('authenticated', :A, $q$with u as (update public.faq set answer = '【架空】10時から20時です。' where id = 1 returning revision) select revision from u$q$), 'ok:2');
select t.eq('3 edited hidden',         t.q('service_role', null, $q$select count(*) from public.bot_list_approvals()$q$), 'ok:0');
select t.eq('3 insert revision forced',t.q('authenticated', :A, $q$with i as (insert into public.faq (category, question, answer, revision) values ('hours','【架空】定休日は？','【架空】火曜です。', 50) returning revision) select revision from i$q$), 'ok:1');
select t.eq('3 reapprove rev2',        t.q('authenticated', :A, $q$select public.admin_approve('faq', 1, 2, repeat('c',64), '{}')$q$), 'ok:2');
select t.eq('3 one active per target', (select count(*)::text from private.content_approvals where kind='faq' and target_id=1 and revoked_at is null), '1');
select t.eq('3 revoke',                t.q('authenticated', :A, $q$select public.admin_revoke('faq', 1)$q$), 'ok:1');
select t.eq('3 revoked hidden',        t.q('service_role', null, $q$select count(*) from public.bot_list_approvals()$q$), 'ok:0');
-- ===== 5・6. 料金 FAQ の関連メニュー（DB の部分） =====
select t.eq('5 price faq no requires', t.q('authenticated', :A, $q$select public.admin_approve('faq', 2, 1, repeat('d',64), '{}')$q$), 'err:22023');
select t.eq('5 requires unapproved',   t.q('authenticated', :A, $q$select public.admin_approve('faq', 2, 1, repeat('d',64), array[repeat('e',64)])$q$), 'err:22023');
select t.ok('5 approve menu 2', t.q('authenticated', :A, $q$select public.admin_approve('menu', 2, 1, repeat('2',64), '{}')$q$) like 'ok:%');
select t.eq('5 menu off',              t.q('authenticated', :A, $q$with u as (update public.menus set active = false where id = 2 returning 1) select count(*) from u$q$), 'ok:1');
select t.eq('5 requires inactive',     t.q('authenticated', :A, $q$select public.admin_approve('faq', 2, 1, repeat('d',64), array[repeat('2',64)])$q$), 'err:22023');
select t.eq('5 menu on',               t.q('authenticated', :A, $q$with u as (update public.menus set active = true where id = 2 returning 1) select count(*) from u$q$), 'ok:1');
-- 【再現】カット 4,400 円の FAQ に、無関係のトリートメント（3,300 円）を関連付けて承認できてしまうか
select t.eq('5 unrelated menu rejected', t.q('authenticated', :A, $q$select public.admin_approve('faq', 2, 1, repeat('d',64), array[repeat('2',64)])$q$), 'err:22023');
select t.eq('5 unrelated + related rejected', t.q('authenticated', :A, $q$select public.admin_approve('menu', 1, 1, repeat('1',64), '{}') + public.admin_approve('faq', 2, 1, repeat('d',64), array[repeat('1',64), repeat('2',64)])$q$), 'err:22023');
select t.ok('5 related menu accepted',  t.q('authenticated', :A, $q$select public.admin_approve('menu', 1, 1, repeat('1',64), '{}') + public.admin_approve('faq', 2, 1, repeat('d',64), array[repeat('1',64)])$q$) like 'ok:%');
-- 【再現】所要時間を述べる組み合わせの FAQ を、関連メニューなしで承認できてしまうか
select t.eq('6 duration faq no requires', t.q('authenticated', :A, $q$select public.admin_approve('faq', 4, 1, repeat('f',64), '{}')$q$), 'err:22023');
-- 料金・時間の変更でメニューの承認が外れる
select t.ok('6 approve menu 1', t.q('authenticated', :A, $q$select public.admin_approve('menu', 1, 1, repeat('1',64), '{}')$q$) like 'ok:%');
select t.eq('6 price change bumps',    t.q('authenticated', :A, $q$with u as (update public.menus set price_yen = 4950 where id = 1 returning revision) select revision from u$q$), 'ok:2');
select t.eq('6 duration change bumps', t.q('authenticated', :A, $q$with u as (update public.menus set duration_min = 75 where id = 2 returning revision) select revision from u$q$), 'ok:2');
select t.eq('6 menus hidden',          t.q('service_role', null, $q$select count(*) from public.bot_list_approvals() where kind = 'menu'$q$), 'ok:0');
-- ===== 8・9. 対応待ち・通知 =====
select t.eq('9 record invalid',        t.q('service_role', null, $q$select public.record_handoff('bad', 'staff')$q$), 'err:22023');
select t.eq('8 acquire none (0 open)', t.q('service_role', null, $q$select count(*) from public.notify_try_acquire()$q$), 'ok:0');
select t.eq('8 record 1',              t.q('service_role', null, $q$select public.record_handoff('01JAAAAAAAAAAAAAAAAAAAAAA1', 'staff')$q$), 'ok:true');
select t.eq('8 record dup',            t.q('service_role', null, $q$select public.record_handoff('01JAAAAAAAAAAAAAAAAAAAAAA1', 'staff')$q$), 'ok:false');
select t.eq('8 handoff rows',          (select count(*)::text from private.handoffs), '1');
select t.eq('9 finish unknown token',  t.q('service_role', null, $q$select public.notify_finish(gen_random_uuid(), 'sent', 200)$q$), 'ok:false');
select t.eq('9 finish bad result',     t.q('service_role', null, $q$select public.notify_finish(gen_random_uuid(), 'pending', null)$q$), 'err:22023');
select t.eq('9 finish bad status',     t.q('service_role', null, $q$select public.notify_finish(gen_random_uuid(), 'sent', 700)$q$), 'err:22023');
