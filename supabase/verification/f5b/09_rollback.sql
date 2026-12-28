-- =============================================================================
-- F5-B 復旧用（20261224000100 を適用前の状態に戻す）。**通常は実行しない**。
-- 使う場面：適用は確定したが 02_postcheck.sql が不合格で、原因をすぐに直せないとき。
-- 残るもの：FAQ・メニュー・イベントの記録・管理者の一覧（行も値も変えない）。
-- 失われるもの：版（revision）・承認・対応待ち・通知の履歴（このマイグレーションで追加したもの）。
-- 1 つのトランザクションで実行し、途中で失敗すれば何も変わらない。実行後に 01_precheck.sql で「適用前」と同じになることを確かめる。
-- 新しいアプリ（STEP3-④）は承認を DB から取得するため、戻した後は自動回答しない（安全側。スタッフの案内になる）。
-- =============================================================================
begin;

drop function public.admin_approve(text, bigint, bigint, text, text[]);
drop function public.admin_revoke(text, bigint);
drop function public.admin_list_approvals();
drop function public.bot_list_approvals();
drop function public.record_handoff(text, text);
drop function public.admin_list_handoffs(text, integer);
drop function public.admin_set_handoff_status(bigint, text);
drop function public.notify_try_acquire();
drop function public.notify_finish(uuid, text, integer);
drop function public.admin_list_notifications(integer);
drop function private.purge_expired_admin_records();

drop table private.content_approvals;
drop table private.handoffs;
drop table private.owner_notifications;

drop trigger faq_bump_revision on public.faq;
drop trigger menus_bump_revision on public.menus;
drop function private.bump_revision();
alter table public.faq   drop column revision;
alter table public.menus drop column revision;

-- 0300 と同じ削除のポリシー・権限に戻す
create policy faq_admin_delete on public.faq
  for delete to authenticated
  using ((select private.is_admin()));
create policy menus_admin_delete on public.menus
  for delete to authenticated
  using ((select private.is_admin()));
grant delete on table public.faq   to authenticated;
grant delete on table public.menus to authenticated;

-- 0200 と同じ管理者の判定に戻す（セッションの確認なし。権限は create or replace で保たれる）
create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from private.admin_users a
    where a.user_id = (select auth.uid())
  );
$$;

commit;
