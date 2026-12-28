/**
 * ②-D4 C2 の新規テスト（処理層：claimEvents ＝応答の前、processClaimedEvents ＝応答の後）。模擬 Supabase・模擬 LINE のみ。
 * - 実時間で長くなる場合は、時間の区切りを縮めた FAST（1/10）を依存として渡す（C2 テスト設計 H4）。本番の値は N-T1 で固定する。
 * - 境界の値は、模擬の時計（TimeBudget に渡す時計）で確かめる（H3）。
 * ID は C2 テスト設計（c2-test-design.md）3 章に対応する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCatalogLoader } from "@/lib/answer/catalog-loader";
import { replyText } from "@/lib/line/reply";
import { RPC_TIMEOUT_MIN_MS, type RpcResult, callRpc } from "@/lib/supabase/rpc";
import {
  CLAIM_CONCURRENCY,
  MAX_REPLIES_PER_WEBHOOK,
  type ProcessDeps,
  type ReplyEventInput,
  claimEvents,
  processClaimedEvents,
} from "@/lib/webhook/process-reply-event";
import {
  BUDGET,
  C2_LIMITS,
  type C2Limits,
  CLAIM_LEASE_SECONDS,
  LEASE_SAFETY_MARGIN_MS,
  MIN_CALL_MS,
  TimeBudget,
  WEBHOOK_BUDGET_MS,
} from "@/lib/webhook/time-budget";
import { TEST_FAQS, approveAll } from "../../answer-fixtures";
import { processOne, runAll } from "../../c2-process-helpers";
import { FAKE_SECRET_KEY, FAKE_SUPABASE_URL, FakeSupabase, installFetchRouter } from "../../fake-supabase";
import { DUMMY_TOKEN, dummyEventId, logsOf, markSensitive, okResponse, sleep } from "../../helpers";

const config = { baseUrl: FAKE_SUPABASE_URL, secretKey: FAKE_SECRET_KEY };
/** 時間の区切りを 1/10 に縮めた値（実時間のテストを短くするため。本番の値ではない） */
const FAST: C2Limits = { syncTargetMs: 150, responseCapMs: 180, claimWaitDeadlineMs: 500, afterDeadlineMs: 2500 };

let db: FakeSupabase;
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];
let replyTimeouts: number[];

beforeEach(() => {
  db = new FakeSupabase();
  replyTimeouts = [];
  ({ lineFetch } = installFetchRouter(db, () => okResponse()));
});

type DepsOptions = { limits?: C2Limits; clock?: { t: number }; approved?: readonly unknown[] };
function deps({ limits = FAST, clock, approved = [] }: DepsOptions = {}): ProcessDeps {
  const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => callRpc(name, args, { config, timeoutMs });
  const now = clock ? () => clock.t : () => performance.now();
  const budget = new TimeBudget(limits.afterDeadlineMs, now);
  return {
    rpc,
    reply: (replyToken, text, timeoutMs) => {
      replyTimeouts.push(timeoutMs);
      return replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs });
    },
    budget,
    limits,
    monotonicNow: now,
    wallNow: () => Date.now(),
    catalog: createCatalogLoader({ rpc, budget, approvedEntries: approved }),
  };
}

function input(text = "ダミー本文", overrides: Partial<ReplyEventInput> = {}): ReplyEventInput {
  const id = dummyEventId();
  return {
    replyToken: markSensitive(`dummy-reply-token-${id}`),
    text: markSensitive(text === "ダミー本文" ? `${text}-${id}` : text),
    meta: { eventType: "message", messageType: "text", webhookEventId: id, isRedelivery: false },
    webhookEventId: id,
    timestamp: Date.now(),
    ...overrides,
  };
}
const row = (e: ReplyEventInput) => db.rows.get(e.webhookEventId as string);
const redelivered = (e: ReplyEventInput): ReplyEventInput => ({ ...e, meta: { ...e.meta, isRedelivery: true } });
/** 処理権の期限（35 秒）を過ぎた状態にする */
const expireLease = () => {
  db.offsetMs = CLAIM_LEASE_SECONDS * 1000 + 1000;
};

