/**
 * トンネルの自動停止（scripts/f5c/tunnel-guard.mjs）の回帰テスト。cloudflared は起動しない（模擬の子プロセスと時計）。
 */
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { GuardError, WATCHDOG_GRACE_SECONDS, WATCHDOG_SH, parseGuardArgs, runGuard } from "../../scripts/f5c/tunnel-guard.mjs";

const STOP = "/tmp/f5c-test.stop";

function fakeDeps(o: { exitAt?: number; stopAt?: number; signalAt?: number; ignoreTerm?: boolean; server?: boolean; already?: boolean } = {}) {
  let t = 1_000_000;
  const start = t;
  const lines: string[] = [];
  const kills: string[] = [];
  let lineFn: (l: string) => void = () => {};
  let exitFn: (c: number | null) => void = () => {};
  let sigFn: () => void = () => {};
  let alive = false;
  const watchdog: number[][] = [];
  const deps = {
    startWatchdog: (pid: number, deadlineEpoch: number) => {
      watchdog.push([pid, deadlineEpoch]);
      return 5151;
    },
    keepAwake: () => 6161,
    out: (s: string) => lines.push(s),
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
      const sec = (t - start) / 1000;
      if (o.exitAt !== undefined && sec === o.exitAt && alive) {
        alive = false;
        exitFn(1);
      }
      if (o.signalAt !== undefined && sec === o.signalAt) sigFn();
    },
    fileMtime: () => (o.stopAt !== undefined && (t - start) / 1000 >= o.stopAt ? start + o.stopAt * 1000 : start - 5000),
    cloudflaredRunning: () => (o.already ? true : alive),
    serverReady: async () => o.server ?? true,
    onSignal: (fn: () => void) => {
      sigFn = fn;
      return () => {};
    },
    spawn: () => {
      alive = true;
      queueMicrotask(() => {
        lineFn("INF Requesting new quick Tunnel on trycloudflare.com...");
        lineFn("INF |  https://fake-host-for-guard-test.trycloudflare.com  |");
        lineFn("2026-12-24T00:00:00Z ERR some connection error");
      });
      return {
        pid: 4242,
        onLine: (f: (l: string) => void) => (lineFn = f),
        onExit: (f: (c: number | null) => void) => (exitFn = f),
        kill: (sig: string) => {
          kills.push(sig);
          if (sig === "SIGKILL" || !o.ignoreTerm) {
            alive = false;
            exitFn(null);
          }
        },
      };
    },
  };
  return { deps, lines, kills, watchdog, start, elapsed: () => (t - start) / 1000 };
}

describe("tunnel-guard：引数", () => {
  it("60〜1800 秒の整数だけを受け付ける", () => {
    expect(parseGuardArgs(["--max-seconds", "1800", "--stop-file", STOP])).toEqual({ maxSeconds: 1800, stopFile: STOP, checkOnly: false });
    expect(parseGuardArgs(["--max-seconds", "60", "--stop-file", STOP, "--check-args"]).checkOnly).toBe(true);
    for (const bad of ["1801", "59", "0", "-5", "abc", "900.5", "1e3", ""]) {
      expect(() => parseGuardArgs(["--max-seconds", bad, "--stop-file", STOP])).toThrow(GuardError);
    }
    expect(() => parseGuardArgs(["--stop-file", STOP])).toThrow(/max-seconds/);
    expect(() => parseGuardArgs(["--max-seconds", "600"])).toThrow(/stop-file/);
    expect(() => parseGuardArgs(["--max-seconds", "600", "--stop-file", "relative.stop"])).toThrow(/絶対パス/);
    expect(() => parseGuardArgs(["--max-seconds", "600", "--stop-file", STOP, "--url", "x"])).toThrow(/不明な引数/);
  });
});

