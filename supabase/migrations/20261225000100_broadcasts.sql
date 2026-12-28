-- =============================================================================
-- STEP4 Phase 1：お知らせの一斉配信（FR-04）の記録と、二重送信の防止
-- 状態：ファイルのみ。外部の Supabase には未適用（適用は Phase 3 で個別承認のうえ、本番用の新しいプロジェクトに行う）。
--       ローカルの隔離した PostgreSQL 17（supabase/tests/local-pg/）で、権限・状態の遷移・並行処理を確認する。
-- 方針（既存の 0100〜0300・20261224000100 と同じ）：
--   - search_path = ''、security definer の関数だけで private のテーブルを読み書きする（テーブルへの直接の権限は与えない）。
--   - 管理者の判定は private.is_admin()（ログイン中・12 時間以内のセッションの管理者だけ）。
--   - 配信の文は下書きの作成後に変えられない（確認画面で見た文と、送る文を同じにするため）。
--   - 送信は 1 件ずつ：送信中（sending）・結果不明（unknown）の配信が 1 件でもあれば、新しい送信を始めない。
--     同じ配信は 1 回だけ送信を始められる（draft → sending は 1 回だけ。行ロックとアドバイザリーロック）。
--   - 自動の再送はしない。結果不明は、オーナーが LINE Official Account Manager で確かめて手動で記録する。
--   - 入力の誤りは 22023、権限なしは 42501 で拒否する（入力値を含めない）。
-- 対象：講座の構成では「試験の宛先（test）」だけ。友だち全員への配信（broadcast）は実装していない（target に入れられない）。
-- =============================================================================

create table private.broadcasts (
  id              bigint      generated always as identity primary key,
  body            text        not null check (char_length(body) between 1 and 500 and body = btrim(body)),
  target          text        not null check (target in ('test')),
  recipient_count integer     not null check (recipient_count between 1 and 5),
  -- 宛先の組の指紋（並べ替えた LINE のユーザー ID の SHA-256）。ID そのものは保存しない。
  -- 下書きの後に宛先が（同じ人数の別の人へ）変わった場合に、送信を始めないため
  recipients_sha256 text      not null check (recipients_sha256 ~ '^[0-9a-f]{64}$'),
  -- draft：下書き（未送信）。sending：送信を始めた（結果未記録）。sent：LINE が受け付けた（2xx）。
  -- failed：LINE が拒否した（送られていない）。unknown：届いたか分からない（タイムアウト・5xx など）。
  status          text        not null default 'draft' check (status in ('draft', 'sending', 'sent', 'failed', 'unknown')),
  -- LINE の X-Line-Retry-Key（配信ごとに固定。同じ配信を 2 回受け付けさせないため）
  retry_key       uuid        not null unique default gen_random_uuid(),
  quota_limit     integer     check (quota_limit >= 0),
  quota_used      integer     check (quota_used >= 0),
  http_status     integer     check (http_status between 100 and 599),
  -- 結果を手動で記録したか（unknown・止まった sending を、オーナーが確かめて sent / failed にした）
  resolved_manually boolean   not null default false,
  created_at      timestamptz not null default now(),
  created_by      uuid        references auth.users (id) on delete set null,
  sending_at      timestamptz,
  finished_at     timestamptz
);
create index broadcasts_created on private.broadcasts (created_at desc);