describe("3-1 claim の遅延成功と結果不明（処理層）", () => {
  it("C-3：claim が受信から claimWaitDeadline を過ぎても応答しない → 結果待ちのまま応答し、after で打ち切って回答しない", async () => {
    db.hook = (name) => (name === "claim_event" ? "hang" : undefined);
    const d = deps();
    const started = performance.now();
    const phase = await claimEvents([input()], d);
    expect(performance.now() - started).toBeLessThan(FAST.responseCapMs + 100);
    expect(phase).toMatchObject({ claimed: [], done: 0, retry: 0 });
    expect(phase.pending).toHaveLength(1);
    const after = await processClaimedEvents(phase, d);
    expect(performance.now() - started).toBeGreaterThanOrEqual(FAST.claimWaitDeadlineMs - 20);
    expect(after).toEqual({ replied: 0, done: 0, retry: 1, unexpected: 0 });
    expect(db.callsOf("claim_event")).toHaveLength(1);
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("claim.pending_resolved")).toMatchObject([{ rpcKind: "timeout" }]);
  });

  it("C-4：claim は DB で成功したが応答が届かない → 回答しない。行は処理中のまま残り、期限切れ後の再送で reclaimed → 返信 1 回", async () => {
    db.hook = (name) => (name === "claim_event" ? "process-then-hang" : undefined);
    const e = input();
    expect(await processOne(e, deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "processing", reply_attempted_at: null });
    db.hook = undefined;
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["reclaimed"]);
  });

  it("C-5：結果待ちの間に 5xx が返る → 回答しない。claim を呼び直さない", async () => {
    db.hook = async (name) => {
      if (name !== "claim_event") return undefined;
      await sleep(250);
      return new Response("{}", { status: 503 });
    };
    const d = deps();
    const phase = await claimEvents([input()], d);
    expect(phase.pending).toHaveLength(1);
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 0, done: 0, retry: 1, unexpected: 0 });
    expect(db.callsOf("claim_event")).toHaveLength(1);
    expect(logsOf("claim.pending_resolved")).toMatchObject([{ rpcKind: "server" }]);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("C-6：結果待ちで duplicate（done）・in_progress（retry）が返る → どちらも回答しない", async () => {
    const done = input();
    await processOne(done, deps());
    lineFetch.mockClear();
    const busy = input();
    db.execute("claim_event", { p_event_id: busy.webhookEventId, p_event_timestamp: new Date().toISOString() });
    db.hook = async (name) => {
      if (name === "claim_event") await sleep(250);
      return undefined;
    };
    const d = deps();
    const phase = await claimEvents([redelivered(done), busy], d);
    expect(phase.pending).toHaveLength(2);
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 0, done: 1, retry: 1, unexpected: 0 });
    expect(logsOf("claim.pending_resolved").map((l) => l.claimResult).sort()).toEqual(["duplicate_succeeded", "in_progress"]);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("C-7：結果待ちの処理は 1 回だけ。応答の前（claimEvents）は回答処理を始めず、after で 1 回だけ begin・返信する", async () => {
    db.hook = async (name) => {
      if (name === "claim_event") await sleep(250);
      return undefined;
    };
    const d = deps();
    const phase = await claimEvents([input()], d);
    expect(phase.claimed).toHaveLength(0);
    expect(phase.pending).toHaveLength(1);
    await sleep(300); // claim の結果が出た後も、after を実行するまでは何もしない
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 1, done: 1, retry: 0, unexpected: 0 });
    expect(db.callsOf("begin_reply")).toHaveLength(1);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});

