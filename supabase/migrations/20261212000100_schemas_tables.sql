-- =============================================================================
-- Step 3-② ②-C：スキーマとテーブル（WBS ID5）
-- 状態：設計案。**未実行・構文未検証**（Supabase プロジェクト未作成。2026-12-12）
-- 方針：
--   - Bot 内部のデータ（処理状態・管理者一覧）は private スキーマに置き、Data API に公開しない。
--   - FAQ・メニューは public（管理画面から認証済み管理者が RLS 経由で操作する）。
--   - 利用者の userId・メッセージ本文・replyToken は保存しない。
--   - **作成した直後に RLS を有効化し、Supabase の既定で付く権限を取り消す**。
--     付与は 20261212000300 でまとめて行う（途中の段階で不要な権限が残らないようにする）。
--   - 3 ファイルは 1 つのトランザクションで適用する（docs/design の 9 章）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- private スキーマ（Data API の公開対象にしない）
-- ---------------------------------------------------------------------------
create schema if not exists private;
revoke all on schema private from public;
revoke all on schema private from anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 処理済みイベント（重複処理防止と障害復旧）
--   「未処理」は行が存在しない状態で表す。
--   status:
--     processing … 処理中（claim_token が所有者、locked_until が処理権の期限）
--     succeeded  … 返信成功（LINE が 2xx を返した）
--     failed     … このイベントへの返信がされていないと判断できる失敗
--     unknown    … 返信されたかどうか不明（自動再返信しない）
--   reply_outcome（この処理による返信の結果）:
--     not_attempted … 送信していない（返信許可の記録後に送信を中止した場合を含む）
--     sent          … LINE が受理した（2xx）
--     rejected      … LINE が要求を拒否した（4xx）。顧客への返信有無とは別に記録する
--     unknown       … 結果不明（タイムアウト・通信エラー・5xx など）
--   reply_attempted_at：返信の許可を記録した時刻。設定後は、どの処理も新たに返信を許可されない。
-- ---------------------------------------------------------------------------
create table private.processed_events (
  event_id           text        primary key
                                 check (event_id ~ '^[0-9A-Z]{26}$'),          -- LINE webhookEventId（ULID。形式は LINE 公式資料で要確認）
  status             text        not null
                                 check (status in ('processing', 'succeeded', 'failed', 'unknown')),
  claim_token        uuid,                                                      -- 現在の処理権の所有者
  locked_until       timestamptz,                                               -- 処理権の期限（clock_timestamp 基準）
  attempt_count      integer     not null default 1 check (attempt_count between 1 and 100),
  reply_attempted_at timestamptz,                                               -- 返信許可の記録時刻（以後は再返信しない）
  reply_outcome      text        check (reply_outcome in ('not_attempted', 'sent', 'rejected', 'unknown')),
  error_code         text        check (error_code ~ '^[a-z0-9_]{1,60}$'),      -- 固定の分類コードのみ
  http_status        integer     check (http_status between 100 and 599),
  event_type         text        check (event_type ~ '^[A-Za-z]{1,40}$'),
  is_redelivery      boolean     not null default false,
  event_timestamp    timestamptz not null,                                      -- LINE のイベント発生時刻（受付期限と replyToken の時間制約の判断用）
  customer_ref       text        check (customer_ref ~ '^[0-9a-f]{64}$'),       -- 任意。HMAC 化した顧客 ID（顧客の確実な特定には使えない）
  received_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  completed_at       timestamptz,
  expires_at         timestamptz not null default (now() + interval '30 days'), -- 保存期間 30 日は暫定案（顧客承認前）
  constraint processed_events_processing_has_owner
    check (status <> 'processing' or (claim_token is not null and locked_until is not null)),
  constraint processed_events_succeeded_was_sent
    check (status <> 'succeeded' or (reply_outcome = 'sent' and reply_attempted_at is not null)),
  constraint processed_events_sent_only_when_attempted
    check (reply_outcome is distinct from 'sent' or reply_attempted_at is not null)
);

