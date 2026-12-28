#!/bin/zsh
# 試験用 DB を新しい名前で作り、マイグレーション適用直後の状態（$PGF5_WORK/<BASE>.dump）から試験を実行する。
# ローカルのソケット（$PGF5_WORK/sock）のみ。DB の削除はしない。
# 使い方: PGF5_WORK=<作業フォルダ> reset.sh <DB名> <SQL ファイル名（拡張子なし）>...
D=${0:A:h}; W=${PGF5_WORK:?PGF5_WORK を指定してください}; PG=${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}; S=(-h $W/sock -p 55432 -U postgres)
DB=$1; shift
$PG/createdb $S $DB && $PG/pg_restore $S -d $DB $W/${BASE:-f5-base}.dump || exit 1
for f in "$@"; do
  $PG/psql $S -X -v ON_ERROR_STOP=1 -q -d $DB -f $D/$f.sql > $W/run-$DB-$f.log 2>&1 || { echo "$f failed"; tail -3 $W/run-$DB-$f.log; exit 1; }
done
