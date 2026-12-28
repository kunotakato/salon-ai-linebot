/**
 * ②-D4 C2 の新規テスト（route 経由。本番の時間の値 C2_LIMITS を使う）。模擬 Supabase・模擬 LINE のみ（外部通信なし）。
 * after() は tests/after-harness.ts で差し替える（応答の後に runAfter() で実行する）。
 * ID は C2 テスト設計（c2-test-design.md）3 章に対応する。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { POST as handler } from "@/app/api/webhook/route";
import { afterControl, dropAfter, incompleteAfterRequests, runAfter } from "../../after-harness";
import { FakeSupabase, installFetchRouter, setSupabaseEnv } from "../../fake-supabase";
import { DUMMY_USER_ID, logsOf, okResponse, parsedLogs, setLineEnv, sign, sleep, textEvent, webhookBody, webhookRequest } from "../../helpers";

let db: FakeSupabase;
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];

beforeEach(() => {
  setLineEnv();
  setSupabaseEnv();
  db = new FakeSupabase();
  ({ lineFetch } = installFetchRouter(db, () => okResponse()));
});

const replyTokens = () => lineFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).replyToken as string);
/** claim_event だけ指定の時間だけ遅らせる（DB では処理する。遅延はタイムアウトより短くする） */
const delayClaim = (ms: number, only?: (id: string) => boolean) => {
  db.hook = async (name, args) => {
    if (name === "claim_event" && (!only || only(args.p_event_id as string))) await sleep(ms);
    return undefined;
  };
};
const timed = async (body: string) => {
  const started = performance.now();
  const res = await handler(webhookRequest(body));
  return { res, ms: performance.now() - started };
};
const redeliver = (e: Record<string, unknown>) => ({ ...e, deliveryContext: { isRedelivery: true } });

describe("3-1 claim の遅延成功と結果不明（route）", () => {
  it("C-1：claim が 1,200ms で成功 → 200。after で返信 1 回、claim は 1 回", async () => {
    delayClaim(1200);
    const { res, ms } = await timed(webhookBody([textEvent("ダミー本文-C1")]));
    expect(res.status).toBe(200);
    expect(ms).toBeLessThan(1800);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(db.callsOf("claim_event")).toHaveLength(1);
  });

  it("C-2：claim が 1,500ms を過ぎて 3,000ms で成功 → 1,800ms 未満で 503。after で同じ通信の結果を受け取り、返信 1 回", { timeout: 10_000 }, async () => {
    delayClaim(3000);
    const e = textEvent("ダミー本文-C2");
    const { res, ms } = await timed(webhookBody([e]));
    expect(res.status).toBe(503);
    expect(ms).toBeLessThan(1800);
    expect(lineFetch).not.toHaveBeenCalled();
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(db.callsOf("claim_event")).toHaveLength(1); // 呼び直さない
    expect(logsOf("claim.pending_resolved")).toMatchObject([{ claimResult: "claimed" }]);
    expect(logsOf("event.claim")).toMatchObject([{ claimResult: "claimed", phase: "after" }]);
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "succeeded", reply_outcome: "sent" });
  });

  // 設計では 1,499ms／1,501ms の境界。実時間のタイマーの揺れを避けるため、1,300ms／1,700ms で確かめる
  it("C-8：同期の目標 1,500ms の前後（1,300ms → 200、1,700ms → 503 で after で返信）。応答はどちらも 1,800ms 未満", { timeout: 10_000 }, async () => {
    delayClaim(1300);
    const a = await timed(webhookBody([textEvent("ダミー本文-C8-a")]));
    expect(a.res.status).toBe(200);
    expect(a.ms).toBeLessThan(1800);
    await runAfter();
    delayClaim(1700);
    const b = await timed(webhookBody([textEvent("ダミー本文-C8-b")]));
    expect(b.res.status).toBe(503);
    expect(b.ms).toBeLessThan(1800);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(2);
  });
});