describe("3-4 応答の後に処理が中断される（処理層）", () => {
  it("X-1：claim の後・begin の前で止まる → 処理中・未返信のまま。期限切れ後の再送で reclaimed → 返信 1 回", async () => {
    const e = input();
    const phase = await claimEvents([e], deps());
    expect(phase.claimed).toHaveLength(1); // after を実行しない（停止の再現）
    expect(row(e)).toMatchObject({ status: "processing", reply_attempted_at: null });
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)).toMatchObject({ status: "succeeded", attempt_count: 2 });
  });

  it("X-2：begin の後・返信の前で止まる → 期限切れ後の再送は stale_marked_unknown で返信しない", async () => {
    const e = input();
    const d = deps();
    const stopped = { ...d, reply: () => new Promise<never>(() => undefined) }; // 返信の手前で止まる（応答しない・終わらない）
    const phase = await claimEvents([e], stopped);
    void processClaimedEvents(phase, stopped);
    await sleep(50);
    expect(row(e)?.reply_attempted_at).not.toBeNull();
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "unknown", error_code: "lease_expired_after_reply_attempt" });
  });

  it("X-3：返信の後・finish の前で止まる → 返信は 1 回。再送は stale_marked_unknown で再返信しない", async () => {
    const e = input();
    db.hook = (name) => (name === "finish_reply" ? new Promise<never>(() => undefined) : undefined); // 記録の手前で止まる
    const d = deps();
    void processClaimedEvents(await claimEvents([e], d), d);
    await sleep(100);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    db.hook = undefined;
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)?.status).toBe("unknown");
  });
});

describe("3-5 再送と after() の同時実行（処理層）", () => {
  it("R-3：after が止まったまま期限切れ → 再送側で reclaimed・返信 1 回。止まっていた after が後で動いても、古い受付番号では返信しない", async () => {
    const e = input();
    const d = deps();
    const first = await claimEvents([e], d); // 1 回目：after はまだ動かない
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    // 1 回目の after が遅れて動く（古い受付番号）
    expect(await processClaimedEvents(first, deps())).toEqual({ replied: 0, done: 0, retry: 1, unexpected: 0 });
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.not_replied").map((l) => l.reason)).toContain("begin_denied");
  });
});

describe("3-6 処理権の期限（処理層）", () => {
  it("L-1：claim に p_lease_seconds = 35 を渡し、模擬 DB の期限は claim の時点から 35 秒後", async () => {
    const e = input();
    const before = db.now();
    await claimEvents([e], deps());
    expect(db.callsOf("claim_event")[0].args.p_lease_seconds).toBe(35);
    const lockedUntil = row(e)?.locked_until as number;
    expect(lockedUntil - before).toBeGreaterThanOrEqual(35_000);
    expect(lockedUntil - before).toBeLessThan(36_000);
  });

  it("L-2：begin の時点で処理権の期限が切れている → begin は null で返信しない（retry）", async () => {
    const d = deps();
    const phase = await claimEvents([input()], d);
    expireLease();
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 0, done: 0, retry: 1, unexpected: 0 });
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("L-3：begin の残り時間が、返信の上限と安全余裕に足りない → 返信しない（reply_deadline_exceeded）", async () => {
    const e = input();
    db.hook = (name, args) => {
      if (name !== "begin_reply") return undefined;
      db.execute(name, args);
      return new Response(String(BUDGET.replyCap + LEASE_SAFETY_MARGIN_MS - 1), { status: 200 });
    };
    expect(await processOne(e, deps({ limits: C2_LIMITS }))).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "failed", reply_outcome: "not_attempted", error_code: "reply_deadline_exceeded" });
  });

  it("L-4：返信のタイムアウト ≤ 処理権の残り − begin からの経過 − 2,000ms（残りがちょうど足りれば送る）", async () => {
    const lease = BUDGET.replyCap + LEASE_SAFETY_MARGIN_MS; // 7,000ms
    db.hook = (name, args) => {
      if (name !== "begin_reply") return undefined;
      db.execute(name, args);
      return new Response(String(lease), { status: 200 });
    };
    const clock = { t: 0 };
    expect(await processOne(input(), deps({ limits: C2_LIMITS, clock }))).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(replyTimeouts).toEqual([BUDGET.replyCap]);
    expect(replyTimeouts[0]).toBeLessThanOrEqual(lease - LEASE_SAFETY_MARGIN_MS);
  });
});

