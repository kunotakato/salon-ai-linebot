-- =============================================================================
-- F5-C 案 B の休止の確認（読み取りのみ。何も変更しない）。1 回目の終了の手順の後と、2 回目のトンネルを開く直前の 2 回、
-- SQL Editor で全体を実行する。'PASTE_PARAMS_HERE' は 01_before.sql の PARAMS（02_after.sql と同じもの）に置き換える。
-- 期待する状態：手順 1〜4 を終えた直後（試験データが有効・承認済み、Q1 の受信 1 件だけ、対応待ち・通知は増えていない）。
-- 判定：ok が false の行が 1 つでもあれば、2 回目を始めない（8 章の中断の手順へ）。
-- =============================================================================
with
p as (select 'PASTE_PARAMS_HERE'::text as raw),
pp as (
  select substring(raw from 'faq_fp=([0-9a-f]{32})')        as faq_fp,
         substring(raw from 'menu_fp=([0-9a-f]{32})')       as menu_fp,
         substring(raw from 'handoff_max=([0-9]+)')::bigint as handoff_max,
         substring(raw from 'notify_max=([0-9]+)')::bigint  as notify_max,
         substring(raw from 'events=([0-9]+)')::bigint      as events,
         substring(raw from 'events_ok=([0-9]+)')::bigint   as events_ok
  from p),
tm as (select * from public.menus where name = 'F5C試験カット'),
tf as (select * from public.faq where question = 'F5C試験カットの料金はいくらですか'),
ta as (
  select a.* from private.content_approvals a
  where (a.kind = 'menu' and a.target_id in (select id from tm)) or (a.kind = 'faq' and a.target_id in (select id from tf))),
c as (
  select 1 as n, 'params pasted from 01_before' as item,
         (select faq_fp is not null and menu_fp is not null and handoff_max is not null and notify_max is not null
                 and events is not null and events_ok is not null from pp) as ok, null::text as detail
  union all
  select 2, 'existing faq unchanged (fingerprint of non-test rows = before)',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.faq where question <> 'F5C試験カットの料金はいくらですか') is not distinct from (select faq_fp from pp), null
  union all
  select 3, 'existing menus unchanged (fingerprint of non-test rows = before)',
         (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), ''))
          from public.menus where name <> 'F5C試験カット') is not distinct from (select menu_fp from pp), null
  union all
  select 4, 'test menu: 1 row, active, 4400 yen, revision 1, approved at revision 1',
         coalesce((select count(*) = 1 and bool_and(active and price_yen = 4400 and revision = 1) from tm), false)
         and (select count(*) = 1 from ta where kind = 'menu' and revoked_at is null and revision = 1), null
  union all
  select 5, 'test faq: 1 row, active, answer has 4,400円, revision 1, approved with 1 linked menu',
         coalesce((select count(*) = 1 and bool_and(active and answer like '%4,400円%' and revision = 1) from tf), false)
         and (select count(*) = 1 from ta where kind = 'faq' and revoked_at is null and revision = 1 and cardinality(requires) = 1), null
  union all
  select 6, 'no approval on non-test targets', not exists (select 1 from private.content_approvals a where a.id not in (select id from ta)), null
  union all
  select 7, 'no new handoffs (Q1 was answered)', (select count(*) = 0 from private.handoffs h, pp where h.id > pp.handoff_max), null
  union all
  -- 2 回目の Q2 で通知が送られる前提：試験中にまだ通知を試みていない、かつ直近 1 時間に試みがない
  select 8, 'no new notifications', (select count(*) = 0 from private.owner_notifications n, pp where n.id > pp.notify_max), null
  union all
  select 9, 'notify window open (no attempt in last 60 min)',
         not exists (select 1 from private.owner_notifications n where n.attempted_at > clock_timestamp() - interval '1 hour'), null
  union all
  select 10, 'no pending notification', not exists (select 1 from private.owner_notifications where result = 'pending'), null
  union all
  -- 休止の間に LINE の受信が届いていない（Webhook OFF の確認）
  select 11, 'new events = 1 (Q1 only), succeeded',
         (select count(*) from private.processed_events) - (select events from pp) = 1
         and (select count(*) from private.processed_events where status = 'succeeded') - (select events_ok from pp) = 1,
         ((select count(*) from private.processed_events) - (select events from pp))::text || ' new'
  union all
  select 12, 'no event left processing', not exists (select 1 from private.processed_events where status = 'processing'), null
  union all
  select 13, 'admin_users = 1', (select count(*) = 1 from private.admin_users), null
  union all
  select 14, 'RLS on all tables (public, private)',
         not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity), null
)
select item, coalesce(ok, false) as ok, detail from c order by n;