describe("3-2 一部のイベントだけ claim に成功（route）", () => {
  it("P-1：3 件中 2 件が claimed、1 件が通信失敗 → 503。after で 2 件だけ返信し、失敗した 1 件は begin もしない", async () => {
    const events = [textEvent("ダミー本文-P1-a"), textEvent("ダミー本文-P1-b"), textEvent("ダミー本文-P1-c")];
    const failId = events[2].webhookEventId as string;
    db.hook = (name, args) => (name === "claim_event" && args.p_event_id === failId ? new Response("{}", { status: 503 }) : undefined);
    const res = await handler(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(503);
    await runAfter();
    expect(replyTokens().sort()).toEqual([events[0].replyToken, events[1].replyToken].sort());
    expect(db.callsOf("begin_reply").map((c) => c.args.p_event_id)).not.toContain(failId);
  });

  it("P-2：claimed 1 件・結果待ち → 成功 1 件・in_progress 1 件 → 503。after で 2 件に返信、in_progress には返信しない", { timeout: 10_000 }, async () => {
    const [a, b, c] = [textEvent("ダミー本文-P2-a"), textEvent("ダミー本文-P2-b"), textEvent("ダミー本文-P2-c")];
    db.execute("claim_event", { p_event_id: c.webhookEventId, p_event_timestamp: new Date().toISOString() }); // 別の処理が処理中
    delayClaim(1700, (id) => id === b.webhookEventId);
    const res = await handler(webhookRequest(webhookBody([a, b, c])));
    expect(res.status).toBe(503);
    await runAfter();
    expect(replyTokens().sort()).toEqual([a.replyToken, b.replyToken].sort());
    expect(logsOf("event.claim").find((l) => l.webhookEventId === c.webhookEventId)).toMatchObject({ claimResult: "in_progress" });
  });

  it("P-3：P-1 の後に再送 → 成功済みは duplicate_succeeded、失敗した 1 件だけ新しく claim して返信。合計 3 件・重複なし", async () => {
    const events = [textEvent("ダミー本文-P3-a"), textEvent("ダミー本文-P3-b"), textEvent("ダミー本文-P3-c")];
    const failId = events[2].webhookEventId as string;
    db.hook = (name, args) => (name === "claim_event" && args.p_event_id === failId ? new Response("{}", { status: 503 }) : undefined);
    expect((await handler(webhookRequest(webhookBody(events)))).status).toBe(503);
    await runAfter();
    db.hook = undefined;
    expect((await handler(webhookRequest(webhookBody(events.map(redeliver))))).status).toBe(200);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(3);
    expect(new Set(replyTokens()).size).toBe(3);
    expect(logsOf("event.claim").filter((l) => l.claimResult === "duplicate_succeeded")).toHaveLength(2);
  });

  it("P-4：全件が処理済み → 200。after を予約しない", async () => {
    const e = textEvent("ダミー本文-P4");
    await handler(webhookRequest(webhookBody([e])));
    await runAfter();
    expect(afterControl.scheduled).toBe(1);
    expect((await handler(webhookRequest(webhookBody([redeliver(e)])))).status).toBe(200);
    expect(afterControl.scheduled).toBe(1);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});

describe("3-3 after() の予約時の失敗（route）", () => {
  it("A-1：予約で例外 → 503。返信しない。after.failed（after_schedule_failed）を記録し、例外を外に出さない", async () => {
    afterControl.throwOnSchedule = true;
    const res = await handler(webhookRequest(webhookBody([textEvent("ダミー本文-A1")])));
    expect(res.status).toBe(503);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("after.failed")).toMatchObject([{ reason: "after_schedule_failed", claimedCount: 1, pendingCount: 0 }]);
    expect(logsOf("after.scheduled")).toHaveLength(0);
  });

  it("A-2：予約に失敗したら、受付番号を持つ claim 済みのイベントだけ処理権を 1 回返す。結果待ちは返さない", { timeout: 10_000 }, async () => {
    afterControl.throwOnSchedule = true;
    const [a, b] = [textEvent("ダミー本文-A2-a"), textEvent("ダミー本文-A2-b")];
    delayClaim(1700, (id) => id === b.webhookEventId); // b は結果待ち
    const { res, ms } = await timed(webhookBody([a, b]));
    expect(res.status).toBe(503);
    expect(ms).toBeLessThan(1800);
    const ends = db.callsOf("end_without_reply");
    expect(ends).toHaveLength(1);
    expect(ends[0].args).toMatchObject({ p_event_id: a.webhookEventId, p_retryable: true, p_error_code: "after_schedule_failed" });
    expect(logsOf("after.failed")).toMatchObject([{ claimedCount: 1, pendingCount: 1, releasedCount: 1, releaseUnknownCount: 0 }]);
    // 返却した a はすぐに引き継げる。b は（結果が出た後も）処理中のまま残る＝検知の対象
    expect(db.rows.get(a.webhookEventId as string)?.locked_until).toBeLessThanOrEqual(db.now());
    await sleep(300); // b の claim の結果が出るのを待つ（未処理の Promise を残さない）
    expect(db.rows.get(b.webhookEventId as string)).toMatchObject({ status: "processing" });
    expect(db.rows.get(b.webhookEventId as string)?.locked_until).toBeGreaterThan(db.now());
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("A-3：1 つのリクエストで after の予約は 1 回だけ。after の処理の中で予約し直さない", async () => {
    await handler(webhookRequest(webhookBody([textEvent("ダミー本文-A3-a"), textEvent("ダミー本文-A3-b"), textEvent("ダミー本文-A3-c")])));
    expect(afterControl.scheduled).toBe(1);
    expect(await runAfter()).toBe(1);
    expect(afterControl.scheduled).toBe(1);
    expect(lineFetch).toHaveBeenCalledTimes(3);
  });
});

describe("3-4 応答の後の処理（route）", () => {
  it("X-4：after が実行されないまま止まった場合、after.scheduled に対応する after.completed がなく、未完了として数えられる", async () => {
    const e = textEvent("ダミー本文-X4");
    await handler(webhookRequest(webhookBody([e])));
    expect(dropAfter()).toBe(1); // プロセスが止まった状態の再現
    const result = incompleteAfterRequests(parsedLogs());
    expect(result.scheduled).toBe(1);
    expect(result.incomplete).toHaveLength(1);
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "processing", reply_attempted_at: null });
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("X-5：応答を受け取った時点では LINE への送信は 0 件。after を実行すると返信・記録まで進む。ログは webhook.completed → reply.succeeded → after.completed の順", async () => {
    const e = textEvent("ダミー本文-X5");
    const res = await handler(webhookRequest(webhookBody([e])));
    expect(res.status).toBe(200);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "succeeded" });
    const order = parsedLogs().map((l) => l.event);
    const i = (name: string) => order.indexOf(name);
    expect(i("webhook.completed")).toBeLessThan(i("reply.succeeded"));
    expect(i("reply.succeeded")).toBeLessThan(i("after.completed"));
  });
});

describe("3-5 再送と after() の同時実行（route）", () => {
  it("R-1：1 回目の after がイベント A を処理中に、A を含む再送 → in_progress で 503。A への返信は合計 1 回", async () => {
    const e = textEvent("ダミー本文-R1");
    expect((await handler(webhookRequest(webhookBody([e])))).status).toBe(200); // after はまだ実行しない（処理中）
    expect((await handler(webhookRequest(webhookBody([redeliver(e)])))).status).toBe(503);
    expect(afterControl.scheduled).toBe(1); // 再送側は claim できないので予約しない
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["claimed", "in_progress"]);
  });

  it("R-2：R-1 の後、1 回目の after が終わってから再送 → duplicate_succeeded で 200。返信の追加なし", async () => {
    const e = textEvent("ダミー本文-R2");
    await handler(webhookRequest(webhookBody([e])));
    await handler(webhookRequest(webhookBody([redeliver(e)]))); // in_progress
    await runAfter();
    expect((await handler(webhookRequest(webhookBody([redeliver(e)])))).status).toBe(200);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["claimed", "in_progress", "duplicate_succeeded"]);
  });

  it("R-4：同じイベントを含む 2 つの Webhook を同時に受信し、両方の after を実行しても返信は 1 回", async () => {
    const body = webhookBody([textEvent("ダミー本文-R4")]);
    const statuses = (await Promise.all([handler(webhookRequest(body)), handler(webhookRequest(body))])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 503]);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});

describe("3-7 重複返信の防止（route）", () => {
  it("D-1：返信の結果が未確定（LINE が 5xx）→ unknown。再送でも返信しない（自動の再返信なし）", async () => {
    ({ lineFetch } = installFetchRouter(db, () => new Response(null, { status: 500 })));
    const e = textEvent("ダミー本文-D1");
    await handler(webhookRequest(webhookBody([e])));
    await runAfter();
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "unknown" });
    expect((await handler(webhookRequest(webhookBody([redeliver(e)])))).status).toBe(200);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["claimed", "duplicate_unknown"]);
  });

  it("D-3：同じ Webhook の中に同じイベントが 2 つ → 返信 1 回", async () => {
    const e = textEvent("ダミー本文-D3");
    const res = await handler(webhookRequest(webhookBody([e, e])));
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect([200, 503]).toContain(res.status); // 2 つ目は in_progress（503）になりうる
  });
});

