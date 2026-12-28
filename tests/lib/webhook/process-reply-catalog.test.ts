/**
 * ②-D3：返信文の判定と、一覧取得の共有を組み込んだ処理の流れ（設計書 3 章・6 章・7 章・8-5）。
 * 模擬 Supabase・模擬 LINE のみ（外部通信なし）。データはすべて架空。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { type CatalogSource, catalogFailReason, createCatalogLoader } from "@/lib/answer/catalog-loader";
import { GREETING_TEXT, STAFF_TEXT, UNAVAILABLE_TEXT } from "@/lib/answer/templates";
import { replyText } from "@/lib/line/reply";
import { type RpcErrorKind, callRpc } from "@/lib/supabase/rpc";
import type { ProcessDeps, ReplyEventInput } from "@/lib/webhook/process-reply-event";
import { BUDGET, C2_LIMITS, TimeBudget } from "@/lib/webhook/time-budget";
import { processOne, runAll } from "../../c2-process-helpers";
import { TEST_FAQS, approveAll } from "../../answer-fixtures";
import { FAKE_SECRET_KEY, FAKE_SUPABASE_URL, FakeSupabase, installFetchRouter } from "../../fake-supabase";
import { DUMMY_TOKEN, capturedLogs, dummyEventId, logsOf, markSensitive, okResponse, parsedLogs } from "../../helpers";

const config = { baseUrl: FAKE_SUPABASE_URL, secretKey: FAKE_SECRET_KEY };
const LIST = ["bot_list_active_faqs", "bot_list_active_menus"];

let db: FakeSupabase;
let clock: { t: number };
let lineFetch: ReturnType<typeof installFetchRouter>["lineFetch"];
let approved: unknown[];
/** 返信に渡されたタイムアウト・RPC に渡されたタイムアウト */
let replyTimeouts: number[];
let rpcTimeouts: { name: string; timeoutMs: number }[];

beforeEach(async () => {
  db = new FakeSupabase();
  clock = { t: 0 };
  replyTimeouts = [];
  rpcTimeouts = [];
  ({ lineFetch } = installFetchRouter(db, () => okResponse()));
  approved = await approveAll();
});

function deps(overrides: Partial<ProcessDeps> = {}): ProcessDeps {
  const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => {
    rpcTimeouts.push({ name, timeoutMs });
    return callRpc(name, args, { config, timeoutMs });
  };
  // ②-D4 C2：claim の後の処理は after の中で、受信から 25 秒の予算を共有する
  const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs, () => clock.t);
  return {
    rpc,
    limits: C2_LIMITS,
    reply: (replyToken, text, timeoutMs) => {
      replyTimeouts.push(timeoutMs);
      return replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs });
    },
    budget,
    monotonicNow: () => clock.t,
    wallNow: () => Date.now(),
    catalog: createCatalogLoader({ rpc, budget, approvedEntries: approved }),
    ...overrides,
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

/** 受信から after の期限（25 秒）までの時間 */
const DEADLINE = C2_LIMITS.afterDeadlineMs;
const sentTexts = () => lineFetch.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).messages[0].text as string);
const listCalls = () => db.calls.filter((c) => LIST.includes(c.name)).length;
const row = (e: ReplyEventInput) => db.rows.get(e.webhookEventId as string);

