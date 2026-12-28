-- =============================================================================
-- F5-C 実機試験の事後確認（読み取りのみ。何も変更しない）。終了・中断の共通手順の最後に SQL Editor で全体を実行する。
-- 使い方：下の 'PASTE_PARAMS_HERE' を、01_before.sql の 'PARAMS for 02_after' の detail（faq_fp=…;…）に置き換える。
-- 判定：ok が false の行が 1 つでもあれば不合格（中断した場合は、どの行が false かで残った状態を確かめる）。
-- F5-C の後は f5b/02_postcheck.sql を使わない（'existing rows revision = 1' と 'new tables empty' が、試験データで
-- 正常でも false になるため）。その 2 項目は、ここで試験データを除いた形・試験前との差に置き換えている。
-- =============================================================================
with
p as (select 'PASTE_PARAMS_HERE'::text as raw),
pp as (
  select raw,
         substring(raw from 'faq_fp=([0-9a-f]{32})')                as faq_fp,
         substring(raw from 'menu_fp=([0-9a-f]{32})')               as menu_fp,
         substring(raw from 'handoff_max=([0-9]+)')::bigint         as handoff_max,
         substring(raw from 'notify_max=([0-9]+)')::bigint          as notify_max,
         substring(raw from 'events=([0-9]+)')::bigint              as events,
         substring(raw from 'events_ok=([0-9]+)')::bigint           as events_ok
  from p),
tm as (select * from public.menus where name = 'F5C試験カット'),
tf as (select * from public.faq where question = 'F5C試験カットの料金はいくらですか'),
ta as (
  select a.* from private.content_approvals a
  where (a.kind = 'menu' and a.target_id in (select id from tm)) or (a.kind = 'faq' and a.target_id in (select id from tf))),
nh as (select h.* from private.handoffs h, pp where h.id > pp.handoff_max),
nn as (select n.* from private.owner_notifications n, pp where n.id > pp.notify_max),
want(fn, role) as (values
  ('am_i_admin','authenticated'),('is_admin','authenticated'),
  ('admin_approve','authenticated'),('admin_revoke','authenticated'),('admin_list_approvals','authenticated'),
  ('admin_list_handoffs','authenticated'),('admin_set_handoff_status','authenticated'),('admin_list_notifications','authenticated'),
  ('claim_event','service_role'),('begin_reply','service_role'),('finish_reply','service_role'),('end_without_reply','service_role'),
  ('bot_list_active_faqs','service_role'),('bot_list_active_menus','service_role'),('bot_list_approvals','service_role'),
  ('record_handoff','service_role'),('notify_try_acquire','service_role'),('notify_finish','service_role')),
ours(fn) as (select distinct fn from want union select unnest(array['bump_revision','purge_expired_admin_records','purge_expired_events','set_updated_fields'])),
procs as (
  select p.oid, p.proname::text fn, p.prosecdef, p.proconfig, p.proacl, p.proowner
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'private') and p.proname in (select fn from ours)),
got as (
  select p.fn, r.role from procs p, unnest(array['anon','authenticated','service_role']) r(role)
  where has_function_privilege(r.role, p.oid, 'EXECUTE')),
