-- STEP4 FR-04：一斉配信のマイグレーション（20261225000100_broadcasts.sql）の SQL の試験。
-- 前提：00_supabase_stub・マイグレーション 5 本（または live を加えた 6 本。B3 の target live は全員用の識別値でないため 6 本でも拒否）・10_harness・20_fixture を入れた、新しい試験用 DB（架空データのみ）。
-- 最後の B9 で、予定した結果（109 件）がすべて記録されたことを確かめる。
-- 結果は t.results に記録する（失敗があっても最後まで実行する）。
\set A '''00000000-0000-4000-8000-00000000a001'''
\set U '''00000000-0000-4000-8000-00000000b002'''
\set H1 '''aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'''
\set H2 '''bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'''

-- ===== B1. 権限 =====
select t.eq('B1 private.broadcasts ' || r, t.q(r, null, 'select count(*) from private.broadcasts'), 'err:42501')
from unnest(array['anon','authenticated','service_role']) r;
select t.eq('B1 private.broadcasts admin direct', t.q('authenticated', :A, 'select count(*) from private.broadcasts'), 'err:42501');
select t.eq('B1 private.broadcasts admin update', t.q('authenticated', :A, $q$with u as (update private.broadcasts set body = 'x' returning 1) select count(*) from u$q$), 'err:42501');
select t.ok('B1 RLS on', (select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'private' and c.relname = 'broadcasts'));
select t.ok('B1 no policies', not exists (select 1 from pg_policies where schemaname = 'private' and tablename = 'broadcasts'));
-- 配信の関数は authenticated だけが実行できる（anon・service_role・PUBLIC は不可）
select t.eq('B1 grant ' || p.proname || ' ' || r,
            has_function_privilege(r, p.oid, 'execute')::text, (r = 'authenticated')::text)
from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(array['anon','authenticated','service_role']) r
where n.nspname = 'public' and p.proname like 'admin\_%broadcast%';
select t.eq('B1 broadcast fn count', (select count(*)::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'admin\_%broadcast%'), '6');
select t.ok('B1 no PUBLIC execute', not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where n.nspname in ('public','private') and a.grantee = 0 and a.privilege_type = 'EXECUTE'));
select t.ok('B1 security definer + search_path', not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'admin\_%broadcast%' and (not p.prosecdef or not (p.proconfig @> array['search_path=""']))));

-- ===== B2. 管理者以外の拒否（anon・管理者でない・uid なし・service_role・期限切れのセッション） =====
select t.eq('B2 ' || c.name || ' ' || who.label, t.q(who.role, who.uid, c.sql), 'err:42501')
from (values
  ('create', $q$select public.admin_broadcast_create('x', 'test', 1, repeat('a',64))$q$),
  ('begin',  $q$select r_result from public.admin_broadcast_begin(1, 1, repeat('a',64), 200, 0)$q$),
  ('finish', $q$select public.admin_broadcast_finish(1, '00000000-0000-4000-8000-000000000001', 'sent', 200)$q$),
  ('resolve',$q$select public.admin_broadcast_resolve(1, 'sent')$q$),
  ('list',   $q$select count(*) from public.admin_list_broadcasts(10)$q$),
  ('get',    $q$select count(*) from public.admin_get_broadcast(1)$q$)
) c(name, sql),
(values ('anon', 'anon', null), ('nonadmin', 'authenticated', :U), ('nouid', 'authenticated', null), ('service', 'service_role', null)) who(label, role, uid);
-- ログインから 12 時間を過ぎたセッション（管理者でも拒否）
insert into auth.sessions (id, user_id, created_at) values ('00000000-0000-4000-8000-0000000005a9', '00000000-0000-4000-8000-00000000a001', now() - interval '13 hours');
select set_config('t.session', '00000000-0000-4000-8000-0000000005a9', false);
select t.eq('B2 create expired session', t.q('authenticated', :A, $q$select public.admin_broadcast_create('x', 'test', 1, repeat('a',64))$q$), 'err:42501');
select set_config('t.session', '', false);
select t.eq('B2 nothing created', (select count(*)::text from private.broadcasts), '0');