describe("流れと呼び出しの順（設計書 3-1・8-6 B2）", () => {
  it("一覧が必要な経路：claim → 一覧 2 関数（並行）→ begin → 返信 1 回 → finish。受信した文を返さない", async () => {
    const e = input(TEST_FAQS[0].question);
    expect(await processOne(e, deps())).toBe("done");
    const names = db.calls.map((c) => c.name);
    expect(names[0]).toBe("claim_event");
    expect(new Set(names.slice(1, 3))).toEqual(new Set(LIST));
    expect(names.slice(3)).toEqual(["begin_reply", "finish_reply"]);
    expect(sentTexts()).toEqual([TEST_FAQS[0].answer]);
    expect(sentTexts()).not.toContain(e.text);
    // error_code に判定の種類を入れない（承認事項 h）
    expect(row(e)).toMatchObject({ status: "succeeded", reply_outcome: "sent", error_code: null });
  });

  it.each([
    ["あいさつ", "こんにちは", GREETING_TEXT],
    ["個別判断", "カラーでかぶれたことがあります", STAFF_TEXT],
    ["空", "？？", STAFF_TEXT],
  ])("%s：一覧を取得せず、claim → begin → finish を通る", async (_label, text, expected) => {
    await processOne(input(text), deps());
    expect(db.calls.map((c) => c.name)).toEqual(["claim_event", "begin_reply", "finish_reply"]);
    expect(sentTexts()).toEqual([expected]);
  });

  it("承認済み一覧が空 → 一覧を取得せずに staff", async () => {
    approved = [];
    await processOne(input(TEST_FAQS[0].question), deps());
    expect(listCalls()).toBe(0);
    expect(sentTexts()).toEqual([STAFF_TEXT]);
  });

  it("処理済み（duplicate）だけの再送 → 一覧を取得しない", async () => {
    const e = input(TEST_FAQS[0].question);
    await processOne(e, deps());
    db.calls.length = 0;
    await runAll([e], deps());
    expect(db.calls.map((c) => c.name)).toEqual(["claim_event"]);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });

  it("DB の障害（claim の失敗）→ 判定も一覧の取得もせず、返信しない", async () => {
    db.hook = (name) => (name === "claim_event" ? new Response("{}", { status: 503 }) : undefined);
    expect(await processOne(input(TEST_FAQS[0].question), deps())).toBe("retry");
    expect(listCalls()).toBe(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });
});

describe("一覧取得の共有（設計書 3-2・8-5）", () => {
  it("同じ Webhook の 5 件で、取得は 1 回だけ。各イベントに対応する answer を返す", async () => {
    const events = TEST_FAQS.slice(0, 5).map((f) => input(f.question));
    const result = await runAll(events, deps());
    expect(result.retry).toBe(0);
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(1);
    expect(db.callsOf("bot_list_active_menus")).toHaveLength(1);
    const byToken = new Map(lineFetch.mock.calls.map(([, init]) => {
      const b = JSON.parse((init as RequestInit).body as string);
      return [b.replyToken, b.messages[0].text];
    }));
    events.forEach((e, i) => expect(byToken.get(e.replyToken)).toBe(TEST_FAQS[i].answer));
    expect(logsOf("catalog.loaded")).toHaveLength(1);
  });

  it("並行して同時に get() を呼んでも取得は 1 回で、同じ結果を返す", async () => {
    const loader = deps().catalog;
    const results = await Promise.all([loader.get(), loader.get(), loader.get()]);
    expect(listCalls()).toBe(2);
    expect(results[0]).toBe(results[1]);
    expect(results[0].ok).toBe(true);
  });

  it("正常に取得して 0 件 → staff（失敗ではない）", async () => {
    db.faqs = [];
    db.menus = [];
    await processOne(input(TEST_FAQS[0].question), deps());
    expect(sentTexts()).toEqual([STAFF_TEXT]);
    expect(logsOf("catalog.loaded")).toMatchObject([{ catalogResult: "ok", faqCount: 0, menuCount: 0 }]);
  });

  it("keywords に null の要素がある FAQ → 一覧全体が失敗（unexpected_response）→ unavailable（本番の経路）", async () => {
    db.faqs[0].keywords = ["営業時間", null as unknown as string];
    const e = input(TEST_FAQS[4].question);
    await processOne(e, deps());
    expect(sentTexts()).toEqual([UNAVAILABLE_TEXT]);
    expect(logsOf("reply.succeeded")).toMatchObject([{ decision: "unavailable", unavailableCause: "unexpected_response" }]);
    expect(logsOf("catalog.loaded")).toMatchObject([{ level: "warn", catalogResult: "unexpected_response" }]);
    expect(row(e)).toMatchObject({ status: "succeeded", reply_outcome: "sent" });
  });

  it.each([
    ["faqs だけ失敗（HTTP 503）", "bot_list_active_faqs", () => new Response("{}", { status: 503 }), "http"],
    ["menus だけ失敗（HTTP 503）", "bot_list_active_menus", () => new Response("{}", { status: 503 }), "http"],
    ["権限エラー", "bot_list_active_menus", () => new Response(JSON.stringify({ code: "42501", message: "x" }), { status: 403 }), "rpc_error"],
    ["応答しない", "bot_list_active_faqs", () => "hang" as const, "timeout"],
  ])("%s → unavailable（%s）。同じ Webhook の中で取得し直さない", async (_label, target, response, reason) => {
    db.hook = (name) => (name === target ? response() : undefined);
    const events = [input(TEST_FAQS[0].question), input(TEST_FAQS[1].question)];
    await runAll(events, deps());
    expect(sentTexts()).toEqual([UNAVAILABLE_TEXT, UNAVAILABLE_TEXT]);
    expect(db.callsOf(target)).toHaveLength(1);
    expect(logsOf("reply.succeeded").map((l) => l.unavailableCause)).toEqual([reason, reason]);
  });

  it("reason の変換（RpcError.kind → reason）", () => {
    const table: Record<RpcErrorKind, string> = {
      timeout: "timeout", network: "network", server: "http", unexpected_response: "unexpected_response",
      auth: "rpc_error", not_allowed: "rpc_error", config: "rpc_error", invalid_input: "rpc_error",
    };
    for (const [kind, reason] of Object.entries(table)) {
      expect(catalogFailReason({ kind: kind as RpcErrorKind } as Parameters<typeof catalogFailReason>[0])).toBe(reason);
    }
  });

  // 【C2 で期待値を変更（境界の値）】期限は受信から 25 秒
  it("時間不足なら開始しない（time_budget_exhausted）。後から呼んだ側にも同じ失敗を返し、取得し直さない", async () => {
    const d = deps();
    clock.t = DEADLINE - BUDGET.afterCatalogReserve - 99; // 残り 799ms：timeoutFor(3000, 700) は 99ms で null
    const first = await d.catalog.get();
    clock.t = 0;
    const second = await d.catalog.get();
    expect(first).toEqual({ ok: false, reason: "time_budget_exhausted" });
    expect(second).toBe(first);
    expect(listCalls()).toBe(0);
  });

  it("get() は例外を投げない（RPC の呼び出しが例外 → index_error）", async () => {
    const loader = createCatalogLoader({
      rpc: () => { throw new Error("想定外"); },
      budget: new TimeBudget(1800, () => clock.t),
      approvedEntries: approved,
    });
    await expect(loader.get()).resolves.toEqual({ ok: false, reason: "index_error" });
  });

  // 【C2 で期待値を変更】一覧の上限は 400ms → 3,000ms、予算は受信から 25 秒
  it("一覧のタイムアウトは timeoutFor(3000, 700) で決め、2 関数に同じ値を渡す", async () => {
    const d = deps(); // 予算は作った時点から数える
    expect(BUDGET.catalogCap).toBe(3000);
    clock.t = 1000; // 残り 24,000ms → min(3000, 24000 − 700) = 3000
    await d.catalog.get();
    clock.t = 0;
    const d2 = deps(); // 予算は作った時点（0）から数える
    clock.t = DEADLINE - 2200; // 残り 2,200ms → min(3000, 2200 − 700) = 1500
    await d2.catalog.get();
    expect(rpcTimeouts.filter((r) => LIST.includes(r.name)).map((r) => r.timeoutMs)).toEqual([3000, 3000, 1500, 1500]);
  });
});

describe("一覧の取得時間の記録（②-D4 Q9）", () => {
  it("catalog.loaded の durationMs は、取得と照合表の作成の時間（ミリ秒の整数）だけを記録する", async () => {
    db.hook = (name) => {
      if (name === "bot_list_active_faqs") clock.t += 250;
      return undefined;
    };
    const d = deps();
    clock.t = 100; // Webhook の開始から 100ms 後に取得を始める
    await d.catalog.get();
    const [loaded] = logsOf("catalog.loaded");
    expect(loaded.durationMs).toBe(250);
    expect(Number.isInteger(loaded.durationMs)).toBe(true);
  });

  it("時間不足で開始しない場合は 0", async () => {
    const d = deps();
    clock.t = DEADLINE; // 【C2 で値を変更】期限は受信から 25 秒
    await d.catalog.get();
    expect(logsOf("catalog.loaded")).toMatchObject([{ catalogResult: "time_budget_exhausted", durationMs: 0 }]);
  });
});

describe("一覧の失敗と begin（設計書 6-1・15-1 L-7）", () => {
  it("一覧の取得に失敗し、begin が成立 → unavailable を 1 回送り、finish を記録する", async () => {
    db.hook = (name) => (name === "bot_list_active_faqs" ? new Response("{}", { status: 500 }) : undefined);
    const e = input(TEST_FAQS[0].question);
    expect(await processOne(e, deps())).toBe("done");
    expect(sentTexts()).toEqual([UNAVAILABLE_TEXT]);
    expect(row(e)).toMatchObject({ status: "succeeded", reply_outcome: "sent" });
  });

  // 【C2 で期待値を変更（説明）】処理層の結果は retry のまま。route ではすでに 200 を返している（after の中のため）。
  // C2 では claim の時点で枠を決めるため、「枠を戻す」の確認は処理層のこのテストからは外す（process-reply-event.test.ts の枠のテストで確認）
  it("一覧の取得に失敗し、begin も失敗 → 何も送らず retry（処理権を返す。C2：route の応答は 200）", async () => {
    db.hook = (name) => (name === "bot_list_active_faqs" || name === "begin_reply" ? new Response("{}", { status: 503 }) : undefined);
    expect(await processOne(input(TEST_FAQS[0].question), deps())).toBe("retry");
    expect(lineFetch).not.toHaveBeenCalled();
    expect(db.callsOf("end_without_reply")).toHaveLength(1); // 処理権を返す
  });

  it("一覧が必要な経路で begin_denied（null）→ 返信せず retry", async () => {
    db.hook = (name) =>
      name === "begin_reply" ? new Response("null", { status: 200, headers: { "content-type": "application/json" } }) : undefined;
    expect(await processOne(input(TEST_FAQS[0].question), deps())).toBe("retry");
    expect(listCalls()).toBe(2);
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("event.not_replied")).toMatchObject([{ reason: "begin_denied" }]);
  });

  it("判定で例外 → unavailable（decide_exception）を送り、finish を記録する", async () => {
    const throwing: CatalogSource = { hasApproved: () => true, get: () => { throw new Error("想定外"); } };
    const e = input(TEST_FAQS[0].question);
    await processOne(e, deps({ catalog: throwing }));
    expect(sentTexts()).toEqual([UNAVAILABLE_TEXT]);
    expect(logsOf("reply.succeeded")).toMatchObject([{ decision: "unavailable", unavailableCause: "decide_exception" }]);
    expect(logsOf("event.recorded")).toMatchObject([{ recorded: true, decision: "unavailable", unavailableCause: "decide_exception" }]);
    expect(JSON.stringify(parsedLogs())).not.toContain("想定外");
  });
});

