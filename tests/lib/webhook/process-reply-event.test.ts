/**
 * process-reply-event の単体テスト（模擬 Supabase と模擬 LINE。外部通信なし）
 * 状態の区分（設計書 4 章）：A claim 前 / B claim 後 / C begin 前 / D begin 後 / E begin 未確定 /
 * F 返信成功 / G 返信未確定 / H finish 未確定
 */
import { beforeEach, describe, expect, it } from "vitest";
import { createCatalogLoader } from "@/lib/answer/catalog-loader";
import { replyText } from "@/lib/line/reply";
import { callRpc } from "@/lib/supabase/rpc";
import {
  type ProcessDeps,
  type ReplyEventInput,
  REPLY_WINDOW_MS,
  claimEvents,
  classifyReplyResult,
} from "@/lib/webhook/process-reply-event";
import { C2_LIMITS, TimeBudget } from "@/lib/webhook/time-budget";
import { processOne, runAll } from "../../c2-process-helpers";
import { FAKE_SECRET_KEY, FAKE_SUPABASE_URL, FakeSupabase, installFetchRouter } from "../../fake-supabase";
import { DUMMY_TOKEN, capturedLogs, dummyEventId, logsOf, markSensitive, okResponse, sleep } from "../../helpers";

const config = { baseUrl: FAKE_SUPABASE_URL, secretKey: FAKE_SECRET_KEY };

let db: FakeSupabase;
let clock: { t: number };
let lineImpl: (init?: RequestInit) => Promise<Response> | Response;
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];

beforeEach(() => {
  db = new FakeSupabase();
  clock = { t: 0 };
  lineImpl = () => okResponse();
  ({ lineFetch } = installFetchRouter(db, (_input, init) => lineImpl(init)));
});

/**
 * 依存（②-D3 で catalog を追加）。既定は承認済み一覧が空：一覧を取得せずに staff になるため、
 * ②-D2 の性質（呼び出しの順・時間の割り当て）の期待は変わらない（設計書 8-6 B・15-1 L-7）。
 */
function deps(approvedEntries: readonly unknown[] = []): ProcessDeps {
  const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => callRpc(name, args, { config, timeoutMs });
  // ②-D4 C2：予算は受信から 25 秒（after の期限）。同期の区切りは C2_LIMITS（本番の値）
  const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs, () => clock.t);
  return {
    rpc,
    limits: C2_LIMITS,
    reply: (replyToken, text, timeoutMs) => replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs }),
    budget,
    monotonicNow: () => clock.t,
    wallNow: () => Date.now(),
    catalog: createCatalogLoader({ rpc, budget, approvedEntries }),
  };
}

function input(overrides: Partial<ReplyEventInput> = {}): ReplyEventInput {
  const id = dummyEventId();
  return {
    replyToken: markSensitive(`dummy-reply-token-${id}`),
    text: markSensitive(`ダミー本文-${id}`),
    meta: { eventType: "message", messageType: "text", webhookEventId: id, isRedelivery: false },
    webhookEventId: id,
    timestamp: Date.now(),
    ...overrides,
  };
}

const row = (e: ReplyEventInput) => db.rows.get(e.webhookEventId as string);

describe("正常系", () => {
  it("claim → begin → 返信 1 回 → finish（succeeded / sent）", async () => {
    const e = input();
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(db.calls.map((c) => c.name)).toEqual(["claim_event", "begin_reply", "finish_reply"]);
    expect(row(e)).toMatchObject({ status: "succeeded", reply_outcome: "sent", http_status: 200, locked_until: null });
    const claimArgs = db.callsOf("claim_event")[0].args;
    expect(claimArgs).toEqual({
      p_event_id: e.webhookEventId,
      p_event_type: "message",
      p_is_redelivery: false,
      p_event_timestamp: new Date(e.timestamp as number).toISOString(),
      p_lease_seconds: 35, // 【C2 で期待値を変更】処理権の期限 35 秒を明示して渡す
    }); // customer_ref は送らない（DB 設計書 5 章 案 A）
  });
});

