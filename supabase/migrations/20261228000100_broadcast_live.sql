-- =============================================================================
-- お知らせの一斉配信（FR-04）：友だち全員への配信（live）の記録を追加する
-- 状態：ファイルのみ。外部の Supabase には未適用（適用は個別承認のうえ行う）。
-- 既存のマイグレーション（20261225000100_broadcasts.sql）は変更しない。この追加分で制約と 2 つの関数を置き換える。
-- 方針：
--   - target に 'live'（友だち全員）を加える。live の recipient_count は「使う通数の見込み（参考値）」で、上限は 1,000,000。
--     test（試験の宛先）は従来どおり 1〜5 件。
--   - live の recipients_sha256 は、全員への配信専用の識別値（アプリの LIVE_AUDIENCE_SHA256 と同じ固定値
--     37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b）だけ。test はこの値を使えない（表の制約と関数の両方で拒否）。宛先の ID は保存しない。
--     test の下書きを live として（またはその逆で）送信を始めることはできない（指紋の不一致は mismatch）。
--   - 送信の開始（admin_broadcast_begin）：
--       test：従来どおり、人数と指紋が下書きと同じこと。
--       live：指紋が全員の目印と同じこと。上限と使用数の両方が必須で、上限は 1 以上（確かめられない・上限なしでは始めない。22023）。
--             通数は送信直前の見込み（p_recipient_count。参考値）を使い、残りの通数で再確認して記録する。
--   - 二重送信の防止（draft → sending を 1 回だけ、送信中・結果不明があれば始めない、ロック）は従来どおり。
-- =============================================================================

alter table private.broadcasts drop constraint broadcasts_target_check;
alter table private.broadcasts add constraint broadcasts_target_check check (target in ('test', 'live'));
alter table private.broadcasts drop constraint broadcasts_recipient_count_check;
alter table private.broadcasts add constraint broadcasts_recipient_count_check check (
  (target = 'test' and recipient_count between 1 and 5) or (target = 'live' and recipient_count between 1 and 1000000)
);
-- 全員への配信専用の識別値は live だけ（live はこの値だけ、test はこの値を使えない）
alter table private.broadcasts add constraint broadcasts_live_audience_check check (
  (target = 'live') = (recipients_sha256 = '37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b')
);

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
     or p_target is null or p_target not in ('test', 'live')
     or p_recipient_count is null or p_recipient_count < 1
     or (p_target = 'test' and p_recipient_count > 5) or (p_target = 'live' and p_recipient_count > 1000000)
     or p_recipients_sha256 is null or p_recipients_sha256 !~ '^[0-9a-f]{64}$'
     or ((p_target = 'live') <> (p_recipients_sha256 = '37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b')) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  insert into private.broadcasts (body, target, recipient_count, recipients_sha256, created_by)
  values (p_body, p_target, p_recipient_count, p_recipients_sha256, (select auth.uid()))
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.admin_broadcast_create(text, text, integer, text) from public, anon, authenticated, service_role;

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
  if p_id is null or p_recipient_count is null or p_recipient_count < 1 or p_recipient_count > 1000000
     or p_recipients_sha256 is null or p_recipients_sha256 !~ '^[0-9a-f]{64}$'
     or (p_quota_limit is not null and p_quota_limit < 0) or (p_quota_used is not null and p_quota_used < 0)
     or ((p_quota_limit is null) <> (p_quota_used is null)) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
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
  -- live：上限と使用数を確かめられない・上限なし・上限 0 以下では始めない（入力の誤りとして拒否）
  if v_row.target = 'live' and (p_quota_limit is null or p_quota_used is null or p_quota_limit < 1) then
    raise exception 'invalid input' using errcode = '22023';
  end if;
  if exists (select 1 from private.broadcasts b where b.status in ('sending', 'unknown')) then
    r_result := 'busy';
    return next;
    return;
  end if;
  -- test：人数と指紋が下書きと同じ。live：指紋（全員の目印）が同じ（通数は送信直前の見込み）
  if v_row.recipients_sha256 <> p_recipients_sha256
     or (v_row.target = 'test' and v_row.recipient_count <> p_recipient_count) then
    r_result := 'mismatch';
    return next;
    return;
  end if;
  -- 残りの通数の再確認（上限があるとき）。live は送信直前の見込み、test は下書きの人数で確かめる
  if p_quota_limit is not null and p_quota_limit - p_quota_used < p_recipient_count then
    r_result := 'quota';
    return next;
    return;
  end if;
  update private.broadcasts b
     set status = 'sending', sending_at = clock_timestamp(), recipient_count = p_recipient_count,
         quota_limit = p_quota_limit, quota_used = p_quota_used
   where b.id = p_id;
  r_result := 'ok';
  r_retry_key := v_row.retry_key;
  r_body := v_row.body;
  r_recipient_count := p_recipient_count;
  return next;
end;
$$;
revoke all on function public.admin_broadcast_begin(bigint, integer, text, integer, integer) from public, anon, authenticated, service_role;

grant execute on function public.admin_broadcast_create(text, text, integer, text)           to authenticated;
grant execute on function public.admin_broadcast_begin(bigint, integer, text, integer, integer) to authenticated;
