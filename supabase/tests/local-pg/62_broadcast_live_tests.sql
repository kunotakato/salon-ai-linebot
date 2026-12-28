-- 友だち全員への配信（live）のマイグレーション（20261228000100_broadcast_live.sql）の SQL の試験。
-- 前提：00_supabase_stub・マイグレーション 6 本（live を含む）・10_harness・20_fixture を入れた、新しい試験用 DB（架空データのみ）。
-- 60_broadcast_tests.sql・61_broadcast_concurrency.sh も、同じ 6 本の構成で実行して安全性の範囲を確かめる。
-- 最後の L9 で、予定した結果（L1 6・L2 6・L3 17・L4 3 の 32 件）がすべて記録されたことを確かめる。
\set A '''00000000-0000-4000-8000-00000000a001'''
\set U '''00000000-0000-4000-8000-00000000b002'''
-- 全員への配信専用の識別値（アプリの LIVE_AUDIENCE_SHA256 と同じ値。tests/lib/admin/broadcast.test.ts で一致を確認）
\set LV '''37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b'''

-- ===== L1. 権限（関数の数・付与は従来どおり）：6 件 =====
select t.eq('L1 broadcast fn count', (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'admin\_%broadcast%'), '6');
select t.eq('L1 grant ' || p.proname || ' ' || r, has_function_privilege(r, p.oid, 'execute')::text, 'false')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon','service_role']) r
where n.nspname = 'public' and p.proname in ('admin_broadcast_create', 'admin_broadcast_begin');
select t.eq('L1 create live not admin', t.q('authenticated', :U, format($q$select public.admin_broadcast_create('x', 'live', 10, %L)$q$, :LV)), 'err:42501');

-- ===== L2. 作成の入力の検査（22023）：6 件 =====
select t.eq('L2 create ' || c.name, t.q('authenticated', :A, c.sql), 'err:22023')
from (values
  ('target all',          format($q$select public.admin_broadcast_create('x', 'all', 1, %L)$q$, :LV)),
  ('live count 0',        format($q$select public.admin_broadcast_create('x', 'live', 0, %L)$q$, :LV)),
  ('live over max',       format($q$select public.admin_broadcast_create('x', 'live', 1000001, %L)$q$, :LV)),
  ('live other sha',      $q$select public.admin_broadcast_create('x', 'live', 10, repeat('e',64))$q$),
  ('test with live sha',  format($q$select public.admin_broadcast_create('x', 'test', 2, %L)$q$, :LV)),
  ('test count 6',        $q$select public.admin_broadcast_create('x', 'test', 6, repeat('a',64))$q$)
) c(name, sql);

-- ===== L3. 送信の開始の拒否・正常・二重送信の防止：17 件 =====
select t.eq('L3 create live', t.q('authenticated', :A, format($q$select public.admin_broadcast_create('【架空】臨時休業', 'live', 110, %L)$q$, :LV)), 'ok:1');
select t.eq('L3 create test', t.q('authenticated', :A, $q$select public.admin_broadcast_create('【架空】試験', 'test', 2, repeat('a',64))$q$), 'ok:2');
-- live：上限・使用数を確かめられない、上限なし・0 以下では始めない
select t.eq('L3 live ' || c.name, t.q('authenticated', :A, format(c.sql, :LV)), 'err:22023')
from (values
  ('limit and used null', $q$select r_result from public.admin_broadcast_begin(1, 110, %L, null, null)$q$),
  ('limit 0',             $q$select r_result from public.admin_broadcast_begin(1, 110, %L, 0, 0)$q$),
  ('limit negative',      $q$select r_result from public.admin_broadcast_begin(1, 110, %L, -1, 0)$q$),
  ('used null',           $q$select r_result from public.admin_broadcast_begin(1, 110, %L, 300, null)$q$)
) c(name, sql);
-- 識別値の不一致：live の下書きに試験の指紋、試験の下書きに全員の識別値 → 始めない
select t.eq('L3 live with other sha', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(1, 110, repeat('a',64), 300, 0)$q$), 'ok:mismatch');
select t.eq('L3 test with live sha', t.q('authenticated', :A, format($q$select r_result from public.admin_broadcast_begin(2, 2, %L, 300, 0)$q$, :LV)), 'ok:mismatch');
select t.eq('L3 test count differs', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(2, 3, repeat('a',64), 300, 0)$q$), 'ok:mismatch');
-- 残りの通数の再確認：送信直前の見込みが残りを超える → 始めない
select t.eq('L3 live quota short', t.q('authenticated', :A, format($q$select r_result from public.admin_broadcast_begin(1, 120, %L, 300, 190)$q$, :LV)), 'ok:quota');
select t.eq('L3 still draft', (select status || '|' || recipient_count from private.broadcasts where id = 1), 'draft|110');
-- 見込みが下書きと違っても（友だちの増減）、残りが足りれば始め、送信直前の見込みを記録する
select t.eq('L3 live begin ok', t.q('authenticated', :A, format($q$select r_result || '|' || r_recipient_count from public.admin_broadcast_begin(1, 120, %L, 300, 180)$q$, :LV)), 'ok:ok|120');
select t.eq('L3 live sending', (select status || '|' || recipient_count || '|' || quota_limit || '|' || quota_used from private.broadcasts where id = 1), 'sending|120|300|180');
select t.eq('L3 live begin again', t.q('authenticated', :A, format($q$select r_result from public.admin_broadcast_begin(1, 120, %L, 300, 0)$q$, :LV)), 'ok:not_draft');
select t.eq('L3 test busy while live sending', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(2, 2, repeat('a',64), 300, 0)$q$), 'ok:busy');
select t.eq('L3 finish live', t.q('authenticated', :A, format($q$select public.admin_broadcast_finish(1, %L, 'sent', 200)$q$, (select retry_key from private.broadcasts where id = 1))), 'ok:true');
select t.eq('L3 test begin ok after', t.q('authenticated', :A, $q$select r_result || '|' || r_recipient_count from public.admin_broadcast_begin(2, 2, repeat('a',64), 300, 0)$q$), 'ok:ok|2');

-- ===== L4. 表の制約：3 件 =====
select t.ok('L4 target allows live', (select pg_get_constraintdef(c.oid) like '%live%' from pg_constraint c where c.conname = 'broadcasts_target_check'));
select t.ok('L4 live count max', (select pg_get_constraintdef(c.oid) like '%1000000%' from pg_constraint c where c.conname = 'broadcasts_recipient_count_check'));
select t.ok('L4 live audience only', (select pg_get_constraintdef(c.oid) like '%37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b%' from pg_constraint c where c.conname = 'broadcasts_live_audience_check'));

-- ===== L9. 予定した試験の結果がすべて記録されたこと（L1 6・L2 6・L3 17・L4 3） =====
select t.eq('L9 planned results recorded', (select count(*)::text from t.results where name ~ '^L[1-4] '), '32');