describe("A. claim の前（DB を呼ばずに確定）", () => {
  it.each([
    ["イベント ID なし", { webhookEventId: undefined }],
    ["イベント ID が小文字", { webhookEventId: "01testevent000000000000001" }],
    ["時刻が文字列", { timestamp: "1700000000000" }],
    ["時刻が 0", { timestamp: 0 }],
    ["未来すぎる時刻", { timestamp: Date.now() + 6 * 60_000 }],
  ])("%s → 返信しない（done）", async (_label, o) => {
    expect(await processOne(input(o as Partial<ReplyEventInput>), deps())).toBe("done");
    expect(db.calls).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("発生から 20 分以上たったイベント → reply_window_expired（返信しない）", async () => {
    const e = input({ timestamp: Date.now() - REPLY_WINDOW_MS - 1000 });
    expect(await processOne(e, deps())).toBe("done");
    expect(db.calls).toHaveLength(0);
    expect(logsOf("event.not_replied")[0]).toMatchObject({ reason: "reply_window_expired" });
  });

  // 【C2 で期待値を変更（境界の値）】新しい claim は受信から 1,400ms（同期の目標 1,500 − 100）まで
  it("claim の時間が残っていなければ通信せず retry（受信から 1,400ms を過ぎたら新しい claim を始めない）", async () => {
    const d = deps();
    clock.t = 1401;
    expect(await processOne(input(), d)).toBe("retry");
    expect(db.calls).toHaveLength(0);
  });
});

describe("B. claim の結果", () => {
  it("処理済み（duplicate_succeeded）→ 返信しない（done）", async () => {
    const e = input();
    await processOne(e, deps());
    lineFetch.mockClear();
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("event.claim").map((l) => l.claimResult)).toContain("duplicate_succeeded");
  });

  it("処理中（in_progress）→ 返信しない（retry）", async () => {
    const e = input();
    db.execute("claim_event", { p_event_id: e.webhookEventId, p_event_timestamp: new Date().toISOString() });
    expect(await processOne(e, deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("引き継ぎ：期限切れ・未許可の行は reclaimed で処理し、返信 1 回", async () => {
    const e = input();
    db.execute("claim_event", { p_event_id: e.webhookEventId, p_event_timestamp: new Date().toISOString() });
    db.offsetMs = 21_000; // 期限切れ
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)).toMatchObject({ status: "succeeded", attempt_count: 2 });
  });

  it("許可済みのまま期限切れ → stale_marked_unknown（再返信しない）", async () => {
    const e = input();
    const claim = db.execute("claim_event", { p_event_id: e.webhookEventId, p_event_timestamp: new Date().toISOString() });
    const token = (claim.body as { r_claim_token: string }[])[0].r_claim_token;
    db.execute("begin_reply", { p_event_id: e.webhookEventId, p_claim_token: token });
    db.offsetMs = 21_000;
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "unknown", error_code: "lease_expired_after_reply_attempt" });
  });

  it("claim の通信障害 → 返信しない（retry）。DB を経由しない返信に切り替えない", async () => {
    db.hook = (name) => (name === "claim_event" ? new Response("{}", { status: 503 }) : undefined);
    expect(await processOne(input(), deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("rpc.failed")[0]).toMatchObject({ rpcName: "claim_event", rpcKind: "server", rpcCommit: "unknown", status: 503 });
  });

  it("claim の入力不正（22023）→ 返信しない（done。再送しても直らない）", async () => {
    db.hook = (name) => (name === "claim_event" ? new Response('{"code":"22023","message":"x"}', { status: 400 }) : undefined);
    expect(await processOne(input(), deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
  });
});

describe("C. begin の前：許可取得前の時間不足", () => {
  it("返信と記録の時間を確保できなければ begin を呼ばず、処理権を返して retry", async () => {
    const e = input();
    db.hook = (name) => {
      // 【C2 で期待値を変更（境界の値）】期限は受信から 25 秒
      if (name === "claim_event") clock.t = 24_500; // claim の後、残り 500ms（begin に必要な 100＋300＋300 に足りない）
      return undefined;
    };
    expect(await processOne(e, deps())).toBe("retry");
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(db.callsOf("end_without_reply")[0].args).toMatchObject({ p_retryable: true, p_error_code: "time_budget_exhausted" });
    expect(row(e)).toMatchObject({ status: "processing", reply_attempted_at: null });
    expect(row(e)?.locked_until).toBeLessThanOrEqual(db.now()); // 再送ですぐ引き継げる
    expect(lineFetch).not.toHaveBeenCalled();
  });
});

describe("D/E. begin_reply の結果（null・0・未確定は返信しない）", () => {
  it("null（許可されない）→ 返信しない（retry。期限切れか引き継ぎかを区別できないため、再送で回復できるようにする）", async () => {
    db.hook = (name) => (name === "begin_reply" ? new Response("null", { status: 200 }) : undefined);
    expect(await processOne(input(), deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("event.not_replied")[0]).toMatchObject({ reason: "begin_denied" });
  });

  it("0（残り時間なし）→ 返信せず failed / not_attempted で記録（許可取得後の時間不足）", async () => {
    const e = input();
    db.hook = (name, args) => {
      if (name === "begin_reply") {
        db.execute(name, args); // DB では許可が記録される
        return new Response("0", { status: 200 });
      }
      return undefined;
    };
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "failed", reply_outcome: "not_attempted", error_code: "reply_deadline_exceeded" });
  });

  it("許可の残り時間が安全余裕に足りない（2,500ms）→ 返信しない", async () => {
    const e = input();
    db.hook = (name, args) => {
      if (name === "begin_reply") {
        db.execute(name, args);
        return new Response("2500", { status: 200 });
      }
      return undefined;
    };
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "failed", reply_outcome: "not_attempted" });
  });

  it("許可取得後に Webhook の予算が足りない → 返信しない（failed / not_attempted）", async () => {
    const e = input();
    db.hook = (name) => {
      // 【C2 で期待値を変更（境界の値）】期限は受信から 25 秒
      if (name === "begin_reply") clock.t = 24_500; // begin の後、残り 500ms（返信 300＋記録 300 に足りない）
      return undefined;
    };
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "failed", reply_outcome: "not_attempted", error_code: "reply_deadline_exceeded" });
  });

  it("E：begin がタイムアウト（DB に届かず）→ 返信しない・処理権を返す（retry）", { timeout: 10_000 }, async () => {
    const e = input();
    db.hook = (name) => (name === "begin_reply" ? "hang" : undefined);
    expect(await processOne(e, deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(db.callsOf("end_without_reply")).toHaveLength(1);
    expect(row(e)).toMatchObject({ status: "processing", reply_attempted_at: null, error_code: "begin_reply_failed" });
  });

  it("E：begin は DB で成功したが応答が届かない → 返信しない。end_without_reply は許可済みの行を変えない", { timeout: 10_000 }, async () => {
    const e = input();
    db.hook = (name) => (name === "begin_reply" ? "process-then-hang" : undefined);
    expect(await processOne(e, deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    const r = row(e);
    expect(r?.reply_attempted_at).not.toBeNull();
    expect(r?.error_code).toBeNull(); // end_without_reply は何もしていない（DB 関数の条件 reply_attempted_at is null）
    // 再送（期限切れ後）でも再返信しない。【C2 で値を変更】処理権の期限は 35 秒
    db.hook = undefined;
    db.offsetMs = 36_000;
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(r?.status).toBe("unknown");
  });

  it("古い処理権の受付番号では返信できない（引き継がれた後の begin は null → retry、返信しない）", async () => {
    const e = input();
    db.hook = (name, args) => {
      if (name === "begin_reply") {
        // begin の直前に、期限切れ → 別の処理が引き継いだ状況を作る（【C2 で値を変更】処理権の期限は 35 秒）
        db.offsetMs = 36_000;
        db.execute("claim_event", { p_event_id: args.p_event_id, p_event_timestamp: new Date().toISOString() });
      }
      return undefined;
    };
    expect(await processOne(e, deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)).toMatchObject({ status: "processing", attempt_count: 2, reply_attempted_at: null });
  });
});

describe("F/G. LINE の返信結果（いずれも 1 回だけ送り、自動で再返信しない）", () => {
  it.each([
    ["400 Invalid reply token", () => new Response('{"message":"Invalid reply token"}', { status: 400 }), "unknown", "rejected", "invalid_reply_token"],
    ["400 その他", () => new Response('{"message":"The request body has 1 error(s)"}', { status: 400 }), "failed", "rejected", "reply_bad_request"],
    ["401", () => new Response(null, { status: 401 }), "failed", "rejected", "reply_http_401"],
    ["429", () => new Response(null, { status: 429 }), "failed", "rejected", "reply_http_429"],
    ["409", () => new Response(null, { status: 409 }), "unknown", "rejected", "reply_http_4xx_other"],
    ["500", () => new Response(null, { status: 500 }), "unknown", "unknown", "reply_http_5xx"],
  ])("%s → %s / %s", async (_label, response, status, outcome, code) => {
    lineImpl = response;
    const e = input();
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)).toMatchObject({ status, reply_outcome: outcome, error_code: code });
  });

  it("G：返信がタイムアウト → unknown / unknown（再返信しない）", { timeout: 10_000 }, async () => {
    lineImpl = (init) =>
      new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
    const e = input();
    const d = deps();
    expect(await processOne(e, d)).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(row(e)).toMatchObject({ status: "unknown", reply_outcome: "unknown", error_code: "reply_timeout" });
  });

  it("classifyReplyResult：Invalid reply token を送信成功の証拠として扱わない", () => {
    expect(classifyReplyResult({ ok: false, reason: "http_error", status: 400, badRequest: "invalid_reply_token" }).status).not.toBe("succeeded");
    expect(classifyReplyResult({ ok: false, reason: "http_error", status: 400 })).toMatchObject({ status: "unknown", outcome: "rejected" });
  });
});

describe("H. finish_reply の失敗（返信の失敗と混同しない）", () => {
  it("返信成功の後に finish が失敗 → 返信は 1 回のまま、記録の失敗としてログに残す（done）", async () => {
    const e = input();
    db.hook = (name) => (name === "finish_reply" ? new Response("{}", { status: 500 }) : undefined);
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("reply.succeeded")).toHaveLength(1);
    expect(logsOf("event.not_replied")[0]).toMatchObject({ reason: "finish_failed", replyStatus: "succeeded", replyOutcome: "sent" });
    // 行は許可済み・processing のまま → 期限切れ後は unknown（二重返信しない）。【C2 で値を変更】処理権の期限は 35 秒
    db.hook = undefined;
    db.offsetMs = 36_000;
    lineFetch.mockClear();
    expect(await processOne(e, deps())).toBe("done");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(row(e)?.status).toBe("unknown");
  });
});

