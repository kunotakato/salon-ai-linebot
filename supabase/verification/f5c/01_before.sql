-- =============================================================================
-- F5-C 実機試験の事前確認（読み取りのみ。何も変更しない）。トンネルを開く前に SQL Editor で全体を実行する。
-- 判定：ok が false の行が 1 つでもあれば、試験を始めない（中断条件）。
-- 最後の行 'PARAMS for 02_after' の detail（1 行の文字列）を控え、02_after.sql の 'PASTE_PARAMS_HERE' に貼る。
-- 試験データ：メニュー「F5C試験カット」、FAQ（price）「F5C試験カットの料金はいくらですか」
-- 出力は件数・真偽・経過時間・指紋（md5）・最大の通し番号だけ（メールアドレス・本文・利用者の ID は出さない）
-- =============================================================================
with c as (
  select 1 as n, 'test data not yet created (menu)' as item,
         not exists (select 1 from public.menus where name = 'F5C試験カット') as ok, null::text as detail
  union all
  select 2, 'test data not yet created (faq)',
         not exists (select 1 from public.faq where question = 'F5C試験カットの料金はいくらですか'), null
  union all
  -- 既存のデータに「F5C」が含まれると、照合・関連メニューの確認が試験の想定とずれる
  select 3, 'no existing menu/faq mentions F5C',
         not exists (select 1 from public.menus where name ilike '%f5c%')
         and not exists (select 1 from public.faq where question ilike '%f5c%' or answer ilike '%f5c%'), null
  union all
  select 4, 'admin_users = 1', (select count(*) = 1 from private.admin_users), null
  union all
  -- 02_after.sql の「承認はすべて試験データのもの」の前提
  select 5, 'no approvals yet (baseline)', not exists (select 1 from private.content_approvals), null
  union all
  -- 通知の 1 時間の制限：直近 1 時間に試みた送信があると、試験中の通知（Q2）が送られない
  select 6, 'notify window open (no attempt in last 60 min)',
         not exists (select 1 from private.owner_notifications n where n.attempted_at > clock_timestamp() - interval '1 hour'),
         coalesce((select 'last attempt ' || floor(extract(epoch from clock_timestamp() - max(n.attempted_at)) / 60)::int || ' min ago'
                   from private.owner_notifications n having count(*) > 0), 'no attempt yet')
  union all
  select 7, 'no pending notification', not exists (select 1 from private.owner_notifications where result = 'pending'), null
  union all
  select 8, 'no event left processing', not exists (select 1 from private.processed_events where status = 'processing'), null
  union all
  select 9, 'existing rows revision = 1 (faq, menus)',
         (select count(*) = 0 from public.faq where revision <> 1) and (select count(*) = 0 from public.menus where revision <> 1), null
  union all
  select 10, 'RLS on all tables (public, private)',
         not exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
                     where n.nspname in ('public','private') and c.relkind = 'r' and not c.relrowsecurity), null
  union all
  -- 記録用（目で比べる値。02_after.sql は PARAMS で自動判定する）
  select 11, 'info rows faq', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.faq)
  union all
  select 12, 'info rows menus', true, (select count(*) || ' (active ' || count(*) filter (where active) || ')' from public.menus)
  union all
  select 13, 'info handoffs (rows / open / open unnotified)', true,
         (select count(*) || ' / ' || count(*) filter (where status = 'open') || ' / ' || count(*) filter (where status = 'open' and notified_at is null) from private.handoffs)
  union all
  select 14, 'info owner_notifications (rows / sent)', true,
         (select count(*) || ' / ' || count(*) filter (where result = 'sent') from private.owner_notifications)
  union all
  select 15, 'PARAMS for 02_after', true,
         'faq_fp=' || (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), '')) from public.faq)
         || ';menu_fp=' || (select md5(coalesce(string_agg(id || ':' || revision || ':' || active || ':' || sort_order || ':' || updated_at, ',' order by id), '')) from public.menus)
         || ';handoff_max=' || (select coalesce(max(id), 0) from private.handoffs)
         || ';notify_max=' || (select coalesce(max(id), 0) from private.owner_notifications)
         || ';events=' || (select count(*) from private.processed_events)
         || ';events_ok=' || (select count(*) from private.processed_events where status = 'succeeded')
)
select item, coalesce(ok, false) as ok, detail from c order by n;
