-- 最小の Supabase 相当（試験専用。秘密情報なし）
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as
$$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
-- セッション（Supabase の auth.sessions の、この試験で使う列だけ）と JWT のクレーム
create table auth.sessions (id uuid primary key, user_id uuid not null references auth.users (id), created_at timestamptz not null default now(), not_after timestamptz);
create function auth.jwt() returns jsonb language sql stable as
$$ select jsonb_build_object('sub', nullif(current_setting('request.jwt.claim.sub', true), ''),
                             'session_id', nullif(current_setting('request.jwt.claim.session_id', true), '')) $$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.jwt() to anon, authenticated, service_role;
-- Supabase の既定（public スキーマの既定の付与）を再現：これを打ち消せているかも確認する
grant usage on schema public to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