describe("tunnel-guard：停止", () => {
  it("上限の時間で止める（SIGTERM、残りなし）", async () => {
    const f = fakeDeps();
    const r = await runGuard({ maxSeconds: 600, stopFile: STOP }, f.deps);
    expect(r).toEqual({ reason: "deadline", url: true, errorLines: 1, remaining: false });
    expect(f.elapsed()).toBeGreaterThanOrEqual(600);
    expect(f.elapsed()).toBeLessThan(610);
    expect(f.kills).toEqual(["SIGTERM"]);
    expect(f.lines.some((l) => l.startsWith("guard:url https://fake-host-for-guard-test.trycloudflare.com"))).toBe(true);
    expect(f.lines.join("\n")).not.toContain("connection error"); // cloudflared のログの本文は出さない
    expect(f.lines.some((l) => l.startsWith("guard end"))).toBe(true);
    // 独立した見張り役：cloudflared の PID と、期限＋猶予（UNIX 秒）
    expect(f.watchdog).toEqual([[4242, Math.floor((f.start + 600_000) / 1000) + WATCHDOG_GRACE_SECONDS]]);
    expect(f.lines.some((l) => l.startsWith("guard:caffeinate pid=6161"))).toBe(true);
  });

  it("停止の合図のファイルで止める", async () => {
    const f = fakeDeps({ stopAt: 120 });
    const r = await runGuard({ maxSeconds: 1800, stopFile: STOP }, f.deps);
    expect(r.reason).toBe("stop-request");
    expect(f.elapsed()).toBeLessThan(130);
  });

  it("Ctrl+C（シグナル）で止める", async () => {
    const f = fakeDeps({ signalAt: 30 });
    expect((await runGuard({ maxSeconds: 1800, stopFile: STOP }, f.deps)).reason).toBe("signal");
  });

  it("cloudflared が先に終了した場合は、そのまま終える（kill しない）", async () => {
    const f = fakeDeps({ exitAt: 45 });
    const r = await runGuard({ maxSeconds: 1800, stopFile: STOP }, f.deps);
    expect(r.reason).toBe("child-exit");
    expect(f.kills).toEqual([]);
  });

  it("SIGTERM で終わらなければ SIGKILL", async () => {
    const f = fakeDeps({ ignoreTerm: true });
    const r = await runGuard({ maxSeconds: 60, stopFile: STOP }, f.deps);
    expect(f.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(r.remaining).toBe(false);
  });

  it("開く前の確認：サーバーが応答しない・cloudflared が既にある → 起動しない", async () => {
    await expect(runGuard({ maxSeconds: 600, stopFile: STOP }, fakeDeps({ server: false }).deps)).rejects.toThrow(/応答しません/);
    await expect(runGuard({ maxSeconds: 600, stopFile: STOP }, fakeDeps({ already: true }).deps)).rejects.toThrow(/すでに動いています/);
  });
});

describe("tunnel-guard：独立した見張り役（実際のプロセスで確認。cloudflared の代わりに sleep）", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitExit = async (pid: number, ms: number) => {
    const end = Date.now() + ms;
    while (Date.now() < end && alive(pid)) await new Promise((r) => setTimeout(r, 200));
    return !alive(pid);
  };

  it("本体がいなくても、期限を過ぎたら対象を止めて自分も終わる", async () => {
    const target = spawn("sleep", ["60"], { stdio: "ignore" });
    const deadline = Math.floor(Date.now() / 1000) + 2;
    const w = spawn("/bin/sh", ["-c", WATCHDOG_SH, "f5c-tunnel-watchdog", String(target.pid), String(deadline), "sleep", "1"], { stdio: "ignore" });
    expect(await waitExit(target.pid!, 10_000)).toBe(true);
    expect(await waitExit(w.pid!, 10_000)).toBe(true);
  }, 20_000);

  it("名前が違うプロセスは止めない（PID の再利用への備え）", async () => {
    const target = spawn("sleep", ["4"], { stdio: "ignore" });
    const deadline = Math.floor(Date.now() / 1000) + 1;
    const w = spawn("/bin/sh", ["-c", WATCHDOG_SH, "f5c-tunnel-watchdog", String(target.pid), String(deadline), "cloudflared", "1"], { stdio: "ignore" });
    expect(await waitExit(w.pid!, 8_000)).toBe(true); // 期限で終わるが、sleep は止めない
    expect(alive(target.pid!)).toBe(true);
    target.kill("SIGTERM");
  }, 20_000);

  it("対象が先に終われば、見張り役もすぐ終わる", async () => {
    const target = spawn("sleep", ["1"], { stdio: "ignore" });
    const deadline = Math.floor(Date.now() / 1000) + 600;
    const w = spawn("/bin/sh", ["-c", WATCHDOG_SH, "f5c-tunnel-watchdog", String(target.pid), String(deadline), "sleep", "1"], { stdio: "ignore" });
    expect(await waitExit(w.pid!, 8_000)).toBe(true);
  }, 20_000);
});
