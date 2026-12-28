#!/usr/bin/env node
// =============================================================================
// 一時トンネル（cloudflared の Quick Tunnel）を、上限の時間つきで開き、必ず閉じる（F5-C の実機試験用）。
//   - 上限：--max-seconds（60〜1800 秒＝30 分以内。必須）。過ぎたら停止する（guard:deadline）。
//   - 途中で止める：--stop-file のファイルを touch する（開始より新しい更新時刻で停止。guard:stop-request）。Ctrl+C でも停止する。
//   - 開く前の確認：127.0.0.1:3000 のサーバーが応答する（/api/health が 200）、cloudflared が他に動いていない。
//   - 停止：cloudflared に SIGTERM → 5 秒待って残れば SIGKILL → 残っていないことを確かめて guard end。
//   - 二重の安全：このスクリプトとは別のプロセス（独立した見張り役。/bin/sh、新しいセッション）が、期限＋15 秒で
//     cloudflared を止める（このスクリプトが SIGKILL・異常終了・端末を閉じた場合の備え）。壁時計で判定するため、
//     スリープから復帰した直後にも期限を過ぎていれば止める。名前が cloudflared のプロセスの PID だけを止める。
//   - スリープの抑止：caffeinate -i -s -w <このスクリプトの PID>（電源接続時。蓋を閉じた場合は抑止できない）。
//   - このスクリプトが終了するとき（例外を含む）は cloudflared に SIGTERM を送る。
//   - 表示：公開 URL（LINE の Webhook と管理画面に使う。記録・共有しない）と、状態・残り時間・エラーの件数だけ。
//     cloudflared のログの本文は表示しない。
// 使い方（承認後のみ。外部に公開する）：
//   node scripts/f5c/tunnel-guard.mjs --max-seconds 1800 --stop-file <一時フォルダ>/f5c-tunnel.stop
// 確認だけ（何も起動しない）：
//   node scripts/f5c/tunnel-guard.mjs --max-seconds 1800 --stop-file <path> --check-args
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const MAX_SECONDS_LIMIT = 1800;
export const MIN_SECONDS = 60;
export const PORT = 3000;
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
/** 独立した見張り役の猶予（秒）。本体が期限で止められなかった場合だけ働く */
export const WATCHDOG_GRACE_SECONDS = 15;
/**
 * 独立した見張り役（/bin/sh）。引数：$1 PID、$2 期限（UNIX 秒）、$3 プロセス名の末尾、$4 確認の間隔（秒）。
 * 対象が終われば自分も終わる。期限を過ぎたら、名前を確かめてから SIGTERM → 5 秒後に残っていれば SIGKILL。
 */
export const WATCHDOG_SH = [
  'pid=$1; deadline=$2; name=$3; interval=$4',
  'while kill -0 "$pid" 2>/dev/null; do',
  '  if [ "$(date +%s)" -ge "$deadline" ]; then',
  '    comm=$(ps -p "$pid" -o comm= 2>/dev/null)',
  '    case "$comm" in *"$name") kill -TERM "$pid" 2>/dev/null; sleep 5; kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null;; esac',
  '    exit 0',
  '  fi',
  '  sleep "$interval"',
  'done',
].join("\n");

export class GuardError extends Error {}

/** 引数の確認。上限は 60〜1800 秒の整数だけを受け付ける */
export function parseGuardArgs(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { "max-seconds": { type: "string" }, "stop-file": { type: "string" }, "check-args": { type: "boolean" } },
      strict: true,
    }));
  } catch {
    throw new GuardError("不明な引数があります（--max-seconds・--stop-file・--check-args だけ）");
  }
  const raw = values["max-seconds"];
  if (raw === undefined) throw new GuardError("--max-seconds（60〜1800）を指定してください");
  if (!/^[0-9]+$/.test(raw)) throw new GuardError("--max-seconds は整数の秒数にしてください");
  const maxSeconds = Number(raw);
  if (maxSeconds < MIN_SECONDS || maxSeconds > MAX_SECONDS_LIMIT) throw new GuardError(`--max-seconds は ${MIN_SECONDS}〜${MAX_SECONDS_LIMIT} 秒にしてください（30 分以内）`);
  const stopFile = values["stop-file"];
  if (!stopFile || !path.isAbsolute(stopFile)) throw new GuardError("--stop-file に絶対パスを指定してください");
  return { maxSeconds, stopFile, checkOnly: Boolean(values["check-args"]) };
}

const fmtTime = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour12: false });

/**
 * 監視の本体。deps は試験で差し替える（spawn・時計・待ち・ファイルの更新時刻・プロセスの確認・サーバーの確認・表示）
 * @returns 停止の理由（deadline / stop-request / child-exit / signal）
 */
