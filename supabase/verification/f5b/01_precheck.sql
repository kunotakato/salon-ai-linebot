-- =============================================================================
-- F5-B 適用前の確認（読み取りのみ。何も変更しない）。Supabase の SQL Editor で、そのまま全体を実行する。
-- 対象：開発用 Supabase（salon-ai-linebot-dev）。結果は 1 つの表（item / ok / detail）で返る。
-- 判定：ok が false の行が 1 つでもあれば、マイグレーションを適用しない（理由を確認する）。info の行は記録用。
-- 秘密情報・利用者の ID・本文は出さない（件数と真偽だけ）。
-- =============================================================================
with
c as (
  -- 実行者（SQL Editor は postgres）
  select 'run as postgres' as item, current_user = 'postgres' as ok, current_user::text as detail
  union all
  -- 既存の表がある（0100〜0300 が適用済み）
  select 'existing table ' || t, to_regclass(t) is not null, null
  from unnest(array['public.faq', 'public.menus', 'private.processed_events', 'private.admin_users']) t
  union all
  -- 今回作るものがまだない（二重の適用の防止）
  select 'not yet: ' || t, to_regclass(t) is null, null
  from unnest(array['private.content_approvals', 'private.handoffs', 'private.owner_notifications']) t
  union all
  select 'not yet: column ' || tbl || '.revision',
         not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = tbl and column_name = 'revision'), null
  from unnest(array['faq', 'menus']) tbl
  union all
  select 'not yet: function ' || f,
         not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'private') and p.proname = f), null
  from unnest(array['admin_approve', 'admin_revoke', 'admin_list_approvals', 'bot_list_approvals', 'record_handoff', 'admin_list_handoffs',
                    'admin_set_handoff_status', 'notify_try_acquire', 'notify_finish', 'admin_list_notifications', 'bump_revision',
                    'purge_expired_admin_records']) f
  union all
  -- マイグレーションが削除するポリシーが今ある（なければ drop policy で失敗する）
  select 'policy exists ' || pol, exists (select 1 from pg_policies where schemaname = 'public' and policyname = pol), null
  from unnest(array['faq_admin_delete', 'menus_admin_delete']) pol
  union all
  -- 置き換える private.is_admin() と、使う auth の部品
  select 'is_admin owner = postgres',
         coalesce((select pg_get_userbyid(p.proowner) = 'postgres' from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                   where n.nspname = 'private' and p.proname = 'is_admin'), false), null
  union all
  select 'auth.jwt() exists', to_regprocedure('auth.jwt()') is not null, null
  union all
  select 'auth.sessions columns', (select count(*) = 4 from information_schema.columns where table_schema = 'auth' and table_name = 'sessions'
                                   and column_name in ('id', 'user_id', 'created_at', 'not_after')), null
  union all
  select 'postgres can read auth.sessions', has_table_privilege('postgres', 'auth.sessions', 'SELECT'), null
  union all
  -- 既存のデータ（適用後に同じ件数であることを 02_postcheck.sql で確かめる。値は書き留める）
  select 'info rows faq', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.faq)
  union all
  select 'info rows menus', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.menus)
  union all
  select 'info rows processed_events', true, (select count(*)::text from private.processed_events)
  union all
  select 'info rows admin_users', true, (select count(*)::text from private.admin_users)
  union all
  select 'info auth users / sessions', true, (select count(*) from auth.users) || ' / ' || (select count(*) from auth.sessions)
  union all
  -- 適用後、承認し直す前に文の見直しが必要になりそうな FAQ（アプリの規則の近似）
  select 'info faq needing menu link', true,
         (select count(*)::text from public.faq f where f.active and (f.category = 'price' or f.answer ~ '[0-9０-９][0-9０-９,，]*\s*円'
            or (f.category in ('combination', 'reservation') and f.answer ~ '[0-9０-９]+\s*(時間|分)')))
  union all
  select 'info faq with unreadable price/time notation', true,
         (select count(*)::text from public.faq f where f.active and (f.answer ~ '[¥￥]\s*[0-9０-９]' or f.answer ~ '[0-9０-９]\s*(万|千|百)\s*円'
            or f.answer ~ '[一二三四五六七八九十百千万]\s*円' or f.answer ~ '[0-9０-９][.．][0-9０-９]+\s*(円|時間|分)' or f.answer ~ '[一二三四五六七八九十]\s*(時間|分)'))
  union all
  -- 適用の履歴（CLI・MCP で適用したものだけが記録される。SQL Editor の適用は記録されない）
  select 'info schema_migrations table', true,
         case when to_regclass('supabase_migrations.schema_migrations') is null then 'not found' else 'exists (versions: see note in runbook)' end
)
select item, ok, detail from c;