// 【C2 で置き換え】以前は「claim 500・一覧 400・begin 300 → 返信 300ms」（予算 1,800ms）。
// C2 では claim の後の処理は受信から 25 秒の予算を共有するため、begin が終わった時点の残り時間で境界を作り直す
describe("時間予算（設計書 6-2・C2 テスト設計 2-4。模擬の時計）", () => {
  function slowDb(beginEndsAt: number) {
    db.hook = (name) => {
      if (name === "claim_event") clock.t += 500;
      if (name === "bot_list_active_faqs") clock.t += 400; // 2 関数は並行なので、片方だけで 400ms 進める
      if (name === "begin_reply") clock.t = beginEndsAt;
      return undefined;
    };
  }

  it("begin が受信から 24,000ms で終わる → 返信のタイムアウトは 700ms（残り 1,000 − 記録 300）で、送る", async () => {
    slowDb(DEADLINE - 1000);
    await processOne(input(TEST_FAQS[0].question), deps());
    expect(replyTimeouts).toEqual([700]);
    expect(sentTexts()).toEqual([TEST_FAQS[0].answer]);
  });

  it("それより遅れれば（受信から 24,401ms）送らない（返信の最短 300ms に足りない。reply_deadline_exceeded）", async () => {
    slowDb(DEADLINE - 599);
    await processOne(input(TEST_FAQS[0].question), deps());
    expect(lineFetch).not.toHaveBeenCalled();
    expect(logsOf("event.not_replied")).toMatchObject([{ reason: "reply_deadline_exceeded" }]);
  });

  // 【C2 で期待値を変更（境界の値）】
  it("一覧の取得で残りが減ると、begin を呼ばない（返信と記録の時間を確保できない）", async () => {
    db.hook = (name) => {
      // 【C2 で値を変更】期限は受信から 25 秒。残り 600ms（begin に必要な 100＋300＋300 に足りない）
      if (name === "bot_list_active_faqs") clock.t = DEADLINE - 600; // 想定より遅い（タイムアウトの判定とは別に、時計だけを進める）
      return undefined;
    };
    expect(await processOne(input(TEST_FAQS[0].question), deps())).toBe("retry");
    expect(db.callsOf("begin_reply")).toHaveLength(0);
    expect(lineFetch).not.toHaveBeenCalled();
  });
});