comment on table private.processed_events is
  'LINE Webhook イベントの処理状態。行がない＝未処理。userId・本文・replyToken は保存しない。';

create index processed_events_expires_idx on private.processed_events (expires_at);

-- ---------------------------------------------------------------------------
-- 管理者一覧（ログイン済みであることだけでは管理者にしない）
--   追加はマイグレーションまたは運用者の SQL のみ（API からは追加できない）。
-- ---------------------------------------------------------------------------
create table private.admin_users (
  user_id    uuid        primary key references auth.users (id) on delete cascade,
  role       text        not null default 'owner' check (role in ('owner')),
  created_at timestamptz not null default now()
);

comment on table private.admin_users is '管理画面を操作できる管理者。API からの追加・変更は不可。';

-- ---------------------------------------------------------------------------
-- FAQ（承認済みの定型回答）
-- ---------------------------------------------------------------------------
create table public.faq (
  id          bigint      generated always as identity primary key,
  category    text        not null
                          check (category in ('hours', 'price', 'parking', 'combination', 'reservation')),
  question    text        not null check (char_length(question) between 1 and 200),
  answer      text        not null check (char_length(answer) between 1 and 1000),
  keywords    text[]      not null default '{}' check (cardinality(keywords) <= 30),
  conditions  text        check (char_length(conditions) <= 500),
  active      boolean     not null default true,
  sort_order  integer     not null default 0,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  updated_by  uuid        references auth.users (id) on delete set null,
  constraint faq_category_question_unique unique (category, question)
);

comment on table public.faq is '承認済み FAQ。Bot は登録済みの answer だけを返す。';

-- ---------------------------------------------------------------------------
-- メニュー・料金
-- ---------------------------------------------------------------------------
create table public.menus (
  id           bigint      generated always as identity primary key,
  name         text        not null check (char_length(name) between 1 and 100),
  price_yen    integer     check (price_yen between 0 and 1000000),   -- 税込。「〜」表記などは price_note に書く
  price_note   text        check (char_length(price_note) <= 200),
  duration_min integer     check (duration_min between 0 and 600),
  conditions   text        check (char_length(conditions) <= 500),
  active       boolean     not null default true,
  sort_order   integer     not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  updated_by   uuid        references auth.users (id) on delete set null,
  constraint menus_name_unique unique (name)
);

comment on table public.menus is 'メニューと料金。予約の確定・空き状況は扱わない。';

-- ---------------------------------------------------------------------------
-- 作成直後に RLS を有効化し、既定で付く権限を取り消す（付与は 0300 で行う）
-- ---------------------------------------------------------------------------
alter table private.processed_events enable row level security;
alter table private.admin_users      enable row level security;
alter table public.faq               enable row level security;
alter table public.menus             enable row level security;

revoke all on table private.processed_events from public, anon, authenticated, service_role;
revoke all on table private.admin_users      from public, anon, authenticated, service_role;
revoke all on table public.faq               from public, anon, authenticated, service_role;
revoke all on table public.menus             from public, anon, authenticated, service_role;

-- identity 列の sequence（identity 列への INSERT に sequence 権限は不要の見込み。要実行確認）
revoke all on all sequences in schema public from anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 更新日時・更新者の自動設定
-- ---------------------------------------------------------------------------
create or replace function private.set_updated_fields()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  -- 更新者は常に上書きする（意図どおり）。サーバー（secret key）や SQL からの更新では null になる
  new.updated_by := (select auth.uid());
  if tg_op = 'UPDATE' then
    new.created_at := old.created_at;   -- 作成日時は変更させない
  end if;
  return new;
end;
$$;

revoke all on function private.set_updated_fields() from public, anon, authenticated, service_role;

create trigger faq_set_updated_fields
  before insert or update on public.faq
  for each row execute function private.set_updated_fields();

create trigger menus_set_updated_fields
  before insert or update on public.menus
  for each row execute function private.set_updated_fields();