describe("複数イベント（claimEvents → processClaimedEvents）", () => {
  it("処理済みのイベントは返信上限を消費しない：処理済み 3 件＋未処理 4 件 → 4 件とも返信", async () => {
    const events = Array.from({ length: 7 }, () => input());
    for (const e of events.slice(0, 3)) await processOne(e, deps());
    lineFetch.mockClear();
    const result = await runAll(events, deps());
    expect(result).toEqual({ retry: 0, done: 7 });
    expect(lineFetch).toHaveBeenCalledTimes(4);
  });

  it("未処理が上限を超える：5 件返信し、残りは retry（処理権も取らない）", async () => {
    const events = Array.from({ length: 8 }, () => input());
    const result = await runAll(events, deps());
    expect(result).toEqual({ retry: 3, done: 5 });
    expect(lineFetch).toHaveBeenCalledTimes(5);
    expect(db.callsOf("claim_event")).toHaveLength(5);
    expect(logsOf("event.deferred")).toEqual([{ level: "warn", event: "event.deferred", reason: "reply_limit", count: 3 }]);
  });

  it("再送のたびに先へ進む（取りこぼし・永遠に処理されない構造がない）：12 件を 3 回で全件、重複なし", async () => {
    const events = Array.from({ length: 12 }, () => input());
    const rounds: { retry: number; done: number }[] = [];
    for (let i = 0; i < 3; i += 1) rounds.push(await runAll(events, deps()));
    expect(rounds.map((r) => r.retry)).toEqual([7, 2, 0]);
    expect(lineFetch).toHaveBeenCalledTimes(12);
    expect(new Set(lineFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).replyToken)).size).toBe(12);
  });

  // 【C2 で期待値を変更】受信から 1,400ms までに claim を始めなかったイベントは retry（結果待ちとは区別する）
  it("DB が遅く同期の時間を使い切る場合、claim を始めなかったイベントは retry（正常処理として数えない）", async () => {
    const events = Array.from({ length: 7 }, () => input());
    for (const e of events.slice(0, 5)) await processOne(e, deps()); // 先頭 5 件は処理済み（上限を消費しない）
    lineFetch.mockClear();
    const before = db.callsOf("claim_event").length;
    db.hook = async (name) => {
      if (name === "claim_event") clock.t += 300; // 各 claim に 300ms かかる想定（予算の時計だけを進める）
      return undefined;
    };
    const d = deps();
    const phase = await claimEvents(events, d);
    expect(db.callsOf("claim_event").length - before).toBe(5); // 1,500ms 分の claim だけ
    expect(phase).toMatchObject({ done: 5, retry: 2, claimed: [], pending: [] });
    expect(logsOf("event.deferred")).toEqual([{ level: "warn", event: "event.deferred", reason: "time_budget_exhausted", count: 2 }]);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("同時に処理しても同じイベントへの返信は 1 回だけ", async () => {
    const e = input();
    const [a, b] = await Promise.all([runAll([e], deps()), runAll([e], deps())]);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect([a.retry, b.retry].sort()).toEqual([0, 1]); // もう一方は in_progress（retry）
  });
});

