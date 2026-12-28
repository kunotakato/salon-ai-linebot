#!/bin/zsh
# F5-C の事前・事後 SQL（supabase/verification/f5c/）が、正常・異常の場合に期待どおり判定するかを確かめる。
# 前提：ローカルの試験用クラスター（$PGF5_WORK/sock、ポート 55432）に、00_supabase_stub → マイグレーション 4 本 →
#       20_fixture → 50_f5c_seed を適用した DB がある。各場合はトランザクションの中で再現し、最後にロールバックする（DB は変わらない）。
# 使い方: PGF5_WORK=<作業フォルダ> 52_f5c_checks.sh <DB名>
D=${0:A:h}; W=${PGF5_WORK:?PGF5_WORK を指定してください}; PG=${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
S=(-h $W/sock -p 55432 -U postgres -X -q -At -F '|' -v ON_ERROR_STOP=1 -d ${1:?DB名を指定してください})
V=$D/../../verification/f5c
SIM=$(<$D/51_f5c_sim.sql)
pass=0; fail=0

# 1 つの場合：準備の SQL → 確認の SQL を実行し、ok が false の項目の一覧を期待と比べる
check() { # <名前> <期待（false の項目を , で区切る。なしは空）> <確認の SQL> <準備の SQL>
  local name=$1 want=$2 sql=$3 setup=$4 out got
  out=$(printf 'begin;\n%s\n%s\nrollback;\n' "$setup" "$sql" | $PG/psql $S 2>&1)
  if [[ $? -ne 0 ]]; then echo "NG  $name：SQL エラー（${out[(f)-1]}）"; ((fail++)); return; fi
  # 出力が空・途中までのときに「false なし＝合格」と誤らない（各 SQL は 14 行以上を返す）
  if (( $(print -r -- "$out" | grep -c '|[tf]|') < 14 )); then echo "NG  $name：出力の行が足りない"; ((fail++)); return; fi
  got=$(print -r -- "$out" | awk -F'|' '$2=="f"{print $1}' | paste -sd, -)
  if [[ "$got" == "$want" ]]; then echo "OK  $name"; ((pass++)); else echo "NG  $name：false=[$got] 期待=[$want]"; ((fail++)); fi
}

BEFORE=$(<$V/01_before.sql)
AFTER_RAW=$(<$V/02_after.sql)
# 試験前の状態で PARAMS を取る（運用者が 01_before.sql の detail を控えるのと同じ）
PARAMS=$(print -r -- "$BEFORE" | $PG/psql $S | awk -F'|' '$1=="PARAMS for 02_after"{print $3}')
[[ "$PARAMS" == faq_fp=* ]] || { echo "PARAMS を取得できません"; exit 1; }
AFTER=${AFTER_RAW//PASTE_PARAMS_HERE/$PARAMS}

echo "== 01_before.sql =="
check "B0 正常（試験前）" "" "$BEFORE" ""
check "B1 試験データが既にある" "test data not yet created (menu),no existing menu/faq mentions F5C" "$BEFORE" "insert into public.menus (name, price_yen) values ('F5C試験カット', 4400);"
check "B2 10 分前に通知を試みた" "notify window open (no attempt in last 60 min)" "$BEFORE" \
  "insert into private.owner_notifications (token, attempted_at, open_count, result, http_status, finished_at) values (gen_random_uuid(), clock_timestamp() - interval '10 minutes', 1, 'sent', 200, now());"
check "B3 承認が既にある" "no approvals yet (baseline)" "$BEFORE" \
  "insert into private.content_approvals (kind, target_id, revision, sha256) select 'faq', min(id), 1, repeat('e', 64) from public.faq;"
check "B4 結果未記録の通知（2 時間前）" "no pending notification" "$BEFORE" \
  "insert into private.owner_notifications (token, attempted_at, open_count) values (gen_random_uuid(), clock_timestamp() - interval '2 hours', 1);"
check "B5 既存の FAQ が編集済み" "existing rows revision = 1 (faq, menus)" "$BEFORE" "update public.faq set answer = answer || '。' where id = (select min(id) from public.faq);"
check "B6 処理中のまま残ったイベント" "no event left processing" "$BEFORE" \
  "insert into private.processed_events (event_id, status, claim_token, locked_until, event_timestamp) values ('PRC00000000000000000000001', 'processing', gen_random_uuid(), now(), now());"
check "B7 管理者 0 人" "admin_users = 1" "$BEFORE" "delete from private.admin_users;"
check "B8 既存の FAQ に F5C の語（編集で版も上がる）" "no existing menu/faq mentions F5C,existing rows revision = 1 (faq, menus)" "$BEFORE" "update public.faq set answer = answer || 'F5C' where id = (select max(id) from public.faq);"
check "B9 RLS が無効の表" "RLS on all tables (public, private)" "$BEFORE" "alter table private.handoffs disable row level security;"

echo "== 02_after.sql =="
check "A0 正常（手順 2〜9 を最後まで）" "" "$AFTER" "$SIM"
check "A1 既存の FAQ の回答を編集" "existing faq unchanged (fingerprint of non-test rows = before),existing rows revision = 1 (non-test rows)" "$AFTER" \
  "$SIM
update public.faq set answer = answer || '。' where id = (select min(id) from public.faq);"
check "A2 既存のメニューの並び順だけ変更（版は変わらない）" "existing menus unchanged (fingerprint of non-test rows = before)" "$AFTER" \
  "$SIM
update public.menus set sort_order = sort_order + 1 where id = (select min(id) from public.menus);"
check "A3 既存の FAQ を無効化" "existing faq unchanged (fingerprint of non-test rows = before)" "$AFTER" \
  "$SIM
update public.faq set active = false where id = (select min(id) from public.faq);"
check "A4 試験用メニューが有効のまま" "test menu: 1 row, inactive, 4950 yen, revision >= 2" "$AFTER" \
  "$SIM
update public.menus set active = true where name = 'F5C試験カット';"
check "A5 試験用 FAQ が有効のまま" "test faq: 1 row, inactive, answer has 4,950円, revision >= 2" "$AFTER" \
  "$SIM
update public.faq set active = true where question = 'F5C試験カットの料金はいくらですか';"
check "A6 試験用の承認が残っている" "test approvals all revoked (menu >= 2, faq >= 2)" "$AFTER" \
  "$SIM
update private.content_approvals set revoked_at = null where id = (select max(id) from private.content_approvals where kind = 'menu');"
check "A7 既存の FAQ への承認" "no approval on non-test targets" "$AFTER" \
  "$SIM
insert into private.content_approvals (kind, target_id, revision, sha256, revoked_at) select 'faq', min(id), 1, repeat('f', 64), now() from public.faq;"
check "A8 対応待ちが 1 件 open のまま" "new handoffs = 2, reason staff, all done" "$AFTER" \
  "$SIM
update private.handoffs set status = 'open', resolved_at = null where event_id = 'F5C0000000000000000000000R';"
check "A9 返信失敗の対応待ちが増えた" "new handoffs = 2, reason staff, all done" "$AFTER" \
  "$SIM
insert into private.handoffs (event_id, reason, status, resolved_at) values ('F5C0000000000000000000000S', 'reply_failed', 'done', now());"
check "A10 通知が 2 通" "new handoffs notified = 1 (Q2 only),new notifications = 1, sent, http 200" "$AFTER" \
  "$SIM
update private.handoffs set notified_at = now() where event_id = 'F5C0000000000000000000000R';
insert into private.owner_notifications (token, open_count, result, http_status, finished_at) values (gen_random_uuid(), 1, 'sent', 200, clock_timestamp());"
check "A11 通知が送れなかった（rejected）" "new handoffs notified = 1 (Q2 only),new notifications = 1, sent, http 200" "$AFTER" \
  "$SIM
update private.owner_notifications set result = 'rejected', http_status = 400 where id = (select max(id) from private.owner_notifications);
update private.handoffs set notified_at = null where event_id = 'F5C0000000000000000000000Q';"
check "A12 通知の結果が未記録" "new notifications = 1, sent, http 200,no pending notification" "$AFTER" \
  "$SIM
update private.owner_notifications set result = 'pending', http_status = null, finished_at = null where id = (select max(id) from private.owner_notifications);"
check "A13 LINE の受信が 5 件" "new events = 4, all succeeded" "$AFTER" \
  "$SIM
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp) values ('F5C00000000000000000000009', 'succeeded', 'sent', now(), now());"
check "A14 処理中のまま残ったイベント" "new events = 4, all succeeded,no event left processing" "$AFTER" \
  "$SIM
update private.processed_events set status = 'processing', claim_token = gen_random_uuid(), locked_until = now(), reply_outcome = null, reply_attempted_at = null where event_id = 'F5C00000000000000000000004';"
check "A15 管理者 0 人" "admin_users = 1" "$AFTER" "$SIM
delete from private.admin_users;"
check "A16 RLS が無効の表" "RLS on all tables (public, private)" "$AFTER" "$SIM
alter table private.owner_notifications disable row level security;"
check "A17 private の表にポリシー" "private tables have no policies" "$AFTER" "$SIM
create policy f5c_x on private.handoffs for select to authenticated using (true);"
check "A18 anon に private の表の参照権限" "no table privilege for anon/authenticated/service_role on private tables" "$AFTER" "$SIM
grant select on private.handoffs to anon;"
check "A19 authenticated に FAQ の削除権限" "authenticated: no DELETE on faq/menus" "$AFTER" "$SIM
grant delete on public.faq to authenticated;"
check "A20 anon に管理用の関数の実行権限" "execute grants exact (our functions)" "$AFTER" "$SIM
grant execute on function public.admin_revoke(text, bigint) to anon;"
check "A21 PARAMS を貼り忘れた" "params pasted from 01_before,existing faq unchanged (fingerprint of non-test rows = before),existing menus unchanged (fingerprint of non-test rows = before),new handoffs = 2, reason staff, all done,new handoffs notified = 1 (Q2 only),new notifications = 1, sent, http 200,new events = 4, all succeeded" \
  "$AFTER_RAW" "$SIM"
check "A22 途中で中断（手順 5 の後。データ有効・承認あり・対応待ち open）" \
  "test menu: 1 row, inactive, 4950 yen, revision >= 2,test faq: 1 row, inactive, answer has 4,950円, revision >= 2,test approvals all revoked (menu >= 2, faq >= 2),new handoffs = 2, reason staff, all done,new events = 4, all succeeded" "$AFTER" \
  "insert into public.menus (name, price_yen, duration_min) values ('F5C試験カット', 4400, 60);
insert into public.faq (category, question, answer) values ('price', 'F5C試験カットの料金はいくらですか', 'F5C試験カットは4,400円です。');
insert into private.content_approvals (kind, target_id, revision, sha256)
select 'menu', id, 1, repeat('a', 64) from public.menus where name = 'F5C試験カット'
union all select 'faq', id, 1, repeat('b', 64) from public.faq where question = 'F5C試験カットの料金はいくらですか';
update public.menus set price_yen = 4950 where name = 'F5C試験カット';
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp)
select 'F5C0000000000000000000000' || g, 'succeeded', 'sent', now(), now() from generate_series(1, 2) g;
insert into private.handoffs (event_id, reason, notified_at) values ('F5C0000000000000000000000Q', 'staff', now());
insert into private.owner_notifications (token, open_count, result, http_status, finished_at) values (gen_random_uuid(), 1, 'sent', 200, clock_timestamp());"