describe("3-7 重複返信の防止（処理層）", () => {
  it("D-2：finish が失敗 → 返信は 1 回のまま。期限切れ後の再送でも返信しない", async () => {
    const e = input();
    db.hook = (name) => (name === "finish_reply" ? new Response("{}", { status: 500 }) : undefined);
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    db.hook = undefined;
    expireLease();
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)?.status).toBe("unknown");
  });
});

describe("3-8 複数イベントの時間予算（処理層）", () => {
  it("T-1：5 件を並行して claim（各 300ms）→ 全件が同期の目標（1,500ms）までに確定", async () => {
    db.hook = async (name) => {
      if (name === "claim_event") await sleep(300);
      return undefined;
    };
    const d = deps({ limits: C2_LIMITS });
    const started = performance.now();
    const phase = await claimEvents(Array.from({ length: 5 }, () => input()), d);
    expect(performance.now() - started).toBeLessThan(C2_LIMITS.syncTargetMs);
    expect(phase.claimed).toHaveLength(5);
    expect(phase.pending).toHaveLength(0);
    await processClaimedEvents(phase, d);
    expect(lineFetch).toHaveBeenCalledTimes(5);
  });

  it("T-2：7 件 → 5 件だけ claim、残り 2 件は retry。上限を超えた分を正常処理（done）に数えない", async () => {
    const result = await runAll(Array.from({ length: 7 }, () => input()), deps());
    expect(result).toEqual({ done: 5, retry: 2 });
    expect(db.callsOf("claim_event")).toHaveLength(5);
    expect(logsOf("event.deferred")).toEqual([{ level: "warn", event: "event.deferred", reason: "reply_limit", count: 2 }]);
    expect(logsOf("after.completed")).toHaveLength(0); // 処理層では after.completed は出さない（route が出す）
  });

  it("T-3：5 件の after を並行。一覧の取得は 1 回だけで、5 件とも受信から 25 秒以内に返信する", async () => {
    const approved = await approveAll();
    const events = TEST_FAQS.slice(0, 5).map((f) => input(f.question));
    const d = deps({ limits: C2_LIMITS, approved });
    const result = await runAll(events, d);
    expect(result).toEqual({ done: 5, retry: 0 });
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(1);
    expect(db.callsOf("bot_list_active_menus")).toHaveLength(1);
    for (const l of logsOf("reply.succeeded")) expect(l.durationMs as number).toBeLessThan(C2_LIMITS.afterDeadlineMs);
  });

  it("T-4：after の途中で受信から 25 秒を過ぎた → begin・返信を始めない（処理権の返却も時間がなければ呼ばない）", async () => {
    const clock = { t: 0 };
    const d = deps({ limits: C2_LIMITS, clock });
    const phase = await claimEvents([input()], d);
    clock.t = C2_LIMITS.afterDeadlineMs + 1;
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 0, done: 0, retry: 1, unexpected: 0 });
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(db.callsOf("end_without_reply")).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("event.deferred").map((l) => l.reason)).toEqual(["end_failed", "time_budget_exhausted"]);
  });

  it("T-5：返信は受信から 25 秒以内に始まり、その時点の残り時間を超えて待たない（replyToken の 1 分より前）", async () => {
    const clock = { t: 0 };
    const d = deps({ limits: C2_LIMITS, clock });
    const phase = await claimEvents([input()], d);
    clock.t = C2_LIMITS.afterDeadlineMs - 1000; // 残り 1,000ms
    await processClaimedEvents(phase, d);
    expect(replyTimeouts).toEqual([1000 - BUDGET.finishReserve]);
    expect(clock.t + replyTimeouts[0]).toBeLessThanOrEqual(C2_LIMITS.afterDeadlineMs);
    expect(C2_LIMITS.afterDeadlineMs).toBeLessThan(60_000);
  });

  it("T-6：どの組み合わせでも応答の前の処理は 1,800ms 未満（5 件とも claim が応答しない場合も、1,500ms 付近で結果待ちとして返す）", { timeout: 10_000 }, async () => {
    db.hook = (name) => (name === "claim_event" ? "hang" : undefined);
    const d = deps({ limits: C2_LIMITS });
    const started = performance.now();
    const phase = await claimEvents(Array.from({ length: 6 }, () => input()), d);
    const syncMs = performance.now() - started;
    expect(syncMs).toBeGreaterThanOrEqual(C2_LIMITS.syncTargetMs - 20);
    expect(syncMs).toBeLessThan(C2_LIMITS.responseCapMs);
    expect(phase.pending).toHaveLength(5);
    expect(phase.retry).toBe(1); // 6 件目は上限で着手しない
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 0, done: 0, retry: 5, unexpected: 0 }); // 受信から 5 秒で打ち切り
  });
});