describe("ログ", () => {
  it("受付番号・replyToken・本文・キーをログに出さない", async () => {
    const e = input();
    await processOne(e, deps());
    await sleep(0);
    const tokens = [...db.rows.values()].map((r) => r.claim_token);
    for (const line of capturedLogs) {
      for (const t of tokens) expect(line.includes(t)).toBe(false);
    }
    // replyToken・本文・secret key は markSensitive 済み（tests/setup.ts が全ログを確認）
  });
});

describe("返信の枠（レビュー M2 対応。C2：claim の時点で枠を決める）", () => {
  it("枠がなければ処理権を取らない（試行回数を増やさない）：6 件目は claim しない", async () => {
    const events = Array.from({ length: 6 }, () => input());
    const phase = await claimEvents(events, deps());
    expect(db.callsOf("claim_event")).toHaveLength(5);
    expect(phase).toMatchObject({ retry: 1, done: 0 });
    expect(phase.claimed).toHaveLength(5); // claim 済みの 5 件は、このテストでは after を実行しない
  });

  // 【C2 で期待値を変更】処理済み（duplicate）は claim の時点で枠を戻す（現状どおり）。after の中で返信に至らなかった場合は、
  // claim がすでに終わっているため、同じ Webhook の中では枠を再利用しない（上限を超えた分は retry＝503 のまま）
  it("処理済みは枠を戻す。after で返信に至らなかった枠は同じ Webhook の中で再利用しない", async () => {
    const dup = Array.from({ length: 5 }, () => input());
    for (const e of dup) await processOne(e, deps());
    const fresh = Array.from({ length: 6 }, () => input());
    db.hook = (name) => (name === "begin_reply" ? new Response("{}", { status: 503 }) : undefined);
    const result = await runAll([...dup, ...fresh], deps());
    // duplicate 5 件は枠を消費せず、新しい 5 件を claim。6 件目は上限で retry。begin 失敗の 5 件も retry（処理権を返す）
    expect(result).toEqual({ done: 5, retry: 6 });
    expect(db.callsOf("end_without_reply")).toHaveLength(5);
    expect(row(fresh[5])).toBeUndefined();
  });

  it("上限超過分のイベントは再送のたびに claim されない（attempt_count が増えない）", async () => {
    const events = Array.from({ length: 7 }, () => input());
    await runAll(events, deps());
    expect(row(events[5])).toBeUndefined();
    expect(row(events[6])).toBeUndefined();
  });
});