echo "== 03_between.sql（案 B の休止） =="
MID=$(<$D/53_f5c_sim_between.sql)
BETWEEN_RAW=$(<$V/03_between.sql)
BETWEEN=${BETWEEN_RAW//PASTE_PARAMS_HERE/$PARAMS}
check "M0 正常（1 回目の手順 1〜4 の後）" "" "$BETWEEN" "$MID"
check "M1 1 回目に対応待ちが生じた" "no new handoffs (Q1 was answered)" "$BETWEEN" "$MID
insert into private.handoffs (event_id, reason) values ('F5C0000000000000000000000Q', 'staff');"
check "M2 休止中に通知を試みた（2 回目の Q2 で送られない）" "no new notifications,notify window open (no attempt in last 60 min)" "$BETWEEN" "$MID
insert into private.owner_notifications (token, open_count, result, http_status, finished_at) values (gen_random_uuid(), 1, 'sent', 200, clock_timestamp());"
check "M3 FAQ が未承認（承認が取り消し済み）" "test faq: 1 row, active, answer has 4,400円, revision 1, approved with 1 linked menu" "$BETWEEN" "$MID
update private.content_approvals set revoked_at = now() where kind = 'faq';"
check "M4 FAQ の承認に関連メニューがない" "test faq: 1 row, active, answer has 4,400円, revision 1, approved with 1 linked menu" "$BETWEEN" "$MID
update private.content_approvals set requires = '{}' where kind = 'faq';"
check "M5 メニューが編集済み（版 2）" "test menu: 1 row, active, 4400 yen, revision 1, approved at revision 1" "$BETWEEN" "$MID
update public.menus set duration_min = 70 where name = 'F5C試験カット';"
check "M6 休止中に LINE の受信が届いた（Webhook が ON のまま）" "new events = 1 (Q1 only), succeeded" "$BETWEEN" "$MID
insert into private.processed_events (event_id, status, reply_outcome, reply_attempted_at, event_timestamp) values ('F5C00000000000000000000002', 'succeeded', 'sent', now(), now());"
check "M7 既存のメニューを編集" "existing menus unchanged (fingerprint of non-test rows = before)" "$BETWEEN" "$MID
update public.menus set price_yen = price_yen + 1 where id = (select min(id) from public.menus);"
check "M8 PARAMS の貼り忘れ" "params pasted from 01_before,existing faq unchanged (fingerprint of non-test rows = before),existing menus unchanged (fingerprint of non-test rows = before),new events = 1 (Q1 only), succeeded" "$BETWEEN_RAW" "$MID"
check "M9 試験データがまだない（1 回目を行っていない）" "test menu: 1 row, active, 4400 yen, revision 1, approved at revision 1,test faq: 1 row, active, answer has 4,400円, revision 1, approved with 1 linked menu,new events = 1 (Q1 only), succeeded" "$BETWEEN" ""

echo "結果：$pass 合格・$fail 不合格"
[[ $fail -eq 0 ]]