-- ===== B3. 入力の検査（22023） =====
select t.eq('B3 create ' || c.name, t.q('authenticated', :A, c.sql), 'err:22023')
from (values
  ('empty body',     $q$select public.admin_broadcast_create('', 'test', 1, repeat('a',64))$q$),
  ('501 chars',      $q$select public.admin_broadcast_create(repeat('あ',501), 'test', 1, repeat('a',64))$q$),
  ('leading space',  $q$select public.admin_broadcast_create(' x', 'test', 1, repeat('a',64))$q$),
  ('null body',      $q$select public.admin_broadcast_create(null, 'test', 1, repeat('a',64))$q$),
  ('target all',     $q$select public.admin_broadcast_create('x', 'all', 1, repeat('a',64))$q$),
  ('target live',    $q$select public.admin_broadcast_create('x', 'live', 1, repeat('a',64))$q$),
  ('count 0',        $q$select public.admin_broadcast_create('x', 'test', 0, repeat('a',64))$q$),
  ('count 6',        $q$select public.admin_broadcast_create('x', 'test', 6, repeat('a',64))$q$),
  ('sha null',       $q$select public.admin_broadcast_create('x', 'test', 1, null)$q$),
  ('sha upper',      $q$select public.admin_broadcast_create('x', 'test', 1, repeat('A',64))$q$),
  ('sha 63',         $q$select public.admin_broadcast_create('x', 'test', 1, repeat('a',63))$q$)
) c(name, sql);
select t.eq('B3 create 500 chars ok', t.q('authenticated', :A, $q$select public.admin_broadcast_create(repeat('あ',500), 'test', 2, repeat('a',64))$q$), 'ok:1');
-- 送信の開始：宛先の指紋が NULL・形式外なら拒否し、下書きのまま
select t.eq('B3 begin ' || c.name, t.q('authenticated', :A, c.sql), 'err:22023')
from (values
  ('sha null',          $q$select r_result from public.admin_broadcast_begin(1, 2, null, 200, 0)$q$),
  ('sha bad',           $q$select r_result from public.admin_broadcast_begin(1, 2, 'zz', 200, 0)$q$),
  ('id null',           $q$select r_result from public.admin_broadcast_begin(null, 2, repeat('a',64), 200, 0)$q$),
  ('count null',        $q$select r_result from public.admin_broadcast_begin(1, null, repeat('a',64), 200, 0)$q$),
  ('quota half null',   $q$select r_result from public.admin_broadcast_begin(1, 2, repeat('a',64), null, 0)$q$),
  ('quota negative',    $q$select r_result from public.admin_broadcast_begin(1, 2, repeat('a',64), -1, 0)$q$)
) c(name, sql);
select t.eq('B3 still draft after bad begin', (select status from private.broadcasts where id = 1), 'draft');
select t.eq('B3 finish bad result', t.q('authenticated', :A, $q$select public.admin_broadcast_finish(1, '00000000-0000-4000-8000-000000000001', 'resend', 200)$q$), 'err:22023');
select t.eq('B3 resolve bad result', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(1, 'unknown')$q$), 'err:22023');
select t.eq('B3 list limit 0', t.q('authenticated', :A, $q$select count(*) from public.admin_list_broadcasts(0)$q$), 'err:22023');
select t.eq('B3 list limit 101', t.q('authenticated', :A, $q$select count(*) from public.admin_list_broadcasts(101)$q$), 'err:22023');