export async function runGuard(opts, deps) {
  const { out } = deps;
  if (!(await deps.serverReady())) throw new GuardError(`127.0.0.1:${PORT} のサーバーが応答しません（/api/health が 200 でない）`);
  if (deps.cloudflaredRunning()) throw new GuardError("cloudflared がすでに動いています（他の試験のトンネルがないか確認してください）");

  const started = deps.now();
  const deadline = started + opts.maxSeconds * 1000;
  const child = deps.spawn();
  out(`guard:start pid=${child.pid} 上限 ${opts.maxSeconds} 秒（期限 ${fmtTime(deadline)}）`);
  const watchdogPid = deps.startWatchdog(child.pid, Math.floor(deadline / 1000) + WATCHDOG_GRACE_SECONDS);
  out(`guard:watchdog pid=${watchdogPid}（期限＋${WATCHDOG_GRACE_SECONDS} 秒で独立に停止）`);
  const awakePid = deps.keepAwake();
  out(`guard:caffeinate ${awakePid ? `pid=${awakePid}` : "起動できず（スリープに注意）"}`);

  let url = null;
  let errorLines = 0;
  let exited = null;
  child.onLine((line) => {
    if (!url) {
      const m = URL_RE.exec(line);
      if (m) {
        url = m[0];
        out(`guard:url ${url}`);
      }
    }
    if (/\bERR\b/.test(line)) errorLines += 1;
  });
  child.onExit((code) => {
    exited = code ?? "signal";
  });
  let signalled = false;
  const unhook = deps.onSignal(() => {
    signalled = true;
  });

  let reason;
  let lastNotice = Infinity;
  for (;;) {
    await deps.sleep(1000);
    const now = deps.now();
    if (exited !== null) reason = "child-exit";
    else if (signalled) reason = "signal";
    else if (now >= deadline) reason = "deadline";
    else if ((deps.fileMtime(opts.stopFile) ?? 0) > started) reason = "stop-request";
    if (reason) break;
    const left = Math.ceil((deadline - now) / 60000);
    if (left < lastNotice && (left % 5 === 0 || left <= 2)) {
      out(`guard:remaining ${left} 分（cloudflared のエラーの行 ${errorLines}）`);
      lastNotice = left;
    }
  }
  out(`guard:${reason}${reason === "child-exit" ? ` code=${exited}` : ""}`);
  if (exited === null) {
    child.kill("SIGTERM");
    for (let i = 0; i < 5 && exited === null; i += 1) await deps.sleep(1000);
    if (exited === null) {
      child.kill("SIGKILL");
      await deps.sleep(1000);
      out("guard:sigkill");
    }
  }
  unhook();
  const remaining = deps.cloudflaredRunning();
  out(`guard end（url ${url ? "取得済み" : "未取得"}、エラーの行 ${errorLines}、cloudflared の残り ${remaining ? "あり（要確認）" : "なし"}）`);
  out("確認：pgrep -lx cloudflared（何も出なければ停止済み）。見張り役は cloudflared の停止から 5 秒以内に終わる：pgrep -f f5c-tunnel-watchdog");
  return { reason, url: url !== null, errorLines, remaining };
}

function realDeps() {
  return {
    out: (s) => process.stdout.write(`${s}\n`),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fileMtime: (p) => {
      try {
        return fs.statSync(p).mtimeMs;
      } catch {
        return null;
      }
    },
    cloudflaredRunning: () => spawnSync("pgrep", ["-x", "cloudflared"], { stdio: "ignore" }).status === 0,
    serverReady: async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { redirect: "error", signal: AbortSignal.timeout(5000) });
        return r.status === 200;
      } catch {
        return false;
      }
    },
    onSignal: (fn) => {
      process.on("SIGINT", fn);
      process.on("SIGTERM", fn);
      process.on("SIGHUP", fn);
      return () => {
        process.off("SIGINT", fn);
        process.off("SIGTERM", fn);
        process.off("SIGHUP", fn);
      };
    },
    startWatchdog: (pid, deadlineEpoch) => {
      const w = nodeSpawn("/bin/sh", ["-c", WATCHDOG_SH, "f5c-tunnel-watchdog", String(pid), String(deadlineEpoch), "cloudflared", "5"], {
        detached: true,
        stdio: "ignore",
      });
      w.unref();
      return w.pid;
    },
    keepAwake: () => {
      try {
        const k = nodeSpawn("caffeinate", ["-i", "-s", "-w", String(process.pid)], { detached: true, stdio: "ignore" });
        k.on("error", () => {});
        k.unref();
        return k.pid ?? null;
      } catch {
        return null;
      }
    },
    spawn: () => {
      const c = nodeSpawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
      // このスクリプトが終了するとき（例外を含む）は cloudflared も止める（SIGKILL された場合は見張り役が止める）
      process.on("exit", () => {
        if (c.exitCode === null && c.signalCode === null) c.kill("SIGTERM");
      });
      let buf = "";
      const listeners = [];
      const feed = (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) for (const f of listeners) f(l);
      };
      c.stdout.on("data", feed);
      c.stderr.on("data", feed);
      return {
        pid: c.pid,
        onLine: (f) => listeners.push(f),
        onExit: (f) => c.on("exit", (code) => f(code)),
        kill: (sig) => c.kill(sig),
      };
    },
  };
}

async function main() {
  const opts = parseGuardArgs(process.argv.slice(2));
  if (opts.checkOnly) {
    process.stdout.write(`引数：OK（上限 ${opts.maxSeconds} 秒＝${Math.floor(opts.maxSeconds / 60)} 分${opts.maxSeconds % 60 ? `${opts.maxSeconds % 60} 秒` : ""}、停止の合図のファイル ${path.basename(opts.stopFile)}）。何も起動していません\n`);
    return 0;
  }
  const r = await runGuard(opts, realDeps());
  return r.remaining ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      process.stdout.write(`停止：${e instanceof GuardError ? e.message : `想定外のエラー（${e?.name ?? "Error"}）`}\n`);
      process.exit(2);
    },
  );
}
