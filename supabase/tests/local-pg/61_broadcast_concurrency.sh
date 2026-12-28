#!/bin/zsh
# STEP4 FR-04：一斉配信の並行処理の試験（ローカルのソケットのみ）。結果は t.results に記録する。
# 使い方: PGF5_WORK=<作業フォルダ> 61_broadcast_concurrency.sh <DB名（step4_ で始まる）>
#   前提：00_supabase_stub・マイグレーション 5 本（または 6 本）・10_harness・20_fixture だけを入れた、新しい試験用 DB（60 とは別）。
# 方針：試験データの準備（postgres での読み取り）と、判定（管理者の関数の結果を t.results に記録）を分ける。
#       表の状態を直接書き換えない。psql・SQL・コマンド置換・バックグラウンド処理の失敗はすべて検知する。
# 終了コード：0＝予定した結果がすべて記録され、不合格 0 件。1＝それ以外（安全確認の失敗・途中の失敗を含む）。
W=${PGF5_WORK:?PGF5_WORK を指定してください}; DB=${1:?DB 名を指定してください}
W=${W:A}
PSQL=(${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}/psql -h $W/sock -p 55432 -U postgres -X -q -At -v ON_ERROR_STOP=1 -d $DB)
A="'00000000-0000-4000-8000-00000000a001'"
REC_N=0

die() { print -u2 "停止: $1"; exit 1; }
# psql の実行。失敗したら（呼び出し元がコマンド置換でも）終了コード 1 を返す。呼び出し側は必ず `|| die` で受ける
q() {
  typeset out
  out=$($PSQL -c "$1" 2>&1) || { print -u2 "psql の失敗（$2）"; return 1; }
  print -r -- "$out"
}
asadmin() { q "select t.q('authenticated', $A, \$x\$$1\$x\$)" "$2"; }
# 判定の記録（件数を数え、最後に記録された件数と照合する）
rec() { REC_N=$((REC_N + 1)); $PSQL -v n="$1" -v g="$2" -v w="$3" <<< "select t.eq(:'n', :'g', :'w');" > /dev/null 2>&1 || die "記録の失敗（$1）"; }
okif() { REC_N=$((REC_N + 1)); $PSQL -v n="$1" -v d="$3" <<< "select t.ok(:'n', $2, :'d');" > /dev/null 2>&1 || die "記録の失敗（$1）"; }
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
H=$(printf 'a%.0s' {1..64})

