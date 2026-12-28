-- =============================================================================
-- Step 3-② ②-C：SQL 関数（処理権・返信許可の記録・状態確定・管理者判定・Bot 用の参照）
-- 状態：設計案。**未実行・構文未検証**（2026-12-12）
-- 共通方針：
--   - すべて search_path = ''。オブジェクトはスキーマ名付きで参照する（pg_catalog は暗黙に検索される）。
--   - 状態を変える処理は 1 回の関数呼び出し（1 トランザクション）の中で、主キー・行ロック・条件付き UPDATE
--     により原子的に行う。
--   - **時刻の使い分け**：処理権の期限の設定・判定には clock_timestamp()（実行時点の時刻）を使う。
--     now() はトランザクション開始時刻のため、行ロック待ちの後に期限判定すると古い時刻で判定してしまう。
--     記録用の時刻（received_at・updated_at など）は now() でよい。
--   - **作成直後に PUBLIC・API ロールの実行権限を取り消す**。付与は 20261212000300 で行う。
--   - 入力は入口で検証し、固定の文言とエラーコード 22023 で拒否する（エラー応答に入力値を含めない）。
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 管理者判定（RLS ポリシーから使う）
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
  );
$$;
revoke all on function private.is_admin() from public, anon, authenticated, service_role;

-- 管理画面が「自分が管理者か」を確認するための関数（authenticated のみ実行可）
create or replace function public.am_i_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select private.is_admin();
$$;
revoke all on function public.am_i_admin() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 処理権の取得（イベントごとに呼ぶ）
--   戻り値 r_result:
--     claimed              … 新規に処理権を取得した
--     reclaimed            … 期限切れ・返信未許可の処理権を引き継いだ
--     in_progress          … 他の処理が有効な処理権を持っている（処理しない）
--     duplicate_succeeded / duplicate_failed / duplicate_unknown … 処理済み（処理しない）
--     stale_marked_unknown … 期限切れだが返信許可済みだったため unknown にした（処理しない）
--     too_old              … 受付期限（イベント発生から 24 時間）を過ぎている。記録せず処理しない
--     retry                … 競合で行が見つからなかった（まれ）
--   受付期限 24 時間 ＜ 保存期間 30 日（暫定）とすることで、保存期限で削除した後に
--   同じイベントが届いても再処理されない（期限の関係は設計書 3-4）。
-- ---------------------------------------------------------------------------
create or replace function public.claim_event(
  p_event_id        text,
  p_event_type      text,
  p_is_redelivery   boolean,
  p_event_timestamp timestamptz,
  p_customer_ref    text    default null,
  p_lease_seconds   integer default 20
)
returns table (r_result text, r_claim_token uuid, r_attempt_count integer)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_token uuid := gen_random_uuid();
  v_row   private.processed_events%rowtype;
