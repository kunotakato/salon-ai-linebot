-- =============================================================================
-- F5-B 管理者の登録（変更あり。運用者が SQL Editor で実行する）
-- 前提：Dashboard > Authentication > Users > Add user で試験用の管理者を作成済み（Auto Confirm、強いパスワード、
--       受信できる試験用のメールアドレス）。Authentication > Sign In / Providers で「Allow new users to sign up」を OFF。
-- 使い方：下の 'ADMIN_EMAIL_HERE' を作成したメールアドレスに置き換えて、全体を実行する。
-- 結果：registered = 1、admin_users の件数・メールアドレスの一致だけを表示する（ID は表示しない）。
-- =============================================================================
with target as (
  select id from auth.users where email = lower('ADMIN_EMAIL_HERE')
),
ins as (
  insert into private.admin_users (user_id)
  select id from target
  on conflict (user_id) do nothing
  returning 1
)
select (select count(*) from target)    as matched_users,     -- 1 であること（0 ならメールアドレスの誤り）
       (select count(*) from ins)       as registered,        -- 1（すでに登録済みなら 0）
       (select count(*) from private.admin_users) + (select count(*) from ins) as admin_users_total;

-- 管理者の取り消し（F5-B の「管理者権限の取り消し」の試験・試験の後片付けで使う）：
-- delete from private.admin_users where user_id = (select id from auth.users where email = lower('ADMIN_EMAIL_HERE'));
