-- =============================================================================
-- STEP3-④ F1：承認の DB 化・対応待ち（引継ぎ）・オーナー通知の履歴
-- 状態：設計案。開発用 DB には未適用。2026-12-23 F5-A：ローカルの PostgreSQL 17（Supabase の最小の代用）で適用・権限・並行処理を確認済み
-- 設計書：docs/design/2026-12-23-step3-4-admin-notify-plan.md
-- 方針（既存の 0100〜0300 と同じ）：
--   - search_path = ''、security definer の関数だけで private のテーブルを読み書きする（テーブルへの直接の権限は与えない）。
--   - 管理者の判定は既存の private.is_admin()（auth.uid() が private.admin_users にあるか）を再利用する。
--   - 承認は「行の版（revision）」と「内容のハッシュ」の両方に結び付ける。
--     revision はトリガーが決める（管理画面・REST・SQL のどこから更新しても、内容が変われば必ず上がる）。
--     → 内容を変えると承認は自動的に無効になり、事前に別の内容のハッシュを承認しておく迂回もできない。
--   - 入力の誤りは固定の文言とエラーコード 22023、権限なしは 42501、版の食い違いは 40001 で拒否する（入力値を含めない）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0. 管理者の判定に、セッションの確認を加える（F5-B 準備。0200 の private.is_admin() を置き換える。権限はそのまま）
--    Supabase の公式資料（Auth > Sessions・Signing out）：ログアウト後も、発行済みのアクセストークンは exp まで有効。
--    ログアウトで auth.sessions の行が消えるため、JWT の session_id がその利用者の有効なセッションとして残っているかを確かめる。
--    → ログアウト後の古いトークンで、REST（FAQ・メニューの RLS）や RPC（承認など）を使えない。
--    さらに、ログインから 12 時間を過ぎたセッションは管理者として扱わない（管理画面の ADMIN_SESSION_MAX_MS と同じ）。
-- ---------------------------------------------------------------------------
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
  ) and exists (
    select 1
    from auth.sessions s
    where s.id = (select case when (auth.jwt() ->> 'session_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                              then (auth.jwt() ->> 'session_id')::uuid end)
      and s.user_id = (select auth.uid())
      and (s.not_after is null or s.not_after > now())
      and s.created_at > now() - interval '12 hours'
  );
$$;

-- ---------------------------------------------------------------------------
-- 1. FAQ・メニューの版（revision）
-- ---------------------------------------------------------------------------
alter table public.faq   add column revision bigint not null default 1 check (revision >= 1);
alter table public.menus add column revision bigint not null default 1 check (revision >= 1);

-- 内容（顧客に送る文・照合・AI の候補に影響する列）が変わったときだけ版を上げる。
-- 有効・無効（active）と並び順（sort_order）は版を変えない（無効にして戻しても、同じ内容の承認は有効のまま）。
create or replace function private.bump_revision()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.revision := 1;                 -- 指定された値は使わない
    return new;
  end if;
  if tg_table_name = 'faq' then
    if (new.category, new.question, new.answer, new.keywords, new.conditions)
       is distinct from (old.category, old.question, old.answer, old.keywords, old.conditions) then
      new.revision := old.revision + 1;
    else
      new.revision := old.revision;
    end if;
  else
    if (new.name, new.price_yen, new.price_note, new.duration_min, new.conditions)
       is distinct from (old.name, old.price_yen, old.price_note, old.duration_min, old.conditions) then
      new.revision := old.revision + 1;
    else
      new.revision := old.revision;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function private.bump_revision() from public, anon, authenticated, service_role;

create trigger faq_bump_revision   before insert or update on public.faq   for each row execute function private.bump_revision();
create trigger menus_bump_revision before insert or update on public.menus for each row execute function private.bump_revision();

-- 管理画面からの削除はさせない（無効化で運用する。承認の履歴と対応を保つため）
drop policy faq_admin_delete   on public.faq;
drop policy menus_admin_delete on public.menus;
revoke delete on table public.faq   from authenticated;
revoke delete on table public.menus from authenticated;

-- ---------------------------------------------------------------------------
-- 2. 承認（content_approvals）
-- ---------------------------------------------------------------------------
create table private.content_approvals (
  id          bigint      generated always as identity primary key,
  kind        text        not null check (kind in ('faq', 'menu')),
  target_id   bigint      not null,
  revision    bigint      not null check (revision >= 1),
  sha256      text        not null check (sha256 ~ '^[0-9a-f]{64}$'),
  -- FAQ だけ：回答の料金と一致している必要があるメニューのハッシュ
  requires    text[]      not null default '{}' check (cardinality(requires) <= 10),
  approved_by uuid        references auth.users (id) on delete set null,
  approved_at timestamptz not null default now(),
  revoked_at  timestamptz,
  revoked_by  uuid        references auth.users (id) on delete set null,
  check (kind = 'faq' or cardinality(requires) = 0)
);
-- 有効な承認は対象ごとに 1 件だけ
create unique index content_approvals_one_active on private.content_approvals (kind, target_id) where revoked_at is null;

-- 承認する（管理者のみ）。サーバーが DB から読み直した行で計算したハッシュを渡す。
-- この関数は「渡された版が今の版と一致すること」を行ロックの下で確かめる（編集との競合を防ぐ）。
-- ハッシュの正しさは Bot 側が毎回計算し直して照合する（誤ったハッシュは一致せず、答えないだけ＝安全側）。
create or replace function public.admin_approve(p_kind text, p_target_id bigint, p_revision bigint, p_sha256 text, p_requires text[])
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_current bigint;
  v_price   boolean := false;
  v_req     text;
  v_text    text;
  v_name    text;
  v_id      bigint;
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('faq', 'menu') or p_target_id is null or p_revision is null or p_revision < 1
     or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' or p_requires is null or cardinality(p_requires) > 10
     or (p_kind = 'menu' and cardinality(p_requires) > 0) then
    raise exception 'invalid input' using errcode = '22023';
  end if;

  if p_kind = 'faq' then
    -- 関連メニューが必要な FAQ（アプリの needsMenuLink と同じ規則）：料金の分類、回答に金額、または組み合わせ・予約で回答に時間
    select f.revision,
           (f.category = 'price' or f.answer ~ '[0-9０-９][0-9０-９,，]*\s*円'
            or (f.category in ('combination', 'reservation') and f.answer ~ '[0-9０-９]+\s*(時間|分)')),
           f.question || E'\n' || f.answer
      into v_current, v_price, v_text
      from public.faq f where f.id = p_target_id for update;
  else
    select m.revision into v_current from public.menus m where m.id = p_target_id for update;
  end if;
  if v_current is null then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  if v_current <> p_revision then
    raise exception 'stale revision' using errcode = '40001';
  end if;

  -- 料金・所要時間を述べる FAQ は関連メニューが必須（メニューの変更で回答を止めるため）。
  -- 関連メニューと文の金額・時間の一致は、Bot が回答のたびに今のメニューの値で確かめる（catalog-index の menuFactsConsistent）
  if v_price and cardinality(p_requires) = 0 then
    raise exception 'invalid input' using errcode = '22023';
  end if;

  -- 関連メニューは、今の版で承認済み・有効で、名前が FAQ の質問か回答にそのまま現れること（無関係なメニューを拒否する）。
  -- 金額・時間の一致と、表記の違いを吸収した名前の確認は、Bot が回答のたびに行う
  foreach v_req in array p_requires loop
    v_name := null;
    if v_req is not null and v_req ~ '^[0-9a-f]{64}$' then
      select m.name into v_name
      from private.content_approvals a
      join public.menus m on m.id = a.target_id and m.revision = a.revision and m.active
      where a.kind = 'menu' and a.revoked_at is null and a.sha256 = v_req
      limit 1;
    end if;
    if v_name is null or strpos(v_text, v_name) = 0 then
      raise exception 'invalid input' using errcode = '22023';
    end if;
  end loop;

  update private.content_approvals a
     set revoked_at = now(), revoked_by = (select auth.uid())
   where a.kind = p_kind and a.target_id = p_target_id and a.revoked_at is null;

  insert into private.content_approvals (kind, target_id, revision, sha256, requires, approved_by)
  values (p_kind, p_target_id, p_revision, p_sha256, p_requires, (select auth.uid()))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.admin_approve(text, bigint, bigint, text, text[]) from public, anon, authenticated, service_role;

-- 承認を取り消す（管理者のみ）。取り消した件数（0 か 1）を返す
create or replace function public.admin_revoke(p_kind text, p_target_id bigint)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('faq', 'menu') or p_target_id is null then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  update private.content_approvals a
     set revoked_at = now(), revoked_by = (select auth.uid())
   where a.kind = p_kind and a.target_id = p_target_id and a.revoked_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.admin_revoke(text, bigint) from public, anon, authenticated, service_role;

-- 管理画面の表示用：有効な承認（取り消していないもの）の一覧
create or replace function public.admin_list_approvals()
returns table (kind text, target_id bigint, revision bigint, sha256 text, requires text[], approved_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
    select a.kind, a.target_id, a.revision, a.sha256, a.requires, a.approved_at
    from private.content_approvals a
    where a.revoked_at is null
    order by a.kind, a.target_id;
end;
$$;
revoke all on function public.admin_list_approvals() from public, anon, authenticated, service_role;

-- Bot 用：今の版と一致し、対象が有効な承認だけを返す（版の食い違い・無効・取り消しは返さない）。
-- 対象の ID も返す：Bot は種類・ID・ハッシュの組で照合する（ハッシュだけだと、A の承認に B のハッシュを登録して B に答えさせられる）
create or replace function public.bot_list_approvals()
returns table (kind text, target_id bigint, sha256 text, requires text[], approved_on text)
language sql
stable
security definer
set search_path = ''
as $$
  select a.kind, a.target_id, a.sha256,
         case when a.kind = 'faq' then a.requires else null end,
         to_char(a.approved_at at time zone 'Asia/Tokyo', 'YYYY-MM-DD')
  from private.content_approvals a
  left join public.faq   f on a.kind = 'faq'  and f.id = a.target_id
  left join public.menus m on a.kind = 'menu' and m.id = a.target_id
  where a.revoked_at is null
    and ((a.kind = 'faq'  and f.active and f.revision = a.revision)
      or (a.kind = 'menu' and m.active and m.revision = a.revision))
  order by a.id;
$$;
revoke all on function public.bot_list_approvals() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. 対応待ち（handoffs）。本文・userId・電話番号などは保存しない
-- ---------------------------------------------------------------------------
create table private.handoffs (
  id          bigint      generated always as identity primary key,
  event_id    text        not null unique check (event_id ~ '^[0-9A-Z]{26}$'),
  received_at timestamptz not null default now(),
  reason      text        not null check (reason ~ '^[a-z0-9_]{1,40}$'),   -- 固定の分類コードのみ
  status      text        not null default 'open' check (status in ('open', 'done')),
  resolved_at timestamptz,
  resolved_by uuid        references auth.users (id) on delete set null,
  notified_at timestamptz,                                                  -- 通知に含めて送信できた時刻（null＝未通知）
  -- 保存期間（暫定）：未対応は受信から 90 日、対応済みは対応から 30 日
  expires_at  timestamptz not null default (now() + interval '90 days')
);
create index handoffs_status_received on private.handoffs (status, received_at desc);

-- Bot 用：記録する（同じイベントは 1 件だけ）。新しく記録したら true
create or replace function public.record_handoff(p_event_id text, p_reason text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_event_id is null or p_event_id !~ '^[0-9A-Z]{26}$' or p_reason is null or p_reason !~ '^[a-z0-9_]{1,40}$' then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  insert into private.handoffs (event_id, reason) values (p_event_id, p_reason)
  on conflict (event_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.record_handoff(text, text) from public, anon, authenticated, service_role;

create or replace function public.admin_list_handoffs(p_status text, p_limit integer)
returns table (id bigint, received_at timestamptz, reason text, status text, resolved_at timestamptz, notified_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('open', 'done') or p_limit is null or p_limit < 1 or p_limit > 200 then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  return query
    select h.id, h.received_at, h.reason, h.status, h.resolved_at, h.notified_at
    from private.handoffs h
    where h.status = p_status
    order by h.received_at desc
    limit p_limit;
end;
$$;
revoke all on function public.admin_list_handoffs(text, integer) from public, anon, authenticated, service_role;

create or replace function public.admin_set_handoff_status(p_id bigint, p_status text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_id is null or p_status is null or p_status not in ('open', 'done') then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  update private.handoffs h
     set status      = p_status,
         resolved_at = case when p_status = 'done' then now() else null end,
         resolved_by = case when p_status = 'done' then (select auth.uid()) else null end,
         expires_at  = case when p_status = 'done' then now() + interval '30 days' else h.received_at + interval '90 days' end
   where h.id = p_id and h.status <> p_status;
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.admin_set_handoff_status(bigint, text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. オーナー通知の履歴と送信の上限（1 時間に 1 回）
-- ---------------------------------------------------------------------------
create table private.owner_notifications (
  id           bigint      generated always as identity primary key,
  token        uuid        not null unique,
  attempted_at timestamptz not null default clock_timestamp(),
  open_count   integer     not null check (open_count >= 0),
  -- pending：送信中（結果未記録）。not_sent：枠を得たが時間が足りず送らなかった。sent 以外は「送れた」と扱わない
  result       text        not null default 'pending' check (result in ('pending', 'sent', 'rejected', 'unknown', 'not_sent')),
  http_status  integer     check (http_status between 100 and 599),
  finished_at  timestamptz,
  expires_at   timestamptz not null default (now() + interval '90 days')
);
create index owner_notifications_attempted on private.owner_notifications (attempted_at desc);

-- Bot 用：送信の枠を取る。直近 1 時間に試みた送信があれば（結果にかかわらず）枠を出さない。
-- 並行して呼ばれても、トランザクション単位のアドバイザリーロックで 1 件だけが枠を得る。
-- 未通知の対応待ちが 0 件なら送らない。行を返さないとき＝送らない
create or replace function public.notify_try_acquire()
returns table (r_token uuid, r_open_count integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_unnotified integer;
  v_open       integer;
  v_token      uuid;
begin
  perform pg_advisory_xact_lock(hashtext('salon_owner_notify'));
  if exists (select 1 from private.owner_notifications n where n.attempted_at > clock_timestamp() - interval '1 hour') then
    return;
  end if;
  select count(*) filter (where h.notified_at is null), count(*) into v_unnotified, v_open
  from private.handoffs h where h.status = 'open';
  if v_unnotified = 0 then
    return;
  end if;
  v_token := gen_random_uuid();
  insert into private.owner_notifications (token, open_count) values (v_token, v_open);
  r_token := v_token;
  r_open_count := v_open;
  return next;
end;
$$;
revoke all on function public.notify_try_acquire() from public, anon, authenticated, service_role;

-- Bot 用：送信の結果を記録する（1 回だけ）。sent のときだけ、試みた時点までの未通知の対応待ちを通知済みにする
create or replace function public.notify_finish(p_token uuid, p_result text, p_http_status integer)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_attempted timestamptz;
begin
  if p_token is null or p_result is null or p_result not in ('sent', 'rejected', 'unknown', 'not_sent')
     or (p_http_status is not null and (p_http_status < 100 or p_http_status > 599)) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  update private.owner_notifications n
     set result = p_result, http_status = p_http_status, finished_at = clock_timestamp()
   where n.token = p_token and n.result = 'pending'
  returning n.attempted_at into v_attempted;
  if v_attempted is null then
    return false;
  end if;
  if p_result = 'sent' then
    update private.handoffs h
       set notified_at = v_attempted
     where h.status = 'open' and h.notified_at is null and h.received_at <= v_attempted;
  end if;
  return true;
end;
$$;
revoke all on function public.notify_finish(uuid, text, integer) from public, anon, authenticated, service_role;

create or replace function public.admin_list_notifications(p_limit integer)
returns table (attempted_at timestamptz, open_count integer, result text, http_status integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  return query
    select n.attempted_at, n.open_count, n.result, n.http_status
    from private.owner_notifications n
    order by n.attempted_at desc
    limit p_limit;
end;
$$;
revoke all on function public.admin_list_notifications(integer) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 5. 保存期間を過ぎた記録の削除（定期実行の方式は未決定。purge_expired_events と同じ扱い）
--    取り消した承認は 1 年保存する（有効な承認は削除しない）
-- ---------------------------------------------------------------------------
create or replace function private.purge_expired_admin_records()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_total integer := 0;
  v_count integer;
begin
  delete from private.handoffs h where h.expires_at < now();
  get diagnostics v_count = row_count; v_total := v_total + v_count;
  delete from private.owner_notifications n where n.expires_at < now();
  get diagnostics v_count = row_count; v_total := v_total + v_count;
  delete from private.content_approvals a where a.revoked_at is not null and a.revoked_at < now() - interval '365 days';
  get diagnostics v_count = row_count; v_total := v_total + v_count;
  return v_total;
end;
$$;
revoke all on function private.purge_expired_admin_records() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 6. RLS（有効・ポリシーなし＝直接のアクセスは全拒否）と権限
-- ---------------------------------------------------------------------------
alter table private.content_approvals   enable row level security;
alter table private.handoffs            enable row level security;
alter table private.owner_notifications enable row level security;
revoke all on table private.content_approvals   from public, anon, authenticated, service_role;
revoke all on table private.handoffs            from public, anon, authenticated, service_role;
revoke all on table private.owner_notifications from public, anon, authenticated, service_role;

-- 管理画面（ログイン済み。関数の中で管理者かを確かめる）
grant execute on function public.admin_approve(text, bigint, bigint, text, text[]) to authenticated;
grant execute on function public.admin_revoke(text, bigint)                         to authenticated;
grant execute on function public.admin_list_approvals()                             to authenticated;
grant execute on function public.admin_list_handoffs(text, integer)                 to authenticated;
grant execute on function public.admin_set_handoff_status(bigint, text)             to authenticated;
grant execute on function public.admin_list_notifications(integer)                  to authenticated;

-- Bot（secret key）
grant execute on function public.bot_list_approvals()                    to service_role;
grant execute on function public.record_handoff(text, text)              to service_role;
grant execute on function public.notify_try_acquire()                    to service_role;
grant execute on function public.notify_finish(uuid, text, integer)      to service_role;
