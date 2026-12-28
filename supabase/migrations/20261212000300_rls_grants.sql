-- =============================================================================
-- Step 3-② ②-C：RLS ポリシーと権限の付与
-- 状態：設計案。**未実行・構文未検証・RLS の実動作未検証**（2026-12-12）
-- 前提：0100 で RLS 有効化とテーブル権限の取り消し、0200 で関数の実行権限の取り消しが済んでいる。
--       このファイルでは「必要な権限だけを付与する」。
-- 方針：
--   - secret key（service_role、RLS を迂回）にはテーブルへの直接アクセス権を与えず、Bot 用の関数だけを
--     実行可能にする（アプリ側の操作制限と合わせて二重に制限）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- RLS ポリシー：管理者だけが FAQ・メニューを操作できる（anon は一切不可）
-- ---------------------------------------------------------------------------
create policy faq_admin_select on public.faq
  for select to authenticated
  using ((select private.is_admin()));
create policy faq_admin_insert on public.faq
  for insert to authenticated
  with check ((select private.is_admin()));
create policy faq_admin_update on public.faq
  for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));
create policy faq_admin_delete on public.faq
  for delete to authenticated
  using ((select private.is_admin()));

create policy menus_admin_select on public.menus
  for select to authenticated
  using ((select private.is_admin()));
create policy menus_admin_insert on public.menus
  for insert to authenticated
  with check ((select private.is_admin()));
create policy menus_admin_update on public.menus
  for update to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));
create policy menus_admin_delete on public.menus
  for delete to authenticated
  using ((select private.is_admin()));

-- private.processed_events / private.admin_users にはポリシーを作らない（RLS 有効・ポリシーなし＝全拒否）。
-- これらは security definer 関数（所有者）経由でのみ読み書きする。

-- ---------------------------------------------------------------------------
-- テーブル権限の付与（管理画面用。実際に操作できるかは RLS で決まる）
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on table public.faq   to authenticated;
grant select, insert, update, delete on table public.menus to authenticated;

-- RLS ポリシーから private.is_admin() を呼ぶために必要な最小限
grant usage on schema private to authenticated;

-- ---------------------------------------------------------------------------
-- 関数の実行権限の付与
-- ---------------------------------------------------------------------------
-- 管理画面（ログイン済み）
grant execute on function private.is_admin()  to authenticated;   -- RLS ポリシーの評価に必要
grant execute on function public.am_i_admin() to authenticated;

-- Webhook サーバー（secret key = service_role）
grant execute on function public.claim_event(text, text, boolean, timestamptz, text, integer) to service_role;
grant execute on function public.begin_reply(text, uuid)                                      to service_role;
grant execute on function public.finish_reply(text, uuid, text, text, text, integer)          to service_role;
grant execute on function public.end_without_reply(text, uuid, boolean, text)                 to service_role;
grant execute on function public.bot_list_active_faqs()                                       to service_role;
grant execute on function public.bot_list_active_menus()                                      to service_role;

-- private.set_updated_fields()・private.purge_expired_events() はどの API ロールにも付与しない。

-- ---------------------------------------------------------------------------
-- 今後作る関数の既定権限（PUBLIC・API ロールへの自動付与を止める）
-- ※ マイグレーションを実行するロール（postgres）が今後作る関数にのみ効く。
--   実行後に pg_default_acl で確認する（**未検証**）。既存の関数は 0200 の個別の revoke で守る。
-- ---------------------------------------------------------------------------
alter default privileges for role postgres revoke execute on functions from public;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, service_role;