describe("ログ（設計書 7 章・15-1 L-3）", () => {
  it("decision は返信を試みた結果のログにだけ付け、event.not_replied には付けない", async () => {
    await processOne(input(TEST_FAQS[0].question), deps());
    db.hook = (name) =>
      name === "begin_reply" ? new Response("null", { status: 200, headers: { "content-type": "application/json" } }) : undefined;
    await processOne(input(TEST_FAQS[1].question), deps());
    expect(logsOf("reply.succeeded")).toMatchObject([{ decision: "answer" }]);
    expect(logsOf("event.recorded")).toMatchObject([{ decision: "answer" }]);
    for (const l of logsOf("event.not_replied")) expect(l.decision).toBeUndefined();
  });

  it("返信の失敗のログにも decision を付ける", async () => {
    ({ lineFetch } = installFetchRouter(db, () => new Response(null, { status: 400 })));
    await processOne(input("こんにちは"), deps());
    expect(logsOf("reply.failed")).toMatchObject([{ decision: "greeting" }]);
  });

  it("本文・返信文・FAQ やメニューの ID・文・名前・staff の理由を出さない。catalog.loaded は件数だけ", async () => {
    const events = [input(TEST_FAQS[0].question), input("カラーでかぶれたことがあります"), input("未登録の質問です")];
    await runAll(events, deps());
    const all = capturedLogs.join("\n");
    for (const f of TEST_FAQS) {
      expect(all.includes(f.answer)).toBe(false);
      expect(all.includes(f.question)).toBe(false);
    }
    for (const text of [STAFF_TEXT, "カット", "パーマ", "faqId", "menuId", "sensitive", "allergy"]) expect(all.includes(text)).toBe(false);
    const [loaded] = logsOf("catalog.loaded");
    expect(Object.keys(loaded).sort()).toEqual([
      "approvedFaqCount", "approvedMenuCount", "blockedKeyCount", "catalogResult", "collisionCount", "durationMs", "event",
      "faqCount", "invalidApprovalCount", "level", "menuCount", "paraphraseIgnoredCount",
    ]);
    // staff の理由（個別判断・未登録）は区別されない
    expect(logsOf("reply.succeeded").map((l) => l.decision).sort()).toEqual(["answer", "staff", "staff"]);
    for (const l of parsedLogs()) expect(l.droppedFields, "アプリが不正な値をロガーに渡しています").toBeUndefined();
  });
});

describe("重複・同時受信（②-D2 の維持）", () => {
  it("同時に処理しても、同じイベントへの返信は 1 回だけ（一覧が必要な経路）", async () => {
    const e = input(TEST_FAQS[0].question);
    await Promise.all([runAll([e], deps()), runAll([e], deps())]);
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });

  it("返信の後の再送では、返信も一覧の取得もしない", async () => {
    const e = input(TEST_FAQS[0].question);
    await runAll([e], deps());
    const spy = vi.fn();
    db.hook = (name) => {
      if (LIST.includes(name)) spy();
      return undefined;
    };
    await runAll([{ ...e, meta: { ...e.meta, isRedelivery: true } }], deps());
    expect(spy).not.toHaveBeenCalled();
    expect(lineFetch).toHaveBeenCalledTimes(1);
  });
});