c as (
  -- ---- 0. 貼り付け ----
  select 1 as n, 'params pasted from 01_before' as item,
         (select faq_fp is not null and menu_fp is not null and handoff_max is not null and notify_max is not null
                 and events is not null and events_ok is not null from pp) as ok, null::text as detail
  -- ---- A. 既存の FAQ・メニューを変えていない ----
  union all
  select 2, 'existing faq unchanged (fingerprint of non-test rows = before)',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.faq where question <> 'F5C試験カットの料金はいくらですか') is not distinct from (select faq_fp from pp), null
  union all
  select 3, 'existing menus unchanged (fingerprint of non-test rows = before)',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.menus where name <> 'F5C試験カット') is not distinct from (select menu_fp from pp), null
  union all
  select 4, 'existing rows revision = 1 (non-test rows)',
         (select count(*) = 0 from public.faq where revision <> 1 and question <> 'F5C試験カットの料金はいくらですか')
         and (select count(*) = 0 from public.menus where revision <> 1 and name <> 'F5C試験カット'), null
  -- ---- B. 試験データは無効・承認なし ----
  union all
  select 5, 'test menu: 1 row, inactive, 4950 yen, revision >= 2',
         coalesce((select count(*) = 1 and bool_and(not active and price_yen = 4950 and revision >= 2) from tm), false),
         (select count(*) || ' row(s), active ' || count(*) filter (where active) from tm)
  union all
  select 6, 'test faq: 1 row, inactive, answer has 4,950円, revision >= 2',
         coalesce((select count(*) = 1 and bool_and(not active and answer like '%4,950円%' and revision >= 2) from tf), false),
         (select count(*) || ' row(s), active ' || count(*) filter (where active) from tf)
  union all
  select 7, 'test approvals all revoked (menu >= 2, faq >= 2)',
         not exists (select 1 from ta where revoked_at is null)
         and (select count(*) >= 2 from ta where kind = 'menu') and (select count(*) >= 2 from ta where kind = 'faq'),
         (select count(*) || ' row(s), active ' || count(*) filter (where revoked_at is null) from ta)
  union all
  select 8, 'no approval on non-test targets',
         not exists (select 1 from private.content_approvals a where a.id not in (select id from ta)), null
  -- ---- C. 問い合わせ・通知・受信の件数（試験前との差） ----
  union all
  select 9, 'new handoffs = 2, reason staff, all done',
         (select count(*) = 2 and coalesce(bool_and(reason = 'staff' and status = 'done'), false) from nh),
         (select count(*) || ' new, staff ' || count(*) filter (where reason = 'staff') || ', done ' || count(*) filter (where status = 'done') from nh)
  union all
  select 10, 'new handoffs notified = 1 (Q2 only)', (select count(*) filter (where notified_at is not null) = 1 from nh),
         (select count(*) filter (where notified_at is not null)::text from nh)
  union all
  select 11, 'new notifications = 1, sent, http 200',
         (select count(*) = 1 and coalesce(bool_and(result = 'sent' and http_status = 200), false) from nn),
         (select count(*) || ' new, sent ' || count(*) filter (where result = 'sent') from nn)
  union all
  select 12, 'no pending notification', not exists (select 1 from private.owner_notifications where result = 'pending'), null
  union all
  select 13, 'new events = 4, all succeeded',
         (select count(*) from private.processed_events) - (select events from pp) = 4
         and (select count(*) from private.processed_events where status = 'succeeded') - (select events_ok from pp) = 4,
         ((select count(*) from private.processed_events) - (select events from pp)) || ' new, succeeded '
         || ((select count(*) from private.processed_events where status = 'succeeded') - (select events_ok from pp))
  union all
  select 14, 'no event left processing', not exists (select 1 from private.processed_events where status = 'processing'), null
  -- ---- D. RLS・権限（f5b/02_postcheck.sql と同じ確認） ----
  union all
  select 15, 'admin_users = 1', (select count(*) = 1 from private.admin_users), null
  union all
  select 16, 'RLS on all tables (public, private)',
         not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity),
         (select string_agg(n.nspname || '.' || c.relname, ',') from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity)
  union all
  select 17, 'private tables have no policies', not exists (select 1 from pg_policies where schemaname = 'private'), null
  union all
  select 18, 'faq/menus policies (select/insert/update only)',
         (select string_agg(policyname, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename in ('faq','menus'))
           = 'faq_admin_insert,faq_admin_select,faq_admin_update,menus_admin_insert,menus_admin_select,menus_admin_update', null
  union all
  select 19, 'authenticated: no DELETE on faq/menus',
         not has_table_privilege('authenticated', 'public.faq', 'DELETE') and not has_table_privilege('authenticated', 'public.menus', 'DELETE'), null
  union all
  select 20, 'no table privilege for anon/authenticated/service_role on private tables',
         not exists (select 1 from unnest(array['anon','authenticated','service_role']) r,
                       unnest(array['private.content_approvals','private.handoffs','private.owner_notifications','private.admin_users','private.processed_events']) t,
                       unnest(array['SELECT','INSERT','UPDATE','DELETE']) pr
                     where has_table_privilege(r, t, pr)), null
  union all
  select 21, 'anon/service_role: no privilege on public.faq/menus',
         not exists (select 1 from unnest(array['anon','service_role']) r, unnest(array['public.faq','public.menus']) t, unnest(array['SELECT','INSERT','UPDATE','DELETE']) pr
                     where has_table_privilege(r, t, pr)), null
  union all
  select 22, 'execute grants exact (our functions)',
         not exists (select * from want except select * from got) and not exists (select * from got except select * from want),
         (select string_agg(x, ',') from (
            (select '+' || fn || '/' || role x from got except select '+' || fn || '/' || role from want)
            union all
            (select '-' || fn || '/' || role from want except select '-' || fn || '/' || role from got)) d)
  union all
  select 23, 'no PUBLIC execute (our functions)',
         not exists (select 1 from procs p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'), null
  union all
  select 24, 'is_admin checks auth.sessions',
         coalesce((select pg_get_functiondef(p.oid) like '%auth.sessions%' from procs p where p.fn = 'is_admin'), false), null
  -- ---- 記録用 ----
  union all
  select 25, 'info rows faq', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.faq)
  union all
  select 26, 'info rows menus', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.menus)
)
select item, coalesce(ok, false) as ok, detail from c order by n;