describe("3-9 未完了イベントの検知（route）", () => {
  it("U-1：after.completed の done・retry・unexpected の合計が、claim に成功した件数と一致する", async () => {
    const [a, b, c] = [textEvent("ダミー本文-U1-a"), textEvent("ダミー本文-U1-b"), textEvent("ダミー本文-U1-c")];
    db.hook = (name, args) => {
      if (name === "begin_reply" && args.p_event_id === b.webhookEventId) return new Response("null", { status: 200 });
      if (name === "begin_reply" && args.p_event_id === c.webhookEventId) return new Response("{}", { status: 503 });
      return undefined;
    };
    await handler(webhookRequest(webhookBody([a, b, c])));
    await runAfter();
    const [done] = logsOf("after.completed");
    expect(done).toMatchObject({ claimedCount: 3, pendingCount: 0, repliedCount: 1, doneCount: 1, retryCount: 2, unexpectedCount: 0 });
    expect((done.doneCount as number) + (done.retryCount as number) + (done.unexpectedCount as number)).toBe(3);
  });

  it("U-2：ログの対応づけ：正常・未完了・予約失敗の 3 リクエストで、未完了を 1 件だけ数える", async () => {
    await handler(webhookRequest(webhookBody([textEvent("ダミー本文-U2-a")])));
    await runAfter(); // 正常
    await handler(webhookRequest(webhookBody([textEvent("ダミー本文-U2-b")])));
    dropAfter(); // 未完了
    afterControl.throwOnSchedule = true;
    await handler(webhookRequest(webhookBody([textEvent("ダミー本文-U2-c")]))); // 予約失敗（after.failed で別に数える）
    const logs = parsedLogs();
    const result = incompleteAfterRequests(logs);
    expect(result).toMatchObject({ scheduled: 2, completed: 1 });
    expect(result.incomplete).toHaveLength(1);
    expect(logs.filter((l) => l.event === "after.failed" && l.reason === "after_schedule_failed")).toHaveLength(1);
  });

  it("U-3：requestId は受信ごとに異なる UUID で、利用者のデータ（本文・userId・webhookEventId）を含まない。同じリクエストのログは同じ値", async () => {
    const [a, b] = [textEvent("ダミー本文-U3-a"), textEvent("ダミー本文-U3-b")];
    await handler(webhookRequest(webhookBody([a])));
    await handler(webhookRequest(webhookBody([b])));
    await runAfter();
    const ids = logsOf("webhook.received").map((l) => l.requestId as string);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      for (const v of [a.webhookEventId, b.webhookEventId, DUMMY_USER_ID]) expect(id.includes(String(v))).toBe(false);
    }
    const ofA = parsedLogs().filter((l) => l.webhookEventId === a.webhookEventId);
    expect(ofA.length).toBeGreaterThan(0);
    for (const l of ofA) expect(l.requestId).toBe(ids[0]);
  });
});

describe("3-10 そのほか（route）", () => {
  it("N-S1：署名の不正・JSON の不正では after を予約せず、DB を呼ばない", async () => {
    const body = webhookBody([textEvent("ダミー本文-NS1")]);
    expect((await handler(webhookRequest(body, { signature: sign("other") }))).status).toBe(401);
    const broken = "{broken";
    expect((await handler(webhookRequest(broken, { signature: sign(broken) }))).status).toBe(400);
    expect(afterControl.scheduled).toBe(0);
    expect(db.calls).toHaveLength(0);
  });

  it("N-W1：正常な 1 件の応答は 1,500ms 未満（模擬環境。実環境の応答時間は保証しない）", async () => {
    const { res, ms } = await timed(webhookBody([textEvent("ダミー本文-NW1")]));
    expect(res.status).toBe(200);
    expect(ms).toBeLessThan(1500);
    await runAfter();
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});