begin
  if p_event_id is null or p_event_id !~ '^[0-9A-Z]{26}$' then
    raise exception 'invalid event id' using errcode = '22023';
  end if;
  if p_lease_seconds is null or p_lease_seconds not between 5 and 120 then
    raise exception 'invalid lease seconds' using errcode = '22023';
  end if;
  if p_event_type is not null and p_event_type !~ '^[A-Za-z]{1,40}$' then
    raise exception 'invalid event type' using errcode = '22023';
  end if;
  if p_customer_ref is not null and p_customer_ref !~ '^[0-9a-f]{64}$' then
    raise exception 'invalid customer ref' using errcode = '22023';
  end if;
  if p_event_timestamp is null or p_event_timestamp > clock_timestamp() + interval '5 minutes' then
    raise exception 'invalid event timestamp' using errcode = '22023';
  end if;

  -- 0) 受付期限を過ぎたイベントは記録も処理もしない
  if p_event_timestamp < clock_timestamp() - interval '24 hours' then
    return query select 'too_old'::text, null::uuid, 0;
    return;
  end if;

  -- 1) 新規の処理権：主キーにより、同時に届いても 1 件だけが成功する
  insert into private.processed_events
    (event_id, status, claim_token, locked_until, reply_outcome,
     event_type, is_redelivery, event_timestamp, customer_ref)
  values
    (p_event_id, 'processing', v_token, clock_timestamp() + make_interval(secs => p_lease_seconds), 'not_attempted',
     p_event_type, coalesce(p_is_redelivery, false), p_event_timestamp, p_customer_ref)
  on conflict (event_id) do nothing;

  if found then
    return query select 'claimed'::text, v_token, 1;
    return;
  end if;

  -- 2) 既存の行：行ロックを取ってから判断する（ロック待ちの後なので期限判定は clock_timestamp）
  select * into v_row
  from private.processed_events pe
  where pe.event_id = p_event_id
  for update;

  if not found then
    return query select 'retry'::text, null::uuid, 0;
    return;
  end if;

  if v_row.status <> 'processing' then
    return query select ('duplicate_' || v_row.status)::text, null::uuid, v_row.attempt_count;
    return;
  end if;

  if v_row.locked_until > clock_timestamp() then
    return query select 'in_progress'::text, null::uuid, v_row.attempt_count;
    return;
  end if;

  -- 期限切れ。返信を許可済みなら結果不明として確定し、再返信しない
  if v_row.reply_attempted_at is not null then
    update private.processed_events pe
       set status        = 'unknown',
           reply_outcome = 'unknown',
           error_code    = 'lease_expired_after_reply_attempt',
           locked_until  = null,
           completed_at  = now(),
           updated_at    = now()
     where pe.event_id = p_event_id;
    return query select 'stale_marked_unknown'::text, null::uuid, v_row.attempt_count;
    return;
  end if;

  -- 引き継ぎ回数の上限（返信未許可のまま失敗が続く場合は failed で確定し、再処理を止める）
  if v_row.attempt_count >= 10 then
    update private.processed_events pe
       set status        = 'failed',
           reply_outcome = 'not_attempted',
           error_code    = 'attempt_limit_reached',
           http_status   = null,
           locked_until  = null,
           completed_at  = now(),
           updated_at    = now()
     where pe.event_id = p_event_id;
    return query select 'duplicate_failed'::text, null::uuid, v_row.attempt_count;
    return;
  end if;

  -- 期限切れ・返信未許可：新しいトークンで処理権を引き継ぐ（古いトークンは無効になる）
  -- 前回の error_code / http_status は引き継がない
  update private.processed_events pe
     set claim_token   = v_token,
         locked_until  = clock_timestamp() + make_interval(secs => p_lease_seconds),
         attempt_count = v_row.attempt_count + 1,
         is_redelivery = pe.is_redelivery or coalesce(p_is_redelivery, false),
         error_code    = null,
         http_status   = null,
         updated_at    = now()
   where pe.event_id = p_event_id;

  return query select 'reclaimed'::text, v_token, v_row.attempt_count + 1;
end;
$$;
revoke all on function public.claim_event(text, text, boolean, timestamptz, text, integer)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 返信許可の記録（返信の可否を最終判定する）
--   戻り値：許可された場合は「処理権の残り時間（ミリ秒）」、許可されない場合は null。
--   - claim_token 一致・status=processing・期限内（clock_timestamp で判定）・未許可 をすべて満たす場合のみ記録する。
--   - 期限切れの古い処理、引き継がれた処理、既に許可済みのイベントは null になる。
--   - reply_attempted_at が設定されると、以後どの処理も許可されない（返信は 1 イベントにつき最大 1 回）。
--   アプリ側の規則（設計書 3-4）：
--   - null 以外を**受け取った場合だけ**送信してよい。応答を受け取れなかった場合（通信エラー・タイムアウト）は送信しない。
--   - 応答を受け取ってから、アプリ自身の時計で「残り時間 − 安全余裕」を過ぎていたら送信を中止する
--     （停止から再開した処理が遅れて送信するのを防ぐ）。中止した場合は finish_reply('failed','not_attempted')。
-- ---------------------------------------------------------------------------
create or replace function public.begin_reply(
  p_event_id    text,
  p_claim_token uuid
)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_locked_until timestamptz;
begin
  update private.processed_events pe
     set reply_attempted_at = clock_timestamp(),
         updated_at         = now()
   where pe.event_id = p_event_id
     and pe.claim_token = p_claim_token
     and pe.status = 'processing'
     and pe.locked_until > clock_timestamp()
     and pe.reply_attempted_at is null
  returning pe.locked_until into v_locked_until;

  if not found then
    return null;
  end if;
  return greatest(0, floor(extract(epoch from (v_locked_until - clock_timestamp())) * 1000))::integer;