describe("3-9 未完了イベントの検知（処理層）", () => {
  it("U-4：検知の SQL と同じ条件（status = processing かつ locked_until < 現在）の件数を、停止の後に数えられる", async () => {
    const stale = () => [...db.rows.values()].filter((r) => r.status === "processing" && (r.locked_until ?? 0) < db.now()).length;
    const d = deps();
    await claimEvents([input(), input()], d); // after を実行しない（停止の再現）
    await runAll([input()], deps()); // 正常に終わったもの
    expect(stale()).toBe(0); // 期限の前は数えない（処理中の可能性があるため）
    expireLease();
    expect(stale()).toBe(2);
  });
});

describe("3-10 そのほか", () => {
  it("R-L1（レビュー L-1 の修正）：claim の前に想定外の例外 → claim せず、正常処理（done）ではなく retry に数える", async () => {
    const d = { ...deps(), wallNow: () => { throw new Error("想定外"); } };
    const phase = await claimEvents([input()], d);
    expect(phase).toMatchObject({ done: 0, retry: 1, claimed: [], pending: [] });
    expect(db.calls).toHaveLength(0);
    expect(logsOf("event.failed")).toMatchObject([{ reason: "unexpected_error", count: 1 }]);
  });


  it("N-T1：本番の時間の値（1,500・1,800・5,000・25,000・35 秒・5 件・5 件、工程の上限）", () => {
    expect(C2_LIMITS).toEqual({ syncTargetMs: 1500, responseCapMs: 1800, claimWaitDeadlineMs: 5000, afterDeadlineMs: 25_000 });
    expect(WEBHOOK_BUDGET_MS).toBe(1800);
    expect(CLAIM_LEASE_SECONDS).toBe(35);
    expect(CLAIM_CONCURRENCY).toBe(5);
    expect(MAX_REPLIES_PER_WEBHOOK).toBe(5);
    expect(BUDGET).toMatchObject({ catalogCap: 3000, beginCap: 3000, replyCap: 5000, finishCap: 3000, endCap: 2000, replyMin: 300, finishReserve: 300 });
    expect(MIN_CALL_MS).toBe(RPC_TIMEOUT_MIN_MS);
    expect(Object.isFrozen(C2_LIMITS)).toBe(true);
    // 処理権の期限は、結果待ち（5 秒）と回答処理の期限（25 秒）の後に、返信の上限と安全余裕を残せる長さ
    expect(CLAIM_LEASE_SECONDS * 1000).toBeGreaterThanOrEqual(C2_LIMITS.afterDeadlineMs + LEASE_SAFETY_MARGIN_MS);
  });
});

