/**
 * STEP3-③：AI 分類を組み込んだ処理の流れ（設計書 3 章・7 章）。
 * 模擬 Supabase・模擬 LINE・模擬の分類器のみ（外部通信なし）。データはすべて架空。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiClassifyResult, FaqClassifier } from "@/lib/ai/faq-classifier";
import { createCatalogLoader } from "@/lib/answer/catalog-loader";
import { STAFF_TEXT } from "@/lib/answer/templates";
import { replyText } from "@/lib/line/reply";
import { callRpc } from "@/lib/supabase/rpc";
import { AI_CALL_CAP_MS, type ProcessDeps, type ReplyEventInput, decideReply } from "@/lib/webhook/process-reply-event";
import { BUDGET, C2_LIMITS, TimeBudget } from "@/lib/webhook/time-budget";
import { processOne } from "../../c2-process-helpers";
import { TEST_FAQS, approveAll } from "../../answer-fixtures";
import { FAKE_SECRET_KEY, FAKE_SUPABASE_URL, FakeSupabase, installFetchRouter } from "../../fake-supabase";
import { DUMMY_TOKEN, capturedLogs, dummyEventId, logsOf, markSensitive, okResponse } from "../../helpers";

const config = { baseUrl: FAKE_SUPABASE_URL, secretKey: FAKE_SECRET_KEY };
const PARKING = TEST_FAQS.find((f) => f.id === 5)!;

let db: FakeSupabase;
let clock: { t: number };
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];
let approved: unknown[];

beforeEach(async () => {
  db = new FakeSupabase();
  clock = { t: 0 };
  ({ lineFetch } = installFetchRouter(db, () => okResponse()));
  approved = await approveAll();
});

function classifier(result: AiClassifyResult | (() => Promise<AiClassifyResult>)) {
  return vi.fn<FaqClassifier>(async () => (typeof result === "function" ? result() : result));
}

function deps(ai: FaqClassifier | null): ProcessDeps {
  const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => callRpc(name, args, { config, timeoutMs });
  const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs, () => clock.t);
  return {
    rpc,
    limits: C2_LIMITS,
    reply: (replyToken, text, timeoutMs) => replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs }),
    budget,
    monotonicNow: () => clock.t,
    wallNow: () => Date.now(),
    catalog: createCatalogLoader({ rpc, budget, approvedEntries: approved }),
    ai,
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
const replyLog = () => logsOf("reply.succeeded")[0];

describe("AI を使う場合・使わない場合", () => {
  it("言い換え → AI が候補から選んだ FAQ の登録済みの answer を返す", async () => {
    const ai = classifier({ kind: "selected", id: 5 });
    expect(await processOne(input("車を停める場所はありますか"), deps(ai))).toBe("done");
    expect(ai).toHaveBeenCalledTimes(1);
    const [text, candidates] = ai.mock.calls[0];
    expect(text).toBe("車を停める場所はありますか");
    expect(candidates).toEqual([{ id: 5, question: PARKING.question }]);
    expect(sentTexts()).toEqual([PARKING.answer]);
    expect(replyLog()).toMatchObject({ decision: "answer", aiResult: "selected", aiCandidateCount: 1 });
    expect(db.calls.map((c) => c.name).slice(-2)).toEqual(["begin_reply", "finish_reply"]);
  });

  it("完全一致の文は AI を呼ばない（既存の判定を優先）", async () => {
    const ai = classifier({ kind: "selected", id: 1 });
    await processOne(input(PARKING.question), deps(ai));
    expect(ai).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([PARKING.answer]);
    expect(replyLog().aiResult).toBeUndefined();
  });

  it.each([
    ["個別判断の語（既存の staff）", "カラーでかぶれたことがあります"],
    ["予約・空き状況", "明日あいてますか"],
    ["個人情報のおそれ", "090-1234-5678 駐車場はありますか？教えて"],
    ["候補なし", "おすすめのシャンプーは"],
  ])("%s → AI を呼ばずに staff", async (_label, text) => {
    const ai = classifier({ kind: "selected", id: 5 });
    await processOne(input(text), deps(ai));
    expect(ai).not.toHaveBeenCalled();
    expect(sentTexts()).toEqual([STAFF_TEXT]);
  });

  it.each([
    ["none", { kind: "none" }, "none"],
    ["候補にない ID", { kind: "selected", id: 1 }, "invalid_id"],
    ["API の障害", { kind: "error", reason: "server" }, "server"],
    ["タイムアウト", { kind: "error", reason: "timeout" }, "timeout"],
    ["残高・予算", { kind: "error", reason: "billing" }, "billing"],
  ] as const)("AI の結果が %s → staff（aiResult=%s）", async (_label, result, aiResult) => {
    const ai = classifier(result as AiClassifyResult);
    await processOne(input("車を停める場所はありますか"), deps(ai));
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(replyLog()).toMatchObject({ decision: "staff", aiResult });
  });

  it("分類器が例外を投げても staff（unexpected）", async () => {
    const ai = vi.fn<FaqClassifier>(async () => {
      throw new Error("boom");
    });
    await processOne(input("車を停める場所はありますか"), deps(ai));
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(replyLog()).toMatchObject({ decision: "staff", aiResult: "unexpected" });
  });

  it("AI が無効（null）なら従来どおり staff で、aiResult を付けない", async () => {
    await processOne(input("車を停める場所はありますか"), deps(null));
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(replyLog().aiResult).toBeUndefined();
  });
});

describe("時間の予算（C2 の 25 秒の期限を守る）", () => {
  it("タイムアウトは上限 4,000ms 以下で、begin・返信・記録の時間を残す", async () => {
    const ai = classifier({ kind: "none" });
    await processOne(input("車を停める場所はありますか"), deps(ai));
    expect(ai.mock.calls[0][2]).toBe(AI_CALL_CAP_MS);
  });

  it("AI に使える時間がない（timeoutMs が null）→ AI を呼ばずに staff（time_budget_exhausted）", async () => {
    const ai = classifier({ kind: "selected", id: 5 });
    const d = deps(null);
    const decided = await decideReply("車を停める場所はありますか", d.catalog, { classify: ai, timeoutMs: () => null, now: () => clock.t });
    expect(ai).not.toHaveBeenCalled();
    expect(decided).toMatchObject({ decision: "staff", text: STAFF_TEXT, aiResult: "time_budget_exhausted", aiCandidateCount: 1 });
  });

  it("一覧の取得で時間を使った後は、残りから begin・返信・記録の分（700ms）を引いた値を AI に渡す", async () => {
    const ai = classifier({ kind: "none" });
    // 一覧の取得（FAQ の一覧）の間に時間が進み、残り 2,200ms になったとする
    db.hook = async (name) => {
      if (name === "bot_list_active_faqs") clock.t = C2_LIMITS.afterDeadlineMs - BUDGET.afterCatalogReserve - 1500;
      return undefined;
    };
    await processOne(input("車を停める場所はありますか"), deps(ai));
    expect(ai.mock.calls[0][2]).toBe(1500);
  });

  it("AI の待ち時間を含めても、返信が 1 回だけ送られる", async () => {
    const ai = classifier(async () => {
      clock.t += 3500;
      return { kind: "selected", id: 5 };
    });
    await processOne(input("車を停める場所はありますか"), deps(ai));
    expect(sentTexts()).toEqual([PARKING.answer]);
    expect(replyLog()).toMatchObject({ aiDurationMs: 3500 });
  });
});

describe("ログ", () => {
  it("本文・候補の質問文・選んだ ID をログに出さない", async () => {
    const ai = classifier({ kind: "selected", id: 5 });
    await processOne(input("車を停める場所はありますか"), deps(ai));
    const all = capturedLogs.join("\n");
    expect(all).not.toContain(PARKING.question);
    expect(all).not.toContain("車を停める");
    expect(all).not.toMatch(/"faqId"|"choice"/);
  });
});