-- ===== B4. 状態の遷移・誤送信と二重送信の防止 =====
-- 下書き 1（宛先 2 人・指紋 H1）
select t.eq('B4 mismatch same count other people', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(1, 2, repeat('b',64), 200, 0)$q$), 'ok:mismatch');
select t.eq('B4 mismatch count',  t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(1, 1, repeat('a',64), 200, 0)$q$), 'ok:mismatch');
select t.eq('B4 quota short',     t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(1, 2, repeat('a',64), 200, 199)$q$), 'ok:quota');
select t.eq('B4 not found',       t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(999999, 2, repeat('a',64), 200, 0)$q$), 'ok:not_found');
select t.eq('B4 still draft',     (select status from private.broadcasts where id = 1), 'draft');
create temp table k1 as select t.q('authenticated', '00000000-0000-4000-8000-00000000a001', $q$select r_result || '|' || r_retry_key::text || '|' || r_recipient_count from public.admin_broadcast_begin(1, 2, repeat('a',64), 200, 198)$q$) v;
select t.eq('B4 begin ok returns DB retry key', (select v from k1), 'ok:ok|' || (select retry_key::text from private.broadcasts where id = 1) || '|2');
select t.eq('B4 status sending', (select status || '|' || quota_limit || '|' || quota_used from private.broadcasts where id = 1), 'sending|200|198');
select t.eq('B4 begin again not_draft', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(1, 2, repeat('a',64), 200, 0)$q$), 'ok:not_draft');
select t.eq('B4 create draft 2', t.q('authenticated', :A, $q$select public.admin_broadcast_create('【架空】2', 'test', 2, repeat('a',64))$q$), 'ok:2');
select t.eq('B4 busy while sending', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(2, 2, repeat('a',64), 200, 0)$q$), 'ok:busy');
select t.eq('B4 finish wrong key', t.q('authenticated', :A, $q$select public.admin_broadcast_finish(1, '00000000-0000-4000-8000-000000000001', 'sent', 200)$q$), 'ok:false');
select t.eq('B4 finish ok', t.q('authenticated', :A, format($q$select public.admin_broadcast_finish(1, %L, 'sent', 200)$q$, (select retry_key from private.broadcasts where id = 1))), 'ok:true');
select t.eq('B4 finish twice', t.q('authenticated', :A, format($q$select public.admin_broadcast_finish(1, %L, 'unknown', null)$q$, (select retry_key from private.broadcasts where id = 1))), 'ok:false');
select t.eq('B4 status sent', (select status || '|' || http_status from private.broadcasts where id = 1), 'sent|200');
select t.eq('B4 resolve sent not allowed', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(1, 'failed')$q$), 'ok:false');
-- 結果不明 → ほかの配信も始めない → 手動の記録の後は始められる（再送はしない）
select t.eq('B4 begin 2 ok', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(2, 2, repeat('a',64), null, null)$q$), 'ok:ok');
select t.eq('B4 finish 2 unknown', t.q('authenticated', :A, format($q$select public.admin_broadcast_finish(2, %L, 'unknown', null)$q$, (select retry_key from private.broadcasts where id = 2))), 'ok:true');
select t.eq('B4 create draft 3', t.q('authenticated', :A, $q$select public.admin_broadcast_create('【架空】3', 'test', 1, repeat('c',64))$q$), 'ok:3');
select t.eq('B4 busy while unknown', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(3, 1, repeat('c',64), 200, 0)$q$), 'ok:busy');
select t.eq('B4 unknown not re-begun', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(2, 2, repeat('a',64), 200, 0)$q$), 'ok:not_draft');
select t.eq('B4 resolve unknown', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(2, 'sent')$q$), 'ok:true');
select t.eq('B4 resolved manually', (select status || '|' || resolved_manually from private.broadcasts where id = 2), 'sent|true');
select t.eq('B4 resolve twice', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(2, 'failed')$q$), 'ok:false');
select t.eq('B4 begin 3 after resolve', t.q('authenticated', :A, $q$select r_result from public.admin_broadcast_begin(3, 1, repeat('c',64), 200, 0)$q$), 'ok:ok');
-- 止まった送信：5 分以内は記録できない。5 分を過ぎたら記録できる
select t.eq('B4 resolve stuck early', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(3, 'failed')$q$), 'ok:false');
-- 試験データの準備（時間の経過の再現：送信の開始から 6 分たった状態にする）。判定ではない。状態（status）は変えない
update private.broadcasts set sending_at = now() - interval '6 minutes' where id = 3;
select t.eq('B4 resolve stuck late', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(3, 'failed')$q$), 'ok:true');
select t.eq('B4 draft not resolvable', t.q('authenticated', :A, $q$select public.admin_broadcast_create('【架空】4', 'test', 1, repeat('d',64))$q$), 'ok:4');
select t.eq('B4 resolve draft', t.q('authenticated', :A, $q$select public.admin_broadcast_resolve(4, 'sent')$q$), 'ok:false');
-- 一覧・1 件の取得（作成者・retry key は返さない）
select t.eq('B4 list count', t.q('authenticated', :A, $q$select count(*) from public.admin_list_broadcasts(10)$q$), 'ok:4');
select t.eq('B4 get one', t.q('authenticated', :A, $q$select status || '|' || recipients_sha256 from public.admin_get_broadcast(1)$q$), 'ok:sent|' || repeat('a',64));
select t.ok('B4 no retry_key/created_by in output', not exists (
  select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace, unnest(p.proargnames) a
  where n.nspname = 'public' and p.proname in ('admin_list_broadcasts','admin_get_broadcast') and a in ('retry_key','created_by')));
select t.eq('B4 created_by recorded', (select count(*)::text from private.broadcasts where created_by = '00000000-0000-4000-8000-00000000a001'), '4');
-- 表の制約：文の直接の変更・target の変更は、管理者の関数にない（表への直接の権限もない）→ B1

-- ===== B9. 予定した試験の結果がすべて記録されたこと（B1 28・B2 26・B3 23・B4 32） =====
select t.eq('B9 planned results recorded', (select count(*)::text from t.results where name ~ '^B[1-4] '), '109');