describe("追加（コミット前の確認）：同期の目標 1,500ms の厳密な境界（模擬のタイマーと時計）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** claim の結果を、テストが決めた時点で返す依存（RPC は模擬。外部通信なし） */
  function gatedDeps() {
    const clock = { t: 0 };
    let resolveClaim: (r: RpcResult<"claim_event">) => void = () => undefined;
    const claimResult = new Promise<RpcResult<"claim_event">>((resolve) => {
      resolveClaim = resolve;
    });
    const calls: string[] = [];
    const rpc = ((name: string) => {
      calls.push(name);
      if (name === "claim_event") return claimResult;
      if (name === "begin_reply") return Promise.resolve({ ok: true, data: 30_000 });
      return Promise.resolve({ ok: true, data: true }); // finish_reply
    }) as ProcessDeps["rpc"];
    const replies: string[] = [];
    const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs, () => clock.t);
    const d: ProcessDeps = {
      rpc,
      reply: async (replyToken) => {
        replies.push(replyToken);
        return { ok: true, status: 200 };
      },
      budget,
      limits: C2_LIMITS,
      monotonicNow: () => clock.t,
      wallNow: () => Date.now(),
      catalog: createCatalogLoader({ rpc, budget, approvedEntries: [] }),
    };
    const claimed = (): RpcResult<"claim_event"> => ({
      ok: true,
      data: { r_result: "claimed", r_claim_token: "00000000-0000-4000-8000-0000000000c8", r_attempt_count: 1 },
    });
    return { d, clock, calls, replies, settleClaim: () => resolveClaim(claimed()) };
  }

  it("C-8a：受信から 1,499ms で claim の結果 → 同期で確定（claimed。結果待ちにしない＝route では 200）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { d, clock, calls, replies, settleClaim } = gatedDeps();
    const phasePromise = claimEvents([input()], d);
    clock.t = 1499;
    await vi.advanceTimersByTimeAsync(1499);
    settleClaim();
    const phase = await phasePromise;
    expect(phase.claimed).toHaveLength(1);
    expect(phase.pending).toHaveLength(0);
    expect(phase).toMatchObject({ done: 0, retry: 0 });
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 1, done: 1, retry: 0, unexpected: 0 });
    expect(calls.filter((n) => n === "claim_event")).toHaveLength(1);
    expect(replies).toHaveLength(1);
  });

  it("C-8b：受信から 1,500ms で同期を閉じ、1,501ms の結果は結果待ち（route では 503）。after で同じ結果を受け取り、begin・返信は 1 回だけ", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { d, clock, calls, replies, settleClaim } = gatedDeps();
    const phasePromise = claimEvents([input()], d);
    clock.t = 1500;
    await vi.advanceTimersByTimeAsync(1500);
    const phase = await phasePromise; // 結果を待たずに戻る
    expect(phase.claimed).toHaveLength(0);
    expect(phase.pending).toHaveLength(1);
    clock.t = 1501;
    settleClaim();
    expect(await processClaimedEvents(phase, d)).toEqual({ replied: 1, done: 1, retry: 0, unexpected: 0 });
    expect(calls.filter((n) => n === "claim_event")).toHaveLength(1); // 呼び直さない
    expect(calls.filter((n) => n === "begin_reply")).toHaveLength(1);
    expect(replies).toHaveLength(1);
  });
});

describe("追加（コミット前の確認）：LINE の返信がタイムアウトした場合の再送禁止", () => {
  it("D-1b：返信がタイムアウト → unknown（reply_timeout）。再送でも返信しない（自動の再返信なし）", async () => {
    ({ lineFetch } = installFetchRouter(
      db,
      (_input, init) => new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })),
    ));
    const e = input();
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)).toMatchObject({ status: "unknown", reply_outcome: "unknown", error_code: "reply_timeout" });
    expect(await processOne(redelivered(e), deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["claimed", "duplicate_unknown"]);
  });
});
