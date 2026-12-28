-- =============================================================================
-- F5-B 適用後の確認（読み取りのみ。何も変更しない）。SQL Editor でそのまま全体を実行する。
-- 判定：ok が false の行が 1 つでもあれば不合格（09_rollback.sql の要否を判断する）。info は 01_precheck.sql の値と比べる。
-- =============================================================================
with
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
  select 'columns revision' as item,
         (select count(*) = 2 from information_schema.columns where table_schema = 'public' and table_name in ('faq','menus') and column_name = 'revision') as ok,
         null::text as detail
  union all
  select 'existing rows revision = 1', (select count(*) = 0 from public.faq where revision <> 1) and (select count(*) = 0 from public.menus where revision <> 1), null
  union all
  select 'trigger ' || t, exists (select 1 from pg_trigger where tgname = t and not tgisinternal), null
  from unnest(array['faq_bump_revision','menus_bump_revision','faq_set_updated_fields','menus_set_updated_fields']) t
  union all
  select 'faq/menus policies (select/insert/update only)',
         (select string_agg(policyname, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename in ('faq','menus'))
           = 'faq_admin_insert,faq_admin_select,faq_admin_update,menus_admin_insert,menus_admin_select,menus_admin_update',
         (select string_agg(policyname, ',' order by policyname) from pg_policies where schemaname = 'public' and tablename in ('faq','menus'))
  union all
  select 'authenticated: no DELETE on ' || t, not has_table_privilege('authenticated', t, 'DELETE'), null from unnest(array['public.faq','public.menus']) t
  union all
  select 'authenticated: select/insert/update on ' || t,
         has_table_privilege('authenticated', t, 'SELECT') and has_table_privilege('authenticated', t, 'INSERT') and has_table_privilege('authenticated', t, 'UPDATE'), null
  from unnest(array['public.faq','public.menus']) t
  union all
  select 'no table privilege ' || r || ' on ' || t,
         not (has_table_privilege(r, t, 'SELECT') or has_table_privilege(r, t, 'INSERT') or has_table_privilege(r, t, 'UPDATE') or has_table_privilege(r, t, 'DELETE')), null
  from unnest(array['anon','authenticated','service_role']) r,
       unnest(array['private.content_approvals','private.handoffs','private.owner_notifications','private.admin_users','private.processed_events']) t
  union all
  select 'anon/service_role: no privilege on public.faq/menus',
         not exists (select 1 from unnest(array['anon','service_role']) r, unnest(array['public.faq','public.menus']) t, unnest(array['SELECT','INSERT','UPDATE','DELETE']) pr
                     where has_table_privilege(r, t, pr)), null
  union all
  select 'RLS on all tables (public, private)',
         not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity),
         (select string_agg(n.nspname || '.' || c.relname, ',') from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity)
  union all
  select 'new private tables have no policies',
         not exists (select 1 from pg_policies where schemaname = 'private' and tablename in ('content_approvals','handoffs','owner_notifications')), null
  union all
  select 'execute grants exact (our functions)',
         not exists (select * from want except select * from got) and not exists (select * from got except select * from want),
         (select string_agg(x, ',') from (
            (select '+' || fn || '/' || role x from got except select '+' || fn || '/' || role from want)
            union all
            (select '-' || fn || '/' || role from want except select '-' || fn || '/' || role from got)) d)
  union all
  select 'no PUBLIC execute (our functions)',
         not exists (select 1 from procs p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE'), null
  union all
  select 'security definer + search_path="" (new/replaced functions)',
         not exists (select 1 from procs p where p.fn in ('is_admin','admin_approve','admin_revoke','admin_list_approvals','bot_list_approvals','record_handoff',
                       'admin_list_handoffs','admin_set_handoff_status','notify_try_acquire','notify_finish','admin_list_notifications','purge_expired_admin_records')
                     and not (p.prosecdef and p.proconfig @> array['search_path=""'])), null
  union all
  select 'functions owned by postgres', not exists (select 1 from procs p where pg_get_userbyid(p.proowner) <> 'postgres'), null
  union all
  select 'is_admin checks auth.sessions',
         (select pg_get_functiondef(p.oid) like '%auth.sessions%' from procs p where p.fn = 'is_admin'), null
  union all
  select 'bot_list_approvals returns target_id',
         (select pg_get_function_result(p.oid) like '%target_id bigint%' from procs p where p.fn = 'bot_list_approvals'), null
  union all
  select 'new tables empty',
         (select count(*) from private.content_approvals) + (select count(*) from private.handoffs) + (select count(*) from private.owner_notifications) = 0, null
  union all
  -- 01_precheck.sql の値と同じであること
  select 'info rows faq', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.faq)
  union all
  select 'info rows menus', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.menus)
  union all
  select 'info rows processed_events', true, (select count(*)::text from private.processed_events)
  union all
  select 'info rows admin_users', true, (select count(*)::text from private.admin_users)
)
select item, ok, detail from c;
