#!/bin/zsh
# 並行処理・通知の試験（ローカルのソケットのみ）。結果は t.results に記録する。
# 使い方: PGF5_WORK=<作業フォルダ> 40_concurrency.sh <DB名>（10_harness・20_fixture・30_sql_tests の後に実行）
W=${PGF5_WORK:?PGF5_WORK を指定してください}; DB=$1
PSQL=(${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}/psql -h $W/sock -p 55432 -U postgres -X -q -At -d $DB)
A="'00000000-0000-4000-8000-00000000a001'"
q() { $PSQL -c "$1"; }
# rec 名前 実際 期待
# psql の変数（:'n'）は -c では展開されないため、SQL は標準入力から渡す
rec() { $PSQL -v n="$1" -v g="$2" -v w="$3" <<< "select t.eq(:'n', :'g', :'w');" > /dev/null; }
okif() { $PSQL -v n="$1" -v d="$3" <<< "select t.ok(:'n', $2, :'d');" > /dev/null; }
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
asadmin() { q "select t.q('authenticated', $A, \$x\$$1\$x\$)"; }
asbot() { q "select t.q('service_role', null, \$x\$$1\$x\$)"; }

# 7a 編集中（未確定）に古い版で承認 → 編集の確定まで待ち、版の食い違いで拒否
( q "begin; select t.q('authenticated', $A, \$x\$with u as (update public.faq set answer = '【架空】提携駐車場があります。' where id = 3 returning 1) select count(*) from u\$x\$); select pg_sleep(2); commit;" > $W/c7a1.log ) &
sleep 0.5; t0=$(now); r=$(asadmin "select public.admin_approve('faq', 3, 1, repeat('3',64), '{}')"); t1=$(now); wait
rec "7a edit session ok" "$(head -1 $W/c7a1.log)" "ok:1"
rec "7a approve vs pending edit" "$r" "err:40001"
okif "7a approve waited for edit" "$t1 - $t0 > 1.0" "$t0-$t1"

# 7b 承認中（未確定）に編集 → 承認の確定まで待つ。確定後に版が上がり、Bot はその承認を使わない
( q "begin; select t.q('authenticated', $A, \$x\$select public.admin_approve('faq', 3, 2, repeat('3',64), '{}')\$x\$); select pg_sleep(2); commit;" > $W/c7b1.log ) &
sleep 0.5; t0=$(now); r=$(asadmin "with u as (update public.faq set answer = '【架空】提携駐車場（2 台）があります。' where id = 3 returning revision) select revision from u"); t1=$(now); wait
okif "7b approve committed" "'$(head -1 $W/c7b1.log)' ~ '^ok:[0-9]+\$'" "$(head -1 $W/c7b1.log)"
rec "7b edit after approve -> rev 3" "$r" "ok:3"
okif "7b edit waited for approve" "$t1 - $t0 > 1.0" "$t0-$t1"
rec "7b faq3 approval not served" "$(asbot "select count(*) from public.bot_list_approvals() where sha256 = repeat('3',64)")" "ok:0"

# 7c 同じ対象・同じ版の承認を同時に 2 件 → 有効な承認は 1 件だけ
for i in 1 2; do ( asadmin "select public.admin_approve('faq', 3, 3, repeat('3',64), '{}')" > $W/c7c$i.log ) & done; wait
rec "7c both calls ok" "$(cat $W/c7c1.log $W/c7c2.log | grep -c '^ok:')" "2"
rec "7c one active" "$(q "select count(*) from private.content_approvals where kind='faq' and target_id=3 and revoked_at is null")" "1"

# 7d メニューの料金の変更（未確定）中に、そのメニューを関連付けて FAQ を承認 → 確定後はメニューの承認が外れる
asadmin "select public.admin_approve('menu', 3, 1, repeat('9',64), '{}')" > /dev/null
( q "begin; select t.q('authenticated', $A, \$x\$with u as (update public.menus set price_yen = 7700 where id = 3 returning 1) select count(*) from u\$x\$); select pg_sleep(2); commit;" > $W/c7d1.log ) &
sleep 0.5; r=$(asadmin "select public.admin_approve('faq', 4, 1, repeat('8',64), array[repeat('9',64)])"); wait
rec "7d menu edit session ok" "$(head -1 $W/c7d1.log)" "ok:1"
okif "7d faq approve during menu edit (not blocked)" "'$r' like 'ok:%'" "$r"
rec "7d menu approval hidden after commit" "$(asbot "select count(*) from public.bot_list_approvals() where sha256 = repeat('9',64)")" "ok:0"

# 8 通知の枠：20 本同時 → 1 本だけ
q "select public.record_handoff('01JBBBBBBBBBBBBBBBBBBBBBB2', 'unavailable')" > /dev/null
for i in {1..20}; do ( asbot "select r_token from public.notify_try_acquire()" > $W/c8_$i.log ) & done; wait
rec "8 twenty parallel -> one token" "$(cat $W/c8_*.log | grep -cvE '^ok:<null>$')" "1"
rec "8 one notification row" "$(q "select count(*) from private.owner_notifications")" "1"
TOKEN=$(cat $W/c8_*.log | grep -vE '^ok:<null>$' | sed 's/^ok://')

