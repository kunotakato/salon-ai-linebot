create schema t; grant usage on schema t to public;
create table t.results (n serial primary key, name text not null, ok boolean not null, detail text);
grant all on t.results to public; grant usage on sequence t.results_n_seq to public;
-- p_sql を指定のロール・ユーザーとして実行し 'ok:<1 列目>' か 'err:<SQLSTATE>' を返す（ロールは毎回戻す）
create function t.q(p_role text, p_uid text, p_sql text) returns text language plpgsql as $$
declare v text;
begin
  begin
    perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
    -- セッション：t.session があればそれ（ログアウト後の古いトークンの再現）、なければその利用者の最新のセッション
    perform set_config('request.jwt.claim.session_id', coalesce(nullif(current_setting('t.session', true), ''),
      (select s.id::text from auth.sessions s where s.user_id = p_uid::uuid order by s.created_at desc limit 1), ''), true);
    perform set_config('role', p_role, true);
    execute p_sql into v;
    perform set_config('role', 'none', true);
    perform set_config('request.jwt.claim.sub', '', true);
    return 'ok:' || coalesce(v, '<null>');
  exception when others then
    return 'err:' || sqlstate;
  end;
end $$;
create function t.ok(p_name text, p_cond boolean, p_detail text default null) returns void language sql as $$
  insert into t.results (name, ok, detail) values (p_name, coalesce(p_cond, false), p_detail) $$;
create function t.eq(p_name text, p_got text, p_want text) returns void language sql as $$
  insert into t.results (name, ok, detail) values (p_name, p_got is not distinct from p_want, 'got=' || coalesce(p_got,'<null>') || ' want=' || coalesce(p_want,'<null>')) $$;
