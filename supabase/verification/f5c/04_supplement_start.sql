-- =============================================================================
-- F5-C 補足試験の開始条件（読み取りのみ。何も変更しない）。トンネルを開く直前に SQL Editor で全体を実行する。
-- 使い方：'PASTE_PARAMS_HERE' を、初回の試験の前に控えた PARAMS（01_before.sql の detail）に置き換える。
-- 判定：ok が false の行が 1 つでもあれば補足試験を始めない。
-- 最後の行 'PARAMS for 02_after (supplement)' の detail を控え、補足試験の後に 02_after.sql へ貼る
-- （既存の FAQ・メニューの指紋は初回の前の値を引き継ぎ、件数の基準だけを今の値にする）。
-- =============================================================================
with
p as (select 'PASTE_PARAMS_HERE'::text as raw),
pp as (
  select substring(raw from 'faq_fp=([0-9a-f]{32})')  as faq_fp,
         substring(raw from 'menu_fp=([0-9a-f]{32})') as menu_fp
  from p),
tm as (select * from public.menus where name = 'F5C試験カット'),
tf as (select * from public.faq where question = 'F5C試験カットの料金はいくらですか'),
c as (
  select 1 as n, 'params pasted (initial PARAMS)' as item, (select faq_fp is not null and menu_fp is not null from pp) as ok, null::text as detail
  union all
  select 2, 'existing faq unchanged since initial PARAMS',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.faq where question <> 'F5C試験カットの料金はいくらですか') is not distinct from (select faq_fp from pp), null
  union all
  select 3, 'existing menus unchanged since initial PARAMS',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.menus where name <> 'F5C試験カット') is not distinct from (select menu_fp from pp), null
  union all
  -- 補足試験の出発点：試験データが有効で、今の版で承認済み（初回の Q1 の 2 回目で 4,400 円と回答した状態）
  select 4, 'test menu: 1 row, active, 4400 yen, approved at current revision',
         coalesce((select count(*) = 1 and bool_and(active and price_yen = 4400) from tm), false)
         and exists (select 1 from private.content_approvals a join tm on a.kind = 'menu' and a.target_id = tm.id and a.revision = tm.revision
                     where a.revoked_at is null), null
  union all
  select 5, 'test faq: 1 row, active, answer has 4,400円, approved at current revision with 1 linked menu',
         coalesce((select count(*) = 1 and bool_and(active and answer like '%4,400円%') from tf), false)
         and exists (select 1 from private.content_approvals a join tf on a.kind = 'faq' and a.target_id = tf.id and a.revision = tf.revision
                     where a.revoked_at is null and cardinality(a.requires) = 1), null
  union all
  select 6, 'no approval on non-test targets',
         not exists (select 1 from private.content_approvals a
                     where not ((a.kind = 'menu' and a.target_id in (select id from tm)) or (a.kind = 'faq' and a.target_id in (select id from tf)))), null
  union all
  -- 通知の 1 時間の制限：補足試験の Q2 で通知が送られる前提
  select 7, 'notify window open (no attempt in last 60 min)',
         not exists (select 1 from private.owner_notifications n where n.attempted_at > clock_timestamp() - interval '1 hour'),
         coalesce((select 'last attempt ' || floor(extract(epoch from clock_timestamp() - max(n.attempted_at)) / 60)::int || ' min ago'
                   from private.owner_notifications n having count(*) > 0), 'no attempt yet')
  union all
  select 8, 'no pending notification', not exists (select 1 from private.owner_notifications where result = 'pending'), null
  union all
  select 9, 'no event left processing', not exists (select 1 from private.processed_events where status = 'processing'), null
  union all
  select 10, 'admin_users = 1', (select count(*) = 1 from private.admin_users), null
  union all
  select 11, 'RLS on all tables (public, private)',
         not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity), null
  union all
  select 12, 'info open handoffs (all / unnotified)', true,
         (select count(*) || ' / ' || count(*) filter (where notified_at is null) from private.handoffs where status = 'open')
  union all
  select 13, 'PARAMS for 02_after (supplement)', true,
         'faq_fp=' || coalesce((select faq_fp from pp), 'MISSING') || ';menu_fp=' || coalesce((select menu_fp from pp), 'MISSING')
         || ';handoff_max=' || (select coalesce(max(id), 0) from private.handoffs)
         || ';notify_max=' || (select coalesce(max(id), 0) from private.owner_notifications)
         || ';events=' || (select count(*) from private.processed_events)
         || ';events_ok=' || (select count(*) from private.processed_events where status = 'succeeded')
)
select item, coalesce(ok, false) as ok, detail from c order by n;
