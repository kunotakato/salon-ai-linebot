/**
 * Webhook × 重複処理防止の結合テスト（②-D2）。模擬 Supabase・模擬 LINE のみ（外部通信なし）
 * ②-D4 C2：回答処理は after() で行う。POST は「応答を受け取ってから after を実行する」手順（settled）で呼ぶ。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as handler } from "@/app/api/webhook/route";
import { afterControl, runAfter, settled } from "../../after-harness";
import { FakeSupabase, installFetchRouter, setSupabaseEnv } from "../../fake-supabase";
import { capturedLogs, logsOf, okResponse, setLineEnv, sign, textEvent, unsupportedMessageEvent, webhookBody, webhookRequest } from "../../helpers";

const POST = settled(handler);

let db: FakeSupabase;
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];
let unexpected: string[];

beforeEach(() => {
  setLineEnv();
  setSupabaseEnv();
  db = new FakeSupabase();
  ({ lineFetch, unexpected } = installFetchRouter(db, () => okResponse()));
});

const replyTokens = () => lineFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).replyToken as string);

describe("重複受信・同時受信・再送", () => {
  it("同じ Webhook を 2 回受信 → 2 回目は duplicate_succeeded で返信しない（どちらも 200）", async () => {
    const body = webhookBody([textEvent("ダミー本文-dup")]);
    expect((await POST(webhookRequest(body))).status).toBe(200);
    expect((await POST(webhookRequest(body))).status).toBe(200);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("event.claim").map((l) => l.claimResult)).toEqual(["claimed", "duplicate_succeeded"]);
  });

  it("同じイベントを同時に受信 → 返信は 1 回だけ（もう一方は in_progress で 503）", async () => {
    const body = webhookBody([textEvent("ダミー本文-concurrent")]);
    const statuses = (await Promise.all([POST(webhookRequest(body)), POST(webhookRequest(body))])).map((r) => r.status).sort();
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual([200, 503]);
  });

  it("6 件以上：1 回目は 5 件返信して 503 → 再送（isRedelivery）で処理済みを飛ばし残りを返信して 200。合計で全件・重複なし", async () => {
    const events = Array.from({ length: 7 }, (_, i) => textEvent(`ダミー本文-redeliver-${i}`));
    const first = await POST(webhookRequest(webhookBody(events)));
    expect(first.status).toBe(503);
    expect(lineFetch).toHaveBeenCalledTimes(5);

    const redelivered = events.map((e) => ({ ...e, deliveryContext: { isRedelivery: true } }));
    const second = await POST(webhookRequest(webhookBody(redelivered)));
    expect(second.status).toBe(200);
    expect(lineFetch).toHaveBeenCalledTimes(7);
    expect(new Set(replyTokens()).size).toBe(7);
    expect(logsOf("event.claim").filter((l) => l.claimResult === "duplicate_succeeded")).toHaveLength(5);
  });

  it("返信対象以外（未知の種別）と混在：返信対象以外は DB を使わない", async () => {
    const res = await POST(webhookRequest(webhookBody([unsupportedMessageEvent(), textEvent("ダミー本文-mixed")])));
    expect(res.status).toBe(200);
    expect(db.callsOf("claim_event")).toHaveLength(1);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});

describe("HTTP ステータス", () => {
  it("Supabase 障害（claim が 503）→ 返信しない（DB を経由しない返信に切り替えない）・503", async () => {
    db.hook = () => new Response("{}", { status: 503 });
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-db-down")])));
    expect(res.status).toBe(503);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(afterControl.scheduled).toBe(0); // C2：claim に成功したものがなければ after を予約しない
  });

  it("1 件は処理済み・1 件は他の処理が処理中 → 503（やり直しが 1 件でもあれば 503）", async () => {
    const a = textEvent("ダミー本文-a");
    const b = textEvent("ダミー本文-b");
    await POST(webhookRequest(webhookBody([a])));
    db.execute("claim_event", { p_event_id: b.webhookEventId, p_event_timestamp: new Date().toISOString() });
    const res = await POST(webhookRequest(webhookBody([a, b])));
    expect(res.status).toBe(503);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });

  it("返信の失敗・結果の未確定は 200（自動で再返信しない）", async () => {
    ({ lineFetch } = installFetchRouter(db, () => new Response(null, { status: 500 })));
    const e = textEvent("ダミー本文-line-500");
    expect((await POST(webhookRequest(webhookBody([e])))).status).toBe(200);
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "unknown", reply_outcome: "unknown" });
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["SUPABASE_URL なし", "SUPABASE_URL", "", "config.missing_env"],
    ["SUPABASE_SECRET_KEY なし", "SUPABASE_SECRET_KEY", "", "config.missing_env"],
    ["SUPABASE_URL が http", "SUPABASE_URL", "http://testonlyfakeprojectx.supabase.co", "config.invalid_env"],
  ])("%s → 返信せず 500・通信しない", async (_label, name, value, logEvent) => {
    vi.stubEnv(name, value);
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-noconfig")])));
    expect(res.status).toBe(500);
    expect(db.calls).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf(logEvent)).toHaveLength(1);
  });

  it("Supabase の設定がなくても、返信対象がなければ 200（LINE の検証用 events: [] を含む）", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect((await POST(webhookRequest(webhookBody([])))).status).toBe(200);
    expect((await POST(webhookRequest(webhookBody([unsupportedMessageEvent()])))).status).toBe(200);
  });

  it("署名が不正なら 401 で、DB を呼ばない", async () => {
    const body = webhookBody([textEvent("ダミー本文-badsig")]);
    const res = await POST(webhookRequest(body, { signature: sign("other body") }));
    expect(res.status).toBe(401);
    expect(db.calls).toHaveLength(0);
    expect(afterControl.scheduled).toBe(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("発生から 20 分を過ぎたイベントは、DB に記録せず返信もしない（200）", async () => {
    const e = { ...textEvent("ダミー本文-old"), timestamp: Date.now() - 21 * 60_000 };
    expect((await POST(webhookRequest(webhookBody([e])))).status).toBe(200);
    expect(db.calls).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });

  it("webhookEventId のないテキストには返信しない（重複を判定できないため。200）", async () => {
    const e = textEvent("ダミー本文-noid");
    delete (e as Record<string, unknown>).webhookEventId;
    expect((await POST(webhookRequest(webhookBody([e])))).status).toBe(200);
    expect(db.calls).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });
});

describe("時間予算（模擬環境の測定。実環境の応答時間は保証しない）", () => {
  // 【C2 で期待値を変更】以前は 500ms で claim を打ち切り、2 秒未満で 503。C2 では応答は 1,800ms 未満の 503 で、
  // claim の通信は応答で打ち切らず、after で受信から 5 秒まで同じ結果を待ってから打ち切る（呼び直さない）
  it("DB が応答しない場合も 1,800ms 未満で 503。claim は after で受信から 5 秒まで待って打ち切り、返信しない", { timeout: 10_000 }, async () => {
    db.hook = () => "hang";
    const started = performance.now();
    const res = await handler(webhookRequest(webhookBody([textEvent("ダミー本文-hang-1"), textEvent("ダミー本文-hang-2")])));
    expect(res.status).toBe(503);
    expect(performance.now() - started).toBeLessThan(1800);
    await runAfter();
    const total = performance.now() - started;
    expect(total).toBeGreaterThanOrEqual(4800);
    expect(total).toBeLessThan(6500);
    expect(db.callsOf("claim_event")).toHaveLength(2); // 各イベント 1 回だけ
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("claim.pending_resolved").map((l) => l.rpcKind)).toEqual(["timeout", "timeout"]);
  });

  // 【C2 で期待値を変更】返信は応答の後。返信のタイムアウトは 1 秒から返信の上限 5 秒に変わる
  it("LINE が応答しない場合も、返信の前に 1,800ms 未満で 200（返信は 5 秒で打ち切り、unknown として記録）", { timeout: 10_000 }, async () => {
    ({ lineFetch } = installFetchRouter(
      db,
      (_input, init) => new Promise((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })),
    ));
    const e = textEvent("ダミー本文-line-hang");
    const started = performance.now();
    const res = await handler(webhookRequest(webhookBody([e])));
    expect(res.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1800);
    expect(lineFetch).not.toHaveBeenCalled(); // 応答の時点ではまだ返信していない
    await runAfter();
    expect(performance.now() - started).toBeGreaterThanOrEqual(4800);
    expect(lineFetch).toHaveBeenCalledTimes(1);
    expect(db.rows.get(e.webhookEventId as string)).toMatchObject({ status: "unknown", error_code: "reply_timeout" });
  });
});

describe("ログの安全性", () => {
  it("受付番号・replyToken・本文・userId・キーがログに出ない／想定外の宛先へ通信しない", async () => {
    await POST(webhookRequest(webhookBody([textEvent("ダミー本文-log-1"), textEvent("ダミー本文-log-2")])));
    const tokens = [...db.rows.values()].map((r) => r.claim_token);
    expect(tokens).toHaveLength(2);
    for (const line of capturedLogs) for (const t of tokens) expect(line.includes(t)).toBe(false);
    expect(unexpected).toEqual([]);
    // replyToken・本文・userId・キーは markSensitive 済み（tests/setup.ts が全ログを確認）
  });
});