# ---- 0. 隔離した試験専用 DB であることの確認（確認の SQL の失敗を含め、どれかが違えば試験を始めずに止める） ----
[[ $DB == step4_* ]] || die "DB 名が step4_ で始まらない"
[[ -S $W/sock/.s.PGSQL.55432 ]] || die "作業フォルダの中のソケットがない"
v=$(q "show listen_addresses" safety1) || die "安全確認の SQL の失敗（listen_addresses）"
[[ -z $v ]] || die "TCP で待ち受けている"
v=$(q "show data_directory" safety2) || die "安全確認の SQL の失敗（data_directory）"
[[ ${v:A} == $W/* ]] || die "データが作業フォルダの外にある"
v=$(q "select to_regclass('t.results') is not null and to_regclass('private.broadcasts') is not null" safety3) || die "安全確認の SQL の失敗（表）"
[[ $v == t ]] || die "試験用の表、または配信の表がない"
v=$(q "select count(*) from private.broadcasts" safety4) || die "安全確認の SQL の失敗（件数）"
[[ $v == 0 ]] || die "新しい DB ではない（配信の記録がある）"
v=$(q "select count(*) from t.results where name ~ '^C[0-9] '" safety5) || die "安全確認の SQL の失敗（結果）"
[[ $v == 0 ]] || die "この試験の結果がすでにある"

# バックグラウンドの処理：番号を記録し、1 つずつ wait して失敗を数える（失敗があれば不合格）
typeset -a PIDS
bg_wait() { typeset p f=0; for p in $PIDS; do wait $p || f=$((f + 1)); done; rec "$1 background failures" "$f" "0"; PIDS=(); }
# 準備：retry key を postgres で読む（読み取りだけ）
key_of() { q "select retry_key from private.broadcasts where id = $1" "key $1"; }
# 判定：管理者の関数で結果を記録し、true であること
finish_ok() {
  typeset k r
  k=$(key_of $2) || die "retry key の読み取りの失敗（$1）"
  r=$(asadmin "select public.admin_broadcast_finish($2, '$k', 'sent', 200)" "finish $2") || die "結果の記録の呼び出しの失敗（$1）"
  rec "$1 finish recorded" "$r" "ok:true"
}
# 判定：結果のファイルが N 個そろい、すべて 1 行で、成功が 1 件・残りが期待した拒否であること
judge() {
  typeset name=$1 prefix=$2 n=$3 rejects=$4 f c=0 ok=0 rej=0
  typeset -a lines
  for f in $W/$prefix-*.log(N); do
    lines=("${(@f)$(<$f)}")
    (( ${#lines} == 1 )) || continue
    c=$((c + 1))
    [[ ${lines[1]} == ok:ok ]] && ok=$((ok + 1))
    [[ ${lines[1]} =~ "^ok:($rejects)\$" ]] && rej=$((rej + 1))
  done
  rec "$name results collected" "$c" "$n"
  rec "$name one ok" "$ok" "1"
  rec "$name rejected ($rejects)" "$rej" "$((n - 1))"
}

# ---- C1 同じ配信の送信の開始を同時に 20 回（ボタンの連打）→ 開始できるのは 1 回だけ ----
r=$(asadmin "select public.admin_broadcast_create('【架空】C1', 'test', 2, '$H')" c1) || die "C1 の準備の失敗"
rec "C1 create" "$r" "ok:1"
for i in {1..20}; do asadmin "select r_result from public.admin_broadcast_begin(1, 2, '$H', 200, 0)" "c1-$i" > $W/cb1-$i.log & PIDS+=$!; done
bg_wait C1
judge C1 cb1 20 "not_draft"
r=$(q "select status from private.broadcasts where id = 1" c1s) || die "C1 の状態の読み取りの失敗"
rec "C1 status sending" "$r" "sending"
finish_ok C1 1

# ---- C2 別々の配信 2 件の開始を同時に（各 10 回・計 20 回）→ 開始できるのは全体で 1 件だけ ----
r=$(asadmin "select public.admin_broadcast_create('【架空】C2a', 'test', 2, '$H')" c2a) || die "C2 の準備の失敗"
rec "C2 create a" "$r" "ok:2"
r=$(asadmin "select public.admin_broadcast_create('【架空】C2b', 'test', 2, '$H')" c2b) || die "C2 の準備の失敗"
rec "C2 create b" "$r" "ok:3"
for i in {1..10}; do
  asadmin "select r_result from public.admin_broadcast_begin(2, 2, '$H', 200, 0)" "c2a-$i" > $W/cb2-a$i.log & PIDS+=$!
  asadmin "select r_result from public.admin_broadcast_begin(3, 2, '$H', 200, 0)" "c2b-$i" > $W/cb2-b$i.log & PIDS+=$!
done
bg_wait C2
judge C2 cb2 20 "busy|not_draft"
r=$(q "select count(*) filter (where status = 'sending') || '|' || count(*) filter (where status = 'draft') from private.broadcasts where id in (2,3)" c2s) || die "C2 の状態の読み取りの失敗"
rec "C2 one sending one draft" "$r" "1|1"
C2ID=$(q "select id from private.broadcasts where id in (2,3) and status = 'sending'" c2id) || die "C2 の ID の読み取りの失敗"
finish_ok C2 $C2ID
# 残った下書きは、送信中・結果不明ではないため以降の試験を止めない（書き換えずにそのまま残す）

# ---- C3 送信の開始（未確定）中に、同じ配信の開始 → 確定まで待ち、not_draft ----
r=$(asadmin "select public.admin_broadcast_create('【架空】C3', 'test', 2, '$H')" c3) || die "C3 の準備の失敗"
rec "C3 create" "$r" "ok:4"
$PSQL -c "begin; select t.q('authenticated', $A, \$x\$select r_result from public.admin_broadcast_begin(4, 2, '$H', 200, 0)\$x\$); select pg_sleep(2); commit;" > $W/cb3a.log 2>&1 & PIDS+=$!
sleep 0.5; t0=$(now)
r=$(asadmin "select r_result from public.admin_broadcast_begin(4, 2, '$H', 200, 0)" c3b) || die "C3 の 2 回目の呼び出しの失敗"
t1=$(now)
bg_wait C3
rec "C3 first ok" "$(head -1 $W/cb3a.log)" "ok:ok"
rec "C3 second not_draft" "$r" "ok:not_draft"
okif "C3 second waited" "$t1 - $t0 > 1.0" "$t0-$t1"
finish_ok C3 4

# ---- C4 送信の開始がロールバックされた場合 → 下書きのまま。後から 1 回だけ開始できる ----
r=$(asadmin "select public.admin_broadcast_create('【架空】C4', 'test', 2, '$H')" c4) || die "C4 の準備の失敗"
rec "C4 create" "$r" "ok:5"
q "begin; select t.q('authenticated', $A, \$x\$select r_result from public.admin_broadcast_begin(5, 2, '$H', 200, 0)\$x\$); rollback;" c4rb > /dev/null || die "C4 のロールバックの試験の失敗"
r=$(q "select status from private.broadcasts where id = 5" c4s) || die "C4 の状態の読み取りの失敗"
rec "C4 draft after rollback" "$r" "draft"
r=$(asadmin "select r_result from public.admin_broadcast_begin(5, 2, '$H', 200, 0)" c4b) || die "C4 の開始の失敗"
rec "C4 begin after rollback" "$r" "ok:ok"
r=$(asadmin "select r_result from public.admin_broadcast_begin(5, 2, '$H', 200, 0)" c4c) || die "C4 の 2 回目の開始の失敗"
rec "C4 begin again not_draft" "$r" "ok:not_draft"
finish_ok C4 5

# ---- 最終の判定：予定した結果がすべて記録され、不合格 0 件 ----
v=$(q "select count(*) || '|' || count(*) filter (where not ok) from t.results where name ~ '^C[0-9] '" final) || die "最終の集計の失敗"
print "C: recorded=${v%%|*} planned=$REC_N failed=${v##*|}"
[[ ${v%%|*} == $REC_N ]] || die "記録された件数が予定と違う"
[[ ${v##*|} == 0 ]] || die "不合格がある"
exit 0