end;
$$;
revoke all on function public.begin_reply(text, uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 返信後の状態確定
--   組み合わせ：
--     succeeded / sent          … 2xx
--     failed    / rejected      … 拒否が確実な 4xx（設計書 4 章）
--     failed    / not_attempted … 許可を得たが送信前に中止した（期限超過など）
--     unknown   / rejected      … 無効な replyToken など、顧客への返信有無が確定できない拒否
--     unknown   / unknown       … 5xx・タイムアウト・通信エラー
--   期限切れにより他の処理が unknown にした行も、元の所有者が後から実際の結果で更新できる。
-- ---------------------------------------------------------------------------
create or replace function public.finish_reply(
  p_event_id      text,
  p_claim_token   uuid,
  p_status        text,
  p_reply_outcome text,
  p_error_code    text,
  p_http_status   integer
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not (
       (p_status = 'succeeded' and p_reply_outcome = 'sent')
    or (p_status = 'failed'    and p_reply_outcome in ('rejected', 'not_attempted'))
    or (p_status = 'unknown'   and p_reply_outcome in ('rejected', 'unknown'))
  ) then
    raise exception 'invalid status combination' using errcode = '22023';
  end if;
  if p_error_code is not null and p_error_code !~ '^[a-z0-9_]{1,60}$' then
    raise exception 'invalid error code' using errcode = '22023';
  end if;
  if p_http_status is not null and p_http_status not between 100 and 599 then
    raise exception 'invalid http status' using errcode = '22023';
  end if;

  update private.processed_events pe
     set status        = p_status,
         reply_outcome = p_reply_outcome,
         error_code    = p_error_code,
         http_status   = p_http_status,
         locked_until  = null,
         completed_at  = now(),
         updated_at    = now()
   where pe.event_id = p_event_id
     and pe.claim_token = p_claim_token
     and pe.reply_attempted_at is not null
     and (pe.status = 'processing'
          or (pe.status = 'unknown' and pe.error_code = 'lease_expired_after_reply_attempt'));
  return found;
end;
$$;
revoke all on function public.finish_reply(text, uuid, text, text, text, integer)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 返信許可を得ずに終える
--   p_retryable = true  … 処理権を手放す（期限を現在時刻にする）。再送時に引き継ぎ可能（503 の場合）
--   p_retryable = false … failed / not_attempted で確定する（例：replyToken の時間制約を過ぎた）
-- ---------------------------------------------------------------------------
create or replace function public.end_without_reply(
  p_event_id    text,
  p_claim_token uuid,
  p_retryable   boolean,
  p_error_code  text
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_retryable is null then
    raise exception 'invalid retryable' using errcode = '22023';
  end if;
  if p_error_code is not null and p_error_code !~ '^[a-z0-9_]{1,60}$' then
    raise exception 'invalid error code' using errcode = '22023';
  end if;

  if p_retryable then
    update private.processed_events pe
       set locked_until = clock_timestamp(),
           error_code   = p_error_code,
           updated_at   = now()
     where pe.event_id = p_event_id
       and pe.claim_token = p_claim_token
       and pe.status = 'processing'
       and pe.reply_attempted_at is null;
  else
    update private.processed_events pe
       set status        = 'failed',
           reply_outcome = 'not_attempted',
           error_code    = p_error_code,
           locked_until  = null,
           completed_at  = now(),
           updated_at    = now()
     where pe.event_id = p_event_id
       and pe.claim_token = p_claim_token
       and pe.status = 'processing'
       and pe.reply_attempted_at is null;
  end if;
  return found;
end;
$$;
revoke all on function public.end_without_reply(text, uuid, boolean, text)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Bot 用の参照（有効な FAQ・メニューの必要な列だけを返す）
-- ---------------------------------------------------------------------------
create or replace function public.bot_list_active_faqs()
returns table (id bigint, category text, question text, answer text, keywords text[], conditions text)
language sql
stable
security definer
set search_path = ''
as $$
  select f.id, f.category, f.question, f.answer, f.keywords, f.conditions
  from public.faq f
  where f.active
  order by f.sort_order, f.id;
$$;
revoke all on function public.bot_list_active_faqs() from public, anon, authenticated, service_role;

create or replace function public.bot_list_active_menus()
returns table (id bigint, name text, price_yen integer, price_note text, duration_min integer, conditions text)
language sql
stable
security definer
set search_path = ''
as $$
  select m.id, m.name, m.price_yen, m.price_note, m.duration_min, m.conditions
  from public.menus m
  where m.active
  order by m.sort_order, m.id;
$$;
revoke all on function public.bot_list_active_menus() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 保存期間を過ぎた処理状態の削除（30 日は暫定案。定期実行の方式は未決定）
--   受付期限（24 時間）より十分長いため、削除後に同じイベントが届いても claim_event が too_old で拒否する。
-- ---------------------------------------------------------------------------
create or replace function private.purge_expired_events()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  -- processing のまま放置された行も、処理権の期限から 1 日以上経過していれば削除する
  delete from private.processed_events pe
   where pe.expires_at < now()
     and (pe.status <> 'processing' or pe.locked_until < now() - interval '1 day');
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function private.purge_expired_events() from public, anon, authenticated, service_role;