# 9 結果不明 → 通知済みにしない・1 時間は次を出さない・結果の記録は 1 回だけ
rec "9 finish unknown" "$(asbot "select public.notify_finish('$TOKEN', 'unknown', null)")" "ok:true"
rec "9 finish twice" "$(asbot "select public.notify_finish('$TOKEN', 'sent', 200)")" "ok:false"
rec "9 unknown -> not notified" "$(q "select count(*) from private.handoffs where notified_at is not null")" "0"
rec "9 result stays unknown" "$(q "select result from private.owner_notifications where token = '$TOKEN'")" "unknown"
rec "9 within 1h -> none" "$(asbot "select r_token from public.notify_try_acquire()")" "ok:<null>"

# 8b 枠を得た処理が未確定の間、別の処理は待つ。先がロールバックなら後が枠を得る
q "update private.owner_notifications set attempted_at = attempted_at - interval '2 hours'" > /dev/null
( q "begin; select t.q('service_role', null, \$x\$select r_token from public.notify_try_acquire()\$x\$); select pg_sleep(2); rollback;" > $W/c8b1.log ) &
sleep 0.5; t0=$(now); r=$(asbot "select r_open_count from public.notify_try_acquire()"); t1=$(now); wait
okif "8b first got token (then rolled back)" "'$(head -1 $W/c8b1.log)' ~ '^ok:[0-9a-f-]{36}\$'" "$(head -1 $W/c8b1.log)"
rec "8b second waited and acquired, open=2" "$r" "ok:2"
okif "8b second waited" "$t1 - $t0 > 1.0" "$t0-$t1"
# 8c 先が確定なら、後は（1 時間以内のため）枠を得ない
q "update private.owner_notifications set attempted_at = attempted_at - interval '2 hours'" > /dev/null
( q "begin; select t.q('service_role', null, \$x\$select r_token from public.notify_try_acquire()\$x\$); select pg_sleep(2); commit;" > $W/c8c1.log ) &
sleep 0.5; r=$(asbot "select r_token from public.notify_try_acquire()"); wait
okif "8c first acquired" "'$(head -1 $W/c8c1.log)' ~ '^ok:[0-9a-f-]{36}\$'" "$(head -1 $W/c8c1.log)"
rec "8c second -> none" "$r" "ok:<null>"

# 9 枠を得た後に停止（pending のまま）→ 1 時間は次を出さない・通知済みにしない。1 時間後は再び通知
rec "9 pending blocks" "$(asbot "select r_token from public.notify_try_acquire()")" "ok:<null>"
rec "9 pending -> not notified" "$(q "select count(*) from private.handoffs where notified_at is not null")" "0"
q "update private.owner_notifications set attempted_at = attempted_at - interval '2 hours'" > /dev/null
T2=$(q "select r_token from public.notify_try_acquire()")
okif "9 after 1h acquire again" "'$T2' ~ '^[0-9a-f-]{36}\$'" "$T2"
q "select public.record_handoff('01JCCCCCCCCCCCCCCCCCCCCCC3', 'staff')" > /dev/null
rec "9 finish sent" "$(asbot "select public.notify_finish('$T2', 'sent', 200)")" "ok:true"
rec "9 sent marks only earlier handoffs" "$(q "select string_agg(event_id || '=' || (notified_at is not null)::text, ',' order by event_id) from private.handoffs")" "01JAAAAAAAAAAAAAAAAAAAAAA1=true,01JBBBBBBBBBBBBBBBBBBBBBB2=true,01JCCCCCCCCCCCCCCCCCCCCCC3=false"
rec "9 crashed attempts stay pending" "$(q "select count(*) from private.owner_notifications where result = 'pending'")" "2"
for res in rejected not_sent; do
  q "update private.owner_notifications set attempted_at = attempted_at - interval '2 hours'" > /dev/null
  T3=$(q "select r_token from public.notify_try_acquire()")
  rec "9 $res finish" "$(asbot "select public.notify_finish('$T3', '$res', null)")" "ok:true"
  rec "9 $res -> C3 still unnotified" "$(q "select (notified_at is null)::text from private.handoffs where event_id = '01JCCCCCCCCCCCCCCCCCCCCCC3'")" "true"
done
rec "9 admin set done" "$(asadmin "select public.admin_set_handoff_status(1, 'done')")" "ok:true"
rec "9 done expires ~30d" "$(q "select (expires_at between now() + interval '29 days' and now() + interval '31 days')::text from private.handoffs where id = 1")" "true"
rec "9 done not counted as open" "$(q "select count(*) from private.handoffs where status = 'open'")" "2"
