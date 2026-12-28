/**
 * STEP3-④ F2・F4：DB の承認（bot_list_approvals）による自動回答と、対応待ちの記録・オーナー通知。
 * 模擬 Supabase・模擬 LINE（reply・push）・模擬の分類器のみ（外部通信なし）。データはすべて架空。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiClassifyResult, FaqClassifier } from "@/lib/ai/faq-classifier";
import { createCatalogLoader } from "@/lib/answer/catalog-loader";
import { STAFF_TEXT, UNAVAILABLE_TEXT } from "@/lib/answer/templates";
import { pushText } from "@/lib/line/push";
import { replyText } from "@/lib/line/reply";
import type { HandoffDeps } from "@/lib/notify/handoff";
import { ownerNotifyText } from "@/lib/notify/handoff";
import { loadHandoffDeps } from "@/lib/notify/config";
import { callRpc } from "@/lib/supabase/rpc";
import { type ProcessDeps, type ReplyEventInput, handoffReasonFor } from "@/lib/webhook/process-reply-event";
import { C2_LIMITS, TimeBudget } from "@/lib/webhook/time-budget";
import { processOne, runAll } from "../../c2-process-helpers";
import { TEST_FAQS, TEST_MENUS, approveAll } from "../../answer-fixtures";
import { FAKE_SECRET_KEY, FAKE_SUPABASE_URL, FakeSupabase, LINE_PUSH_URL, installFetchRouter } from "../../fake-supabase";
import { DUMMY_TOKEN, dummyEventId, logsOf, markSensitive, okResponse } from "../../helpers";

const config = { baseUrl: FAKE_SUPABASE_URL, secretKey: FAKE_SECRET_KEY };
const OWNER = "U" + "0123456789abcdef".repeat(2); // 架空の形式だけのユーザー ID
const PARKING = TEST_FAQS.find((f) => f.id === 5)!;
const CUT_PRICE_FAQ = TEST_FAQS.find((f) => f.id === 3)!;

let db: FakeSupabase;
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];
let pushFetch: ReturnType<typeof installFetchRouter>["pushFetch"];
let pushStatus: number | "throw";

beforeEach(async () => {
  db = new FakeSupabase();
  pushStatus = 200;
  ({ lineFetch, pushFetch } = installFetchRouter(
    db,
    () => okResponse(),
    () => {
      if (pushStatus === "throw") throw new TypeError("network");
      return new Response(null, { status: pushStatus });
    },
  ));
  db.approvals = await approveAll();
});

function deps(opts: { ai?: FaqClassifier | null; handoff?: HandoffDeps | null } = {}): ProcessDeps {
  const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => callRpc(name, args, { config, timeoutMs });
  const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs);
  return {
    rpc,
    limits: C2_LIMITS,
    reply: (replyToken, text, timeoutMs) => replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs }),
    budget,
    monotonicNow: () => performance.now(),
    wallNow: () => Date.now(),
    // 本番の route と同じく、承認は DB から取得する（approvedEntries を渡さない）
    catalog: createCatalogLoader({ rpc, budget }),
    ai: opts.ai ?? null,
    handoff: opts.handoff === undefined ? loadHandoffDeps(DUMMY_TOKEN, { LINE_OWNER_USER_ID: OWNER }) : opts.handoff,
  };
}

function input(text: string): ReplyEventInput {
  const id = dummyEventId();
  return {
    replyToken: markSensitive(`dummy-reply-token-${id}`),
    text: markSensitive(text),
    meta: { eventType: "message", messageType: "text", webhookEventId: id, isRedelivery: false },
    webhookEventId: id,
    timestamp: Date.now(),
  };
}

const sentTexts = () => lineFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).messages[0].text as string);
const pushBodies = () => pushFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as { to: string; messages: { text: string }[] });

describe("F2：DB の承認で自動回答する", () => {
  it("承認済みの FAQ は登録どおりの回答。承認は毎回 DB から取得する", async () => {
    expect(await processOne(input(PARKING.question), deps())).toBe("done");
    expect(sentTexts()).toEqual([PARKING.answer]);
    expect(db.callsOf("bot_list_approvals")).toHaveLength(1);
    expect(db.handoffs.size).toBe(0); // 自動回答できたものは対応待ちにしない
  });

  it("承認が 0 件（取り消し後を含む）→ スタッフ確認の案内。対応待ちとして記録する", async () => {
    db.approvals = [];
    await processOne(input(PARKING.question), deps());
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect([...db.handoffs.values()]).toMatchObject([{ reason: "staff", status: "open" }]);
  });

  it("編集後（内容が変わりハッシュが一致しない）→ 自動回答しない", async () => {
    db.faqs = db.faqs.map((f) => (f.id === PARKING.id ? { ...f, answer: f.answer + "（変更）" } : f));
    await processOne(input(PARKING.question), deps());
    expect(sentTexts()).toEqual([STAFF_TEXT]);
  });

  it("料金の変更 → メニューの料金の回答も、それを requires に持つ料金の FAQ も止まる（DB の絞り込みが漏れても止まる）", async () => {
    db.menus = db.menus.map((m) => (m.name === "カット" ? { ...m, price_yen: 5000 } : m));
    // 承認の一覧は変更前のまま（DB 側の版の絞り込みが無かったと仮定しても、ハッシュの照合で止まること）
    await processOne(input(CUT_PRICE_FAQ.question), deps());
    await processOne(input("カットの料金はいくらですか"), deps());
    await processOne(input("カットはいくらですか"), deps());
    expect(sentTexts()).toEqual([STAFF_TEXT, STAFF_TEXT, STAFF_TEXT]);
    expect(sentTexts().join()).not.toContain("4,400");
    // 変更していないメニューは答える
    await processOne(input("パーマはいくらですか"), deps());
    expect(sentTexts()[3]).toContain("8,800円");
  });

  it.each([
    ["HTTP 500", () => new Response(JSON.stringify({ code: "XX000", message: "x" }), { status: 500 })],
    ["形式が不正", () => new Response(JSON.stringify([{ kind: "faq", sha256: "zz", requires: [], approved_on: "2026-12-23" }]), { status: 200 })],
    ["余分な列", () => new Response(JSON.stringify([{ kind: "menu", sha256: "a".repeat(64), requires: null, approved_on: "2026-12-23", extra: 1 }]), { status: 200 })],
  ])("承認の一覧の取得に失敗（%s）→ 自動回答しない（安全側）", async (_label, response) => {
    db.hook = (name) => (name === "bot_list_approvals" ? response() : undefined);
    await processOne(input(PARKING.question), deps());
    expect(sentTexts()).toEqual([UNAVAILABLE_TEXT]);
    expect(logsOf("catalog.loaded")).toMatchObject([{ catalogResult: expect.stringMatching(/^(http|unexpected_response)$/) }]);
    expect([...db.handoffs.values()]).toMatchObject([{ reason: "unavailable" }]);
  });

  it("AI 経由でも、未承認の FAQ は候補にならず送られない（分類器が ID を返しても使わない）", async () => {
    const parkingHash = (await approveAll([PARKING], [])).map((e) => e.sha256)[0];
    db.approvals = (await approveAll()).filter((e) => e.sha256 !== parkingHash);
    const ai = vi.fn<FaqClassifier>(async (): Promise<AiClassifyResult> => ({ kind: "selected", id: PARKING.id }));
    await processOne(input("車を停める場所はありますか"), deps({ ai }));
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(sentTexts().join()).not.toContain("駐車場があります");
    // 候補に入らないため、AI は呼ばれない
    expect(ai).not.toHaveBeenCalled();
  });

  it("AI 経由：承認済みなら登録どおりの回答（同じ承認の規則）", async () => {
    const ai = vi.fn<FaqClassifier>(async (): Promise<AiClassifyResult> => ({ kind: "selected", id: PARKING.id }));
    await processOne(input("車を停める場所はありますか"), deps({ ai }));
    expect(sentTexts()).toEqual([PARKING.answer]);
  });
});

describe("F4：対応待ちの記録とオーナー通知", () => {
  it("記録するのはイベント ID と分類だけ。通知は固定の文で、顧客の本文を含めない", async () => {
    db.approvals = [];
    const text = "ダミー本文-F4-電話090-0000-0000";
    await processOne(input(text), deps());
    expect([...db.handoffs.values()]).toEqual([{ reason: "staff", status: "open", receivedAt: expect.any(Number), notifiedAt: expect.any(Number) }]);
    expect(pushBodies()).toEqual([{ to: OWNER, messages: [{ type: "text", text: ownerNotifyText(1) }] }]);
    expect(JSON.stringify(pushBodies())).not.toContain("ダミー本文");
    const headers = new Headers((pushFetch.mock.calls[0][1] as RequestInit).headers);
    expect(headers.get("x-line-retry-key")).toBe(db.notifications[0].token);
    expect(logsOf("notify.finished")).toMatchObject([{ notifyResult: "sent", status: 200, openCount: 1 }]);
  });

  it("1 時間に 1 回まで：同時に 3 件でも通知は 1 回。通知されなかった分も対応待ちに残る", async () => {
    db.approvals = [];
    const r = await runAll([input("ダミーA"), input("ダミーB"), input("ダミーC")], deps());
    expect(r.done).toBe(3);
    expect(pushFetch).toHaveBeenCalledTimes(1);
    expect(db.handoffs.size).toBe(3);
    expect([...db.handoffs.values()].every((h) => h.status === "open")).toBe(true);
    // 1 時間以内の次の対応待ち → 送らない
    await processOne(input("ダミーD"), deps());
    expect(pushFetch).toHaveBeenCalledTimes(1);
    expect(logsOf("notify.skipped").at(-1)).toMatchObject({ reason: "notify_not_acquired" });
    // 1 時間後 → 未通知の分を含む件数で 1 回
    db.offsetMs = 3600_001;
    await processOne(input("ダミーE"), deps());
    expect(pushFetch).toHaveBeenCalledTimes(2);
    expect(pushBodies()[1].messages[0].text).toBe(ownerNotifyText(5));
  });

  it.each([
    [500, "unknown"],
    [429, "rejected"],
    [401, "rejected"],
    [409, "unknown"],
    ["throw", "unknown"],
  ] as const)("送信の結果 %s → %s と記録し、送れたとは扱わない（通知済みにしない）", async (status, expected) => {
    db.approvals = [];
    pushStatus = status;
    await processOne(input("ダミー"), deps());
    expect(sentTexts()).toEqual([STAFF_TEXT]); // 返信には影響しない
    expect(db.notifications.map((n) => n.result)).toEqual([expected]);
    expect([...db.handoffs.values()][0].notifiedAt).toBeNull();
    expect(pushFetch).toHaveBeenCalledTimes(1); // 自動の再試行はしない
  });

  it("通知先が未設定・形式不正 → 送らない（記録はする）", async () => {
    db.approvals = [];
    for (const env of [{}, { LINE_OWNER_USER_ID: "owner" }]) {
      await processOne(input("ダミー"), deps({ handoff: loadHandoffDeps(DUMMY_TOKEN, env) }));
    }
    expect(pushFetch).not.toHaveBeenCalled();
    expect(db.handoffs.size).toBe(2);
    expect(logsOf("notify.skipped").map((l) => l.reason)).toEqual(["missing_owner_id", "invalid_owner_id"]);
  });

  it("同じイベントの記録は 1 件だけ（2 回目は通知もしない）", async () => {
    db.approvals = [];
    const ev = input("ダミー");
    await db.handle(`${FAKE_SUPABASE_URL}/rest/v1/rpc/record_handoff`, {
      method: "POST",
      headers: { apikey: FAKE_SECRET_KEY },
      body: JSON.stringify({ p_event_id: ev.webhookEventId, p_reason: "staff" }),
    });
    await processOne(ev, deps());
    expect(db.handoffs.size).toBe(1);
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("記録に失敗しても返信の結果は変わらない", async () => {
    db.approvals = [];
    db.hook = (name) => (name === "record_handoff" ? new Response("{}", { status: 500 }) : undefined);
    expect(await processOne(input("ダミー"), deps())).toBe("done");
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(logsOf("handoff.recorded")).toMatchObject([{ recorded: false, reason: "handoff_failed" }]);
    expect(pushFetch).not.toHaveBeenCalled();
  });

  it("handoff を渡さない場合は記録しない（従来どおり）", async () => {
    db.approvals = [];
    await processOne(input("ダミー"), deps({ handoff: null }));
    expect(db.callsOf("record_handoff")).toHaveLength(0);
  });
});

describe("部品", () => {
  it("対応待ちの分類", () => {
    expect(handoffReasonFor("answer", true)).toBeNull();
    expect(handoffReasonFor("greeting", true)).toBeNull();
    expect(handoffReasonFor("clarify", true)).toBeNull();
    expect(handoffReasonFor("staff", true)).toBe("staff");
    expect(handoffReasonFor("unavailable", true)).toBe("unavailable");
    expect(handoffReasonFor("answer", false)).toBe("reply_failed");
    expect(handoffReasonFor("answer", "not_attempted")).toBe("not_replied");
  });

  it("pushText：宛先・再試行キーの形式が不正なら送らない。リダイレクトを拒否する", async () => {
    const f = vi.fn(async () => new Response(null, { status: 200 }));
    expect(await pushText({ to: "Ubad", text: "x", accessToken: "t", retryKey: crypto.randomUUID(), timeoutMs: 100, fetchImpl: f })).toEqual({ result: "rejected" });
    expect(await pushText({ to: OWNER, text: "x", accessToken: "t", retryKey: "k", timeoutMs: 100, fetchImpl: f })).toEqual({ result: "rejected" });
    expect(f).not.toHaveBeenCalled();
    expect(await pushText({ to: OWNER, text: "x", accessToken: "t", retryKey: crypto.randomUUID(), timeoutMs: 100, fetchImpl: f })).toEqual({ result: "sent", status: 200 });
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe("error");
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe(LINE_PUSH_URL);
  });

  it("テスト用データの前提（料金・所要時間の FAQ は requires を持つ）", async () => {
    const entries = await approveAll();
    expect(entries.filter((e) => e.kind === "faq" && e.requires).length).toBe(3);
    expect(TEST_MENUS.length).toBe(5);
  });
});