-- ---------------------------------------------------------------------------
-- 下書きの作成（文・対象・宛先の数・宛先の指紋を固定する）
-- ---------------------------------------------------------------------------
create or replace function public.admin_broadcast_create(p_body text, p_target text, p_recipient_count integer, p_recipients_sha256 text)
returns bigint
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id bigint;
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_body is null or char_length(p_body) < 1 or char_length(p_body) > 500 or p_body <> btrim(p_body)
     or p_target is null or p_target <> 'test'
     or p_recipient_count is null or p_recipient_count < 1 or p_recipient_count > 5
     or p_recipients_sha256 is null or p_recipients_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  insert into private.broadcasts (body, target, recipient_count, recipients_sha256, created_by)
  values (p_body, p_target, p_recipient_count, p_recipients_sha256, (select auth.uid()))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.admin_broadcast_create(text, text, integer, text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 送信の開始（draft → sending を 1 回だけ）。結果：
--   ok：開始した（retry_key・文・宛先の数を返す）／not_found：対象なし／not_draft：送信済み・送信中など／
--   busy：ほかに送信中・結果不明の配信がある／mismatch：宛先の人数か指紋が下書きと違う（設定が変わった）／
--   quota：残りの通数が宛先の数より少ない
-- 送る前に確かめた残りの通数（上限・使用数）を記録する（上限がないときは null）。
-- ---------------------------------------------------------------------------
create or replace function public.admin_broadcast_begin(p_id bigint, p_recipient_count integer, p_recipients_sha256 text, p_quota_limit integer, p_quota_used integer)
returns table (r_result text, r_retry_key uuid, r_body text, r_recipient_count integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_row private.broadcasts%rowtype;
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  -- 指紋が NULL・形式外なら、送信を始めない（22023）
  if p_id is null or p_recipient_count is null or p_recipient_count < 1 or p_recipient_count > 5
     or p_recipients_sha256 is null or p_recipients_sha256 !~ '^[0-9a-f]{64}$'
     or (p_quota_limit is not null and p_quota_limit < 0) or (p_quota_used is not null and p_quota_used < 0)
     or ((p_quota_limit is null) <> (p_quota_used is null)) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  -- 配信の開始は全体で 1 件ずつ（同時に 2 つの配信を始めない）
  perform pg_advisory_xact_lock(hashtext('salon_broadcast'));
  select * into v_row from private.broadcasts b where b.id = p_id for update;
  if not found then
    r_result := 'not_found';
    return next;
    return;
  end if;
  if v_row.status <> 'draft' then
    r_result := 'not_draft';
    return next;
    return;
  end if;
  if exists (select 1 from private.broadcasts b where b.status in ('sending', 'unknown')) then
    r_result := 'busy';
    return next;
    return;
  end if;
  if v_row.recipient_count <> p_recipient_count or v_row.recipients_sha256 <> p_recipients_sha256 then
    r_result := 'mismatch';
    return next;
    return;
  end if;
  -- 残りの通数の再確認（上限があるとき）。足りなければ始めない
  if p_quota_limit is not null and p_quota_limit - p_quota_used < v_row.recipient_count then
    r_result := 'quota';
    return next;
    return;
  end if;
  update private.broadcasts b
     set status = 'sending', sending_at = clock_timestamp(), quota_limit = p_quota_limit, quota_used = p_quota_used
   where b.id = p_id;
  r_result := 'ok';
  r_retry_key := v_row.retry_key;
  r_body := v_row.body;
  r_recipient_count := v_row.recipient_count;
  return next;
end;
$$;
revoke all on function public.admin_broadcast_begin(bigint, integer, text, integer, integer) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 送信の結果の記録（sending のときだけ、1 回だけ。retry_key が一致すること）
-- ---------------------------------------------------------------------------
create or replace function public.admin_broadcast_finish(p_id bigint, p_retry_key uuid, p_result text, p_http_status integer)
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
  if p_id is null or p_retry_key is null or p_result is null or p_result not in ('sent', 'failed', 'unknown')
     or (p_http_status is not null and (p_http_status < 100 or p_http_status > 599)) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  update private.broadcasts b
     set status = p_result, http_status = p_http_status, finished_at = clock_timestamp()
   where b.id = p_id and b.retry_key = p_retry_key and b.status = 'sending';
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.admin_broadcast_finish(bigint, uuid, text, integer) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 結果の手動の記録：オーナーが LINE Official Account Manager などで確かめた結果（sent / failed）を記録する。
-- 対象：unknown、または送信を始めてから 5 分以上たっても sending のまま（処理が途中で止まった）のもの。
-- 再送はしない（記録するだけ）。
-- ---------------------------------------------------------------------------
create or replace function public.admin_broadcast_resolve(p_id bigint, p_result text)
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
  if p_id is null or p_result is null or p_result not in ('sent', 'failed') then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtext('salon_broadcast'));
  update private.broadcasts b
     set status = p_result, resolved_manually = true, finished_at = coalesce(b.finished_at, clock_timestamp())
   where b.id = p_id
     and (b.status = 'unknown' or (b.status = 'sending' and b.sending_at < clock_timestamp() - interval '5 minutes'));
  get diagnostics v_count = row_count;
  return v_count = 1;
end;
$$;
revoke all on function public.admin_broadcast_resolve(bigint, text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 一覧・1 件の取得（作成者の ID は返さない）
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_broadcasts(p_limit integer)
returns table (id bigint, body text, target text, recipient_count integer, recipients_sha256 text, status text, quota_limit integer, quota_used integer,
               http_status integer, resolved_manually boolean, created_at timestamptz, sending_at timestamptz, finished_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 100 then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  return query
    select b.id, b.body, b.target, b.recipient_count, b.recipients_sha256, b.status, b.quota_limit, b.quota_used,
           b.http_status, b.resolved_manually, b.created_at, b.sending_at, b.finished_at
    from private.broadcasts b
    order by b.created_at desc, b.id desc
    limit p_limit;
end;
$$;
revoke all on function public.admin_list_broadcasts(integer) from public, anon, authenticated, service_role;

create or replace function public.admin_get_broadcast(p_id bigint)
returns table (id bigint, body text, target text, recipient_count integer, recipients_sha256 text, status text, quota_limit integer, quota_used integer,
               http_status integer, resolved_manually boolean, created_at timestamptz, sending_at timestamptz, finished_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_admin() then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_id is null then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  return query
    select b.id, b.body, b.target, b.recipient_count, b.recipients_sha256, b.status, b.quota_limit, b.quota_used,
           b.http_status, b.resolved_manually, b.created_at, b.sending_at, b.finished_at
    from private.broadcasts b
    where b.id = p_id;
end;
$$;
revoke all on function public.admin_get_broadcast(bigint) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 権限：テーブルは RLS 有効・ポリシーなし・直接の権限なし。関数は管理者（authenticated）だけ
-- ---------------------------------------------------------------------------
alter table private.broadcasts enable row level security;
revoke all on table private.broadcasts from public, anon, authenticated, service_role;

grant execute on function public.admin_broadcast_create(text, text, integer, text)           to authenticated;
grant execute on function public.admin_broadcast_begin(bigint, integer, text, integer, integer) to authenticated;
grant execute on function public.admin_broadcast_finish(bigint, uuid, text, integer)         to authenticated;
grant execute on function public.admin_broadcast_resolve(bigint, text)                       to authenticated;
grant execute on function public.admin_list_broadcasts(integer)                              to authenticated;
grant execute on function public.admin_get_broadcast(bigint)                                 to authenticated;
