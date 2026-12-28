import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as webhookRoute from "@/app/api/webhook/route";
import { POST as handler } from "@/app/api/webhook/route";
import { afterControl, runAfter, settled } from "../../after-harness";
import * as schema from "@/lib/line/webhook-schema";
import {
  DUMMY_SECRET,
  DUMMY_TOKEN,
  DUMMY_USER_ID,
  LINE_REPLY_URL,
  dummyEventId,
  followEvent,
  hangingFetch,
  infiniteStream,
  logsOf,
  markSensitive,
  okResponse,
  parsedLogs,
  setLineEnv,
  sign,
  sleep,
  stickerEvent,
  unsupportedMessageEvent,
  streamRequest,
  textEvent,
  webhookBody,
  webhookRequest,
} from "../../helpers";
import { NON_TEXT_TEXT, STAFF_TEXT, UNAVAILABLE_TEXT } from "@/lib/answer/templates";
import { TEST_FAQS, approveAll } from "../../answer-fixtures";
import { FakeSupabase, installFetchRouter, setSupabaseEnv } from "../../fake-supabase";

// classifyEvent は既定では本物を使い、同期例外のテストでだけ差し替える
vi.mock("@/lib/line/webhook-schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/line/webhook-schema")>();
  return { ...actual, classifyEvent: vi.fn(actual.classifyEvent) };
});
// STEP3-④：route は承認済み一覧を DB（模擬 DB の db.approvals。既定は空）から取得する
/** 承認済みの FAQ（answer が互いに異なる）の question と answer。返信の対応を確かめるために使う */
const faqQ = (i: number) => TEST_FAQS[i].question;
const faqA = (i: number) => TEST_FAQS[i].answer;
const actualSchema = await vi.importActual<typeof import("@/lib/line/webhook-schema")>("@/lib/line/webhook-schema");

const MB = 1024 * 1024;

/** ②-D4 C2：回答処理は after()。既存のテストは「応答を受け取ってから after を実行する」手順で呼ぶ */
const POST = settled(handler);

/** Reply API の fetch モックを設定し、呼び出し内容を返せるようにする */
function mockReplyFetch(impl: (body: { replyToken: string; messages: { text: string }[] }) => Promise<Response> | Response = () => okResponse()) {
  // Supabase 宛ては模擬 DB（②-D2）、LINE 宛ては impl に振り分ける。戻り値は LINE 宛ての呼び出しだけを記録する
  const { lineFetch } = installFetchRouter(db, (_input, init) => impl(JSON.parse(init?.body as string)));
  replyFetchMocks.push(lineFetch);
  return lineFetch;
}
/** LINE 宛てだけ応答しない（Supabase は模擬 DB が応答する） */
function mockHangingReply() {
  const hanging = hangingFetch();
  const { lineFetch } = installFetchRouter(db, (input, init) => hanging(input, init));
  return lineFetch;
}
let db: FakeSupabase;
const replyFetchMocks: ReturnType<typeof vi.fn>[] = [];
afterEach(() => {
  // すべての返信呼び出しが LINE Reply API の URL 宛てであること
  for (const mock of replyFetchMocks.splice(0)) {
    for (const [input] of mock.mock.calls) expect(input).toBe(LINE_REPLY_URL);
  }
});
function sentBodies(fetchMock: ReturnType<typeof mockReplyFetch>) {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as {
    replyToken: string;
    messages: { type: string; text: string }[];
  });
}

beforeEach(() => {
  setLineEnv();
  setSupabaseEnv();
  db = new FakeSupabase();
  db.approvals = [];
  vi.mocked(schema.classifyEvent).mockImplementation(actualSchema.classifyEvent);
});

describe("V1: 環境変数", () => {
  it.each([
    ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN"],
    ["LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET"],
  ])("%s が未設定なら 500、ログは変数名のみ", async (missing, present) => {
    vi.stubEnv(missing, "");
    const res = await POST(webhookRequest(webhookBody([])));
    expect(res.status).toBe(500);
    const logs = logsOf("config.missing_env");
    expect(logs).toEqual([{ level: "error", event: "config.missing_env", missingEnv: missing }]);
    expect(JSON.stringify(parsedLogs())).not.toContain(present === "LINE_CHANNEL_SECRET" ? DUMMY_SECRET : DUMMY_TOKEN);
  });

  it("両方未設定なら2件記録する", async () => {
    vi.stubEnv("LINE_CHANNEL_SECRET", "");
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "");
    const res = await POST(webhookRequest(webhookBody([])));
    expect(res.status).toBe(500);
    expect(logsOf("config.missing_env")).toHaveLength(2);
  });
});

describe("署名検証（401 で以降の処理をしない）", () => {
  const body = webhookBody([]);

  it.each([
    ["S3: 署名ヘッダーなし", null, "missing_signature"],
    ["S2: 誤った署名", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", "invalid_signature"],
    ["S5: 短い署名", "AAAA", "invalid_signature"],
    ["S6: Base64 として不正", "!!!!not*base64!!!!", "invalid_signature"],
  ])("%s → 401", async (_label, signature, reason) => {
    const res = await POST(webhookRequest(body, { signature }));
    expect(res.status).toBe(401);
    expect(logsOf("webhook.rejected")).toMatchObject([{ reason }]);
    expect(logsOf("webhook.received")).toHaveLength(0);
  });

  it("S4: 本文の改ざん（テキストイベントを含む）→ 401、返信しない", async () => {
    const original = webhookBody([textEvent("ダミー本文-tamper")]);
    const sig = sign(original);
    const tampered = original.replace("ダミー本文-tamper", "ダミー本文-tamperX");
    const res = await POST(webhookRequest(tampered, { signature: sig }));
    expect(res.status).toBe(401);
    // fetch は既定のモック（呼ばれたら setup の afterEach で失敗）のまま
  });

  it("署名が不正なら JSON 解析もしない（壊れた JSON でも 401）", async () => {
    const res = await POST(webhookRequest("{broken", { signature: "AAAA" }));
    expect(res.status).toBe(401);
  });
});

describe("JSON・構造の検証（署名は正しい）", () => {
  it.each([
    ["J1: 壊れた JSON", "{\"events\":["],
    ["J1: UTF-8 として不正なバイト列", new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])],
    ["J2: events がない", '{"destination":"U"}'],
    ["J3: events が null", '{"events":null}'],
    ["J3: events がオブジェクト", '{"events":{}}'],
    ["J3: events が文字列", '{"events":"x"}'],
    ["J4: 本文が配列", "[]"],
    ["J4: 本文が数値", "123"],
  ])("%s → 400", async (_label, body) => {
    const res = await POST(webhookRequest(body));
    expect(res.status).toBe(400);
  });

  it("J5: events: []（LINE の検証用）→ 200、返信しない", async () => {
    const res = await POST(webhookRequest(webhookBody([])));
    expect(res.status).toBe(200);
    expect(logsOf("webhook.received")).toMatchObject([{ count: 0 }]);
  });
});

describe("本文サイズ・読み取り", () => {
  it("Content-Length が1MB超なら本文を読まずに 413", async () => {
    const { stream, pulls } = infiniteStream(64 * 1024);
    const res = await POST(streamRequest(stream, { "content-length": String(MB + 1), "x-line-signature": "AAAA" }));
    expect(res.status).toBe(413);
    expect(pulls()).toBeLessThanOrEqual(1); // ストリーム生成時の先読み以外は読まない
  });

  it("Content-Length なしで1MB超 → 途中で中断して 413", async () => {
    const { stream, pulls } = infiniteStream(64 * 1024);
    const res = await POST(streamRequest(stream, { "x-line-signature": "AAAA" }));
    expect(res.status).toBe(413);
    expect(pulls()).toBeLessThanOrEqual(32); // 2MB を超えて読まない
    expect(logsOf("webhook.rejected")).toMatchObject([{ reason: "body_too_large" }]);
  });

  it("実際より小さい Content-Length でも、読み取り中に1MB超を検出して 413", async () => {
    const { stream } = infiniteStream(64 * 1024);
    const res = await POST(streamRequest(stream, { "content-length": "10", "x-line-signature": "AAAA" }));
    expect(res.status).toBe(413);
  });

  it("ちょうど1MBの本文は読み取り、署名検証に進む", async () => {
    const body = new Uint8Array(MB).fill(0x20); // 空白のみ（JSON としては不正）
    const res = await POST(webhookRequest(body));
    expect(res.status).toBe(400); // 署名は通過し、JSON 解析で 400
    expect(logsOf("webhook.rejected")).toMatchObject([{ reason: "invalid_json" }]);
  });

  it("1MB＋1バイトは 413", async () => {
    const body = new Uint8Array(MB + 1).fill(0x20);
    const res = await POST(webhookRequest(body));
    expect(res.status).toBe(413);
  });

  it("ストリーム途中での読み取り失敗 → 400（例外を外に出さない）", async () => {
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        n += 1;
        if (n === 1) controller.enqueue(new Uint8Array(10));
        else controller.error(new Error("dummy stream failure"));
      },
    });
    const res = await POST(streamRequest(stream, { "x-line-signature": "AAAA" }));
    expect(res.status).toBe(400);
    expect(logsOf("webhook.rejected")).toMatchObject([{ reason: "body_read_failed" }]);
  });
});

describe("イベント処理と返信", () => {
  it("E1: テキスト1件 → 正しい replyToken で1回返信（②-D3：承認済み一覧が空のためスタッフ確認の案内）、受信と返信を別々に記録", async () => {
    const fetchMock = mockReplyFetch();
    const ev = textEvent(faqQ(0));
    const res = await POST(webhookRequest(webhookBody([ev])));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${DUMMY_TOKEN}`);
    expect(sentBodies(fetchMock)).toEqual([{ replyToken: ev.replyToken, messages: [{ type: "text", text: STAFF_TEXT }] }]);
    // 【期待値の変更 STEP3-④】承認は DB にあるため、一覧と承認を 1 回ずつ取得する。承認が 0 件なのでスタッフ確認の案内
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(1);
    expect(db.callsOf("bot_list_active_menus")).toHaveLength(1);
    expect(db.callsOf("bot_list_approvals")).toHaveLength(1);
    // 対応待ちとして記録する（通知先が未設定のため通知はしない）
    expect([...db.handoffs.values()]).toMatchObject([{ reason: "staff", status: "open", notifiedAt: null }]);
    expect(logsOf("notify.skipped")).toMatchObject([{ reason: "missing_owner_id" }]);

    expect(logsOf("webhook.received")).toMatchObject([{ count: 1 }]);
    expect(logsOf("reply.succeeded")).toMatchObject([
      { eventType: "message", messageType: "text", status: 200, webhookEventId: ev.webhookEventId, decision: "staff" },
    ]);
  });

  it("E2/standby/replyToken なし/follow/mode なし → 返信しない", async () => {
    const events = [
      unsupportedMessageEvent(),
      textEvent("ダミー本文-standby", { mode: "standby" }),
      textEvent("ダミー本文-notoken", { replyToken: null }),
      followEvent(),
      { ...textEvent("ダミー本文-nomode"), mode: undefined },
    ];
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(200);
    expect(logsOf("event.skipped").map((l) => l.reason)).toEqual([
      "not_text",
      "standby_mode",
      "no_reply_token",
      "not_message",
      "invalid_mode",
    ]);
    // fetch は既定のモック（呼ばれたら失敗）のまま
  });

  it("E1-2（②-D3）：承認済みの FAQ の question → その answer を 1 回返信。一覧の取得は 1 回", async () => {
    db.approvals = await approveAll();
    const fetchMock = mockReplyFetch();
    const ev = textEvent(faqQ(4));
    const res = await POST(webhookRequest(webhookBody([ev])));
    expect(res.status).toBe(200);
    expect(sentBodies(fetchMock)).toEqual([{ replyToken: ev.replyToken, messages: [{ type: "text", text: faqA(4) }] }]);
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(1);
    expect(db.callsOf("bot_list_active_menus")).toHaveLength(1);
    expect(logsOf("reply.succeeded")).toMatchObject([{ decision: "answer" }]);
    expect(logsOf("catalog.loaded")).toMatchObject([{ catalogResult: "ok", faqCount: 7, menuCount: 5, approvedFaqCount: 7, approvedMenuCount: 5 }]);
  });

  // 【C2 で期待値を変更】以前は 503（LINE の再送で回復）。C2 では一覧の取得・begin は応答の後のため、応答は 200 で、
  // 処理権を返して after.completed の retry に数える。再送 OFF では返信されない（C2 の限界。C3 で対応）
  it("②-D3：一覧の取得に失敗し begin も失敗 → 何も送らず、処理権を返す（C2：応答は 200、after.completed の retry 1）", async () => {
    db.approvals = await approveAll();
    db.hook = (name) => (name === "bot_list_active_faqs" || name === "begin_reply" ? new Response("{}", { status: 503 }) : undefined);
    const fetchMock = mockReplyFetch();
    const ev = textEvent(faqQ(0));
    const res = await POST(webhookRequest(webhookBody([ev])));
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.callsOf("end_without_reply")).toHaveLength(1);
    expect(db.rows.get(ev.webhookEventId as string)).toMatchObject({ status: "processing", error_code: "begin_reply_failed", reply_attempted_at: null });
    expect(logsOf("after.completed")).toMatchObject([{ claimedCount: 1, retryCount: 1, doneCount: 0, repliedCount: 0 }]);
  });

  it("②-D3：一覧の取得に失敗し begin は成立 → unavailable を 1 回送って 200", async () => {
    db.approvals = await approveAll();
    db.hook = (name) => (name === "bot_list_active_menus" ? new Response("{}", { status: 500 }) : undefined);
    const fetchMock = mockReplyFetch();
    const ev = textEvent(faqQ(0));
    const res = await POST(webhookRequest(webhookBody([ev])));
    expect(res.status).toBe(200);
    expect(sentBodies(fetchMock)).toEqual([{ replyToken: ev.replyToken, messages: [{ type: "text", text: UNAVAILABLE_TEXT }] }]);
    expect(logsOf("catalog.loaded")).toMatchObject([{ catalogResult: "http" }]);
  });

  it("E3: テキスト・スタンプ・テキスト → 3回返信、replyToken と回答が対応（スタンプは定型案内。受信文をそのまま返さない。②-D3）", async () => {
    db.approvals = await approveAll();
    const fetchMock = mockReplyFetch();
    const a = textEvent(faqQ(0));
    const s = stickerEvent();
    const b = textEvent(faqQ(4));
    const res = await POST(webhookRequest(webhookBody([a, s, b])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const sent = sentBodies(fetchMock).map((x) => [x.replyToken, x.messages[0].text]);
    expect(sent).toEqual(
      expect.arrayContaining([
        [a.replyToken, faqA(0)],
        [s.replyToken, NON_TEXT_TEXT],
        [b.replyToken, faqA(4)],
      ]),
    );
    // 受信した本文を返信に含めない（Echo の廃止）
    expect(sentBodies(fetchMock).some((s) => s.messages[0].text === faqQ(0) || s.messages[0].text === faqQ(4))).toBe(false);
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(1); // 2 件で共有
  });

  it("E4: 形の不正なイベントはスキップし、他は処理する", async () => {
    const fetchMock = mockReplyFetch();
    const res = await POST(webhookRequest(webhookBody(["not-an-object", textEvent("ダミー本文-E4"), { type: 1 }])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logsOf("event.skipped").filter((l) => l.reason === "invalid_event")).toHaveLength(2);
  });

  it("E5: 1件の返信が失敗しても他の返信は成功し、200", async () => {
    const fail = textEvent("ダミー本文-E5-fail");
    const fetchMock = mockReplyFetch((b) =>
      b.replyToken === fail.replyToken ? new Response(null, { status: 500 }) : okResponse(),
    );
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-E5-a"), fail, textEvent("ダミー本文-E5-b")])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(logsOf("reply.succeeded")).toHaveLength(2);
    expect(logsOf("reply.failed")).toMatchObject([{ reason: "http_error", status: 500 }]);
  });

  it("M-B: 1件の分類で同期例外が起きても、他のイベントは処理され 200", async () => {
    const fetchMock = mockReplyFetch();
    const boom = { type: "message", mode: "active", marker: "throw-here" };
    vi.mocked(schema.classifyEvent).mockImplementation((event) => {
      if (typeof event === "object" && event !== null && "marker" in event) {
        throw new Error(`dummy sync failure ${DUMMY_SECRET}`);
      }
      return actualSchema.classifyEvent(event);
    });

    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-MB-a"), boom, textEvent("ダミー本文-MB-b")])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logsOf("event.failed")).toEqual([
      { level: "error", event: "event.failed", reason: "unexpected_error", count: 1 },
    ]);
    expect(logsOf("webhook.completed")).toHaveLength(1);
  });
});

describe("返信の失敗（R1〜R3）：200 を返し、再試行しない", () => {
  it("R1: HTTP 500 → reply.failed(http_error)、fetch は1回", async () => {
    const fetchMock = mockReplyFetch(() => new Response('{"message":"dummy upstream error"}', { status: 500 }));
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-R1")])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logsOf("reply.failed")).toMatchObject([{ reason: "http_error", status: 500 }]);
    expect(JSON.stringify(parsedLogs())).not.toContain("dummy upstream error");
  });

  it("R3: ネットワークエラー → reply.failed(network_error)、fetch は1回", async () => {
    const fetchMock = mockReplyFetch(() => {
      throw new TypeError(`fetch failed ${DUMMY_TOKEN}`);
    });
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-R3")])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(logsOf("reply.failed")).toMatchObject([{ reason: "network_error" }]);
  });

  // 【C2 で期待値を変更】返信のタイムアウトは 1 秒から返信の上限 5 秒へ。応答は返信を待たない
  it("R2: 応答しない → 約5秒でタイムアウト、fetch は各1回、Webhook は返信の前に 1,800ms 未満で 200", { timeout: 10_000 }, async () => {
    const fetchMock = mockHangingReply();
    const started = performance.now();
    const res = await handler(webhookRequest(webhookBody([textEvent("ダミー本文-R2-a"), textEvent("ダミー本文-R2-b")])));
    expect(res.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1800);
    await runAfter();
    const elapsed = performance.now() - started;

    expect(fetchMock).toHaveBeenCalledTimes(2); // 再試行しない
    expect(logsOf("reply.failed").map((l) => l.reason)).toEqual(["timeout", "timeout"]);
    expect(elapsed).toBeGreaterThanOrEqual(4800);
    expect(elapsed).toBeLessThan(6500);
  });
});

describe("上限（暫定値）", () => {
  it("返信上限：テキスト7件 → 5件だけ返信し、2件は未処理のまま 503（再送で処理できる。②-D2）", async () => {
    db.approvals = await approveAll();
    const fetchMock = mockReplyFetch();
    const events = Array.from({ length: 7 }, (_, i) => textEvent(faqQ(i)));
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    // 先頭の 5 件に、それぞれの replyToken で、その question の answer を返信する（②-D3）
    expect(sentBodies(fetchMock).map((b) => [b.replyToken, b.messages[0].text])).toEqual(
      expect.arrayContaining(events.slice(0, 5).map((e, i) => [e.replyToken, faqA(i)])),
    );
    expect(logsOf("event.deferred")).toEqual([{ level: "warn", event: "event.deferred", reason: "reply_limit", count: 2 }]);
    expect(db.callsOf("claim_event")).toHaveLength(5); // 6・7 件目は処理権も取らない
  });

  it("イベント上限：101件 → 100件だけ処理し、超過1件を集計ログに1行で記録", async () => {
    const events = Array.from({ length: 101 }, () => unsupportedMessageEvent());
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(200);
    expect(logsOf("webhook.received")).toMatchObject([{ count: 101 }]);
    const limitLogs = logsOf("event.skipped").filter((l) => l.reason === "event_limit");
    expect(limitLogs).toEqual([{ level: "warn", event: "event.skipped", reason: "event_limit", count: 1 }]);
    expect(logsOf("event.skipped").filter((l) => l.reason === "not_text")).toHaveLength(100);
  });

  it("イベント上限：ちょうど100件なら event_limit は記録しない", async () => {
    const res = await POST(webhookRequest(webhookBody(Array.from({ length: 100 }, () => unsupportedMessageEvent()))));
    expect(res.status).toBe(200);
    expect(logsOf("event.skipped").filter((l) => l.reason === "event_limit")).toHaveLength(0);
  });
});

describe("応答時間（モック環境。実際の LINE 通信の応答時間は保証しない）", () => {
  // 【C2 で期待値を変更】Webhook の応答は返信を待たない。返信 3 件は after の中で並列に処理する
  it("返信3件（各200ms）：Webhook は返信の前に応答し、after の中で並列に処理され 600ms 未満で終わる", async () => {
    const fetchMock = mockReplyFetch(async () => {
      await sleep(200);
      return okResponse();
    });
    const res = await handler(
      webhookRequest(webhookBody([textEvent("ダミー本文-T-a"), textEvent("ダミー本文-T-b"), textEvent("ダミー本文-T-c")])),
    );
    expect(res.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
    const started = performance.now();
    await runAfter();
    const elapsed = performance.now() - started;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(elapsed).toBeGreaterThanOrEqual(190);
    expect(elapsed).toBeLessThan(600);
  });
});

describe("L1: ログの安全性（全体の確認は tests/setup.ts の afterEach でも実施）", () => {
  it("利用者由来の不正な値（webhookEventId・種別）は route 経由でもログに出ない", async () => {
    const malicious = {
      ...stickerEvent(),
      type: "message",
      webhookEventId: DUMMY_TOKEN, // ULID でない（秘密情報らしき値）
      message: { type: `evil-${DUMMY_SECRET}` }, // 未知のメッセージ種別
    };
    const unknownType = { ...followEvent(), type: `evil-type-${DUMMY_SECRET}`, webhookEventId: "01testlowercase00000000000" };
    const res = await POST(webhookRequest(webhookBody([malicious, unknownType])));
    expect(res.status).toBe(200);

    const skipped = logsOf("event.skipped");
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toMatchObject({ reason: "not_text", eventType: "message", messageType: "other" });
    expect(skipped[0].webhookEventId).toBeUndefined();
    expect(skipped[1]).toMatchObject({ reason: "not_message", eventType: "other" });
    expect(skipped[1].webhookEventId).toBeUndefined();
    // 形式外の webhookEventId はロガーで破棄され、件数だけが残る
    expect(skipped.map((l) => l.droppedFields)).toEqual([1, 1]);
    expect(JSON.stringify(parsedLogs())).not.toContain("evil");
  });

  it("返信成功・失敗の混在時も、ログはすべて許可された項目だけ", async () => {
    let n = 0;
    mockReplyFetch(() => (++n % 2 === 0 ? new Response(null, { status: 400 }) : okResponse()));
    await POST(webhookRequest(webhookBody([textEvent("ダミー本文-L1-a"), stickerEvent(), textEvent("ダミー本文-L1-b")])));

    const allowed = new Set([
      "level", "event", "missingEnv", "reason", "count", "webhookEventId", "isRedelivery",
      "eventType", "messageType", "status", "lineRequestId", "durationMs", "replyDurationMs", "droppedFields",
      // ②-D2
      "claimResult", "attemptCount", "rpcName", "rpcKind", "rpcCommit", "pgCode", "replyStatus", "replyOutcome", "recorded",
      // ②-D3（判定の種類だけ。FAQ・メニューの ID や理由の区別は出さない）
      "decision", "unavailableCause",
      // ②-D4 C2（【期待値の追加】受信ごとの乱数・応答の前後・所要時間・after の件数。利用者のデータは含まない）
      "requestId", "phase", "rpcDurationMs", "beginDurationMs", "finishDurationMs",
      "claimedCount", "pendingCount", "repliedCount", "doneCount", "retryCount", "unexpectedCount",
      // STEP3-④（一覧の集計・対応待ちの分類。固定の値と件数だけ）
      "catalogResult", "faqCount", "menuCount", "approvedFaqCount", "approvedMenuCount", "collisionCount",
      "paraphraseIgnoredCount", "blockedKeyCount", "invalidApprovalCount", "handoffReason",
    ]);
    const logs = parsedLogs();
    expect(logs.length).toBeGreaterThan(0);
    for (const entry of logs) {
      for (const key of Object.keys(entry)) expect(allowed.has(key), `許可されていない項目: ${key}`).toBe(true);
      expect(entry.droppedFields, "アプリが不正な値をロガーに渡しています").toBeUndefined();
    }
  });
});

/** E-2 で追加：任意の種別・送信元のイベント（架空データ） */
function customEvent(fields: Record<string, unknown>): Record<string, unknown> {
  const replyToken = markSensitive(`dummy-reply-token-${dummyEventId()}`);
  return {
    mode: "active",
    timestamp: 1700000000000,
    webhookEventId: dummyEventId(),
    deliveryContext: { isRedelivery: false },
    replyToken,
    source: { type: "user", userId: DUMMY_USER_ID },
    ...fields,
  };
}

describe("E-2: HTTP メソッド（関数単体。実際の Next.js の HTTP 応答は別途確認）", () => {
  it("route は POST だけを公開し、GET/HEAD/OPTIONS/PUT/PATCH/DELETE は定義しない", () => {
    const exported = Object.keys(webhookRoute).sort();
    expect(exported).toEqual(["POST", "runtime"]);
    for (const method of ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      expect(method in webhookRoute, `${method} が定義されている`).toBe(false);
    }
  });
});

describe("E-2: メッセージ以外・テキスト以外のイベント（返信しない）", () => {
  it("unfollow / postback / join / leave / unsend → not_message、返信しない", async () => {
    const events = [
      customEvent({ type: "unfollow", replyToken: undefined }),
      customEvent({ type: "postback", postback: { data: "dummy-postback" } }),
      customEvent({ type: "join", source: { type: "group", groupId: markSensitive("Cdummygroup0000000000000000000001"), userId: DUMMY_USER_ID } }),
      customEvent({ type: "leave", replyToken: undefined, source: { type: "group", groupId: markSensitive("Cdummygroup0000000000000000000002") } }),
      customEvent({ type: "unsend", replyToken: undefined, unsend: { messageId: "100009" } }),
    ];
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(200);
    expect(logsOf("event.skipped").map((l) => [l.reason, l.eventType])).toEqual([
      ["not_message", "unfollow"],
      ["not_message", "postback"],
      ["not_message", "join"],
      ["not_message", "leave"],
      ["not_message", "unsend"],
    ]);
    expect(logsOf("reply.succeeded")).toHaveLength(0);
    // fetch は既定のモック（呼ばれたら失敗）のまま
  });

  it("画像・動画・音声・ファイル・位置情報 → 定型案内を 1 回ずつ返信（FAQ の判定・対応待ちの記録はしない）", async () => {
    db.approvals = await approveAll();
    const fetchMock = mockReplyFetch();
    const types = ["image", "video", "audio", "file", "location"];
    const events = types.map((type, i) => customEvent({ type: "message", timestamp: Date.now(), message: { id: `10010${i}`, type } }));
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(sentBodies(fetchMock).map((b) => b.messages[0].text)).toEqual(types.map(() => NON_TEXT_TEXT));
    expect(new Set(sentBodies(fetchMock).map((b) => b.replyToken)).size).toBe(5);
    expect(logsOf("event.skipped")).toHaveLength(0);
    expect(logsOf("reply.succeeded").map((l) => [l.messageType, l.decision])).toEqual(
      expect.arrayContaining(types.map((t) => [t, "non_text"])),
    );
    expect(db.callsOf("bot_list_active_faqs")).toHaveLength(0);
    expect(db.callsOf("claim_event")).toHaveLength(5); // 重複処理の防止（処理権）は通常どおり
  });

  it("未知のメッセージ種別 → not_text、返信しない", async () => {
    const res = await POST(webhookRequest(webhookBody([unsupportedMessageEvent()])));
    expect(res.status).toBe(200);
    expect(logsOf("event.skipped")).toMatchObject([{ reason: "not_text", messageType: "other" }]);
    expect(logsOf("reply.succeeded")).toHaveLength(0);
  });
});

describe("②-A: 個別チャットのみ応答（group・room・未知の送信元・送信元なしには返信しない）", () => {
  function textFrom(source: unknown, text: string): Record<string, unknown> {
    markSensitive(text);
    const fields: Record<string, unknown> = {
      type: "message",
      message: { id: "100201", type: "text", quoteToken: "dummy-quote", text },
    };
    const ev = customEvent(fields);
    if (source === undefined) delete ev.source;
    else ev.source = source;
    return ev;
  }

  it("group・room・未知の送信元・送信元なし・不正な送信元のテキスト → not_user_chat、返信しない", async () => {
    const groupId = markSensitive("Cdummygroup0000000000000000000003");
    const roomId = markSensitive("Rdummyroom00000000000000000000004");
    const events = [
      textFrom({ type: "group", groupId, userId: DUMMY_USER_ID }, "ダミー本文-group"),
      textFrom({ type: "room", roomId, userId: DUMMY_USER_ID }, "ダミー本文-room"),
      textFrom({ type: "unknown-source", userId: DUMMY_USER_ID }, "ダミー本文-unknown"),
      textFrom(undefined, "ダミー本文-nosource"),
      textFrom("user", "ダミー本文-badsource"),
      textFrom({ userId: DUMMY_USER_ID }, "ダミー本文-notype"),
    ];
    const res = await POST(webhookRequest(webhookBody(events)));
    expect(res.status).toBe(200);
    // fetch は既定のモック（呼ばれたら失敗）のまま＝返信していない
    expect(logsOf("event.skipped").map((l) => l.reason)).toEqual(Array(6).fill("not_user_chat"));
    expect(logsOf("reply.succeeded")).toHaveLength(0);
    expect(logsOf("reply.failed")).toHaveLength(0);
    // groupId・roomId・userId・本文はログに出ない（tests/setup.ts の afterEach でも確認）
    const all = JSON.stringify(parsedLogs());
    for (const v of [groupId, roomId, DUMMY_USER_ID, "ダミー本文-group", "ダミー本文-room"]) {
      expect(all).not.toContain(v);
    }
  });

  it("group のスタンプも not_user_chat（返信しない）", async () => {
    const ev = customEvent({
      type: "message",
      source: { type: "group", groupId: markSensitive("Cdummygroup0000000000000000000005"), userId: DUMMY_USER_ID },
      message: { id: "100203", type: "sticker", packageId: "1", stickerId: "1" },
    });
    const res = await POST(webhookRequest(webhookBody([ev])));
    expect(res.status).toBe(200);
    expect(logsOf("event.skipped")).toMatchObject([{ reason: "not_user_chat", eventType: "message", messageType: "sticker" }]);
  });

  it("個別チャット（source.type が user）のテキストには返信し、同じ Webhook 内の group は返信しない", async () => {
    db.approvals = await approveAll();
    const fetchMock = mockReplyFetch();
    const user = textEvent(faqQ(1));
    const group = textFrom({ type: "group", groupId: markSensitive("Cdummygroup0000000000000000000006"), userId: DUMMY_USER_ID }, "ダミー本文-group2");
    const res = await POST(webhookRequest(webhookBody([group, user])));
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchMock)).toEqual([{ replyToken: user.replyToken, messages: [{ type: "text", text: faqA(1) }] }]);
    expect(logsOf("event.skipped").map((l) => l.reason)).toEqual(["not_user_chat"]);
    expect(logsOf("reply.succeeded")).toHaveLength(1);
  });

  it("group の join / leave など message 以外は従来どおり not_message", async () => {
    const ev = customEvent({ type: "join", source: { type: "group", groupId: markSensitive("Cdummygroup0000000000000000000007") } });
    await POST(webhookRequest(webhookBody([ev])));
    expect(logsOf("event.skipped")).toMatchObject([{ reason: "not_message", eventType: "join" }]);
  });
});

describe("M-1: 時間の記録（durationMs：処理開始からの累積／replyDurationMs：返信関数の実行時間）", () => {
  it("返信成功：両方を記録し、replyDurationMs は返信関数の待ち時間を反映し、累積時間以下", async () => {
    mockReplyFetch(async () => {
      await sleep(200);
      return okResponse();
    });
    const res = await POST(webhookRequest(webhookBody([textEvent("ダミー本文-M1-ok")])));
    expect(res.status).toBe(200);

    const [ok] = logsOf("reply.succeeded");
    expect(typeof ok.replyDurationMs).toBe("number");
    expect(typeof ok.durationMs).toBe("number");
    expect(ok.replyDurationMs as number).toBeGreaterThanOrEqual(190);
    expect(ok.replyDurationMs as number).toBeLessThanOrEqual(ok.durationMs as number);
  });

  it("返信失敗（HTTP 500）：reply.failed にも両方を記録する", async () => {
    mockReplyFetch(() => new Response(null, { status: 500 }));
    await POST(webhookRequest(webhookBody([textEvent("ダミー本文-M1-ng")])));

    const [ng] = logsOf("reply.failed");
    expect(ng).toMatchObject({ reason: "http_error", status: 500 });
    expect(typeof ng.replyDurationMs).toBe("number");
    expect(ng.replyDurationMs as number).toBeLessThanOrEqual(ng.durationMs as number);
  });

  // 【C2 で期待値を変更】返信の上限は 5 秒（以前は 1 秒）
  it("返信失敗（タイムアウト）：replyDurationMs は約5秒", { timeout: 10_000 }, async () => {
    mockHangingReply();
    await POST(webhookRequest(webhookBody([textEvent("ダミー本文-M1-timeout")])));

    const [ng] = logsOf("reply.failed");
    expect(ng.reason).toBe("timeout");
    expect(ng.replyDurationMs as number).toBeGreaterThanOrEqual(4800);
    expect(ng.replyDurationMs as number).toBeLessThan(6000);
    expect(ng.replyDurationMs as number).toBeLessThanOrEqual(ng.durationMs as number);
  });

  it("返信しないイベントと完了ログには replyDurationMs を付けない", async () => {
    await POST(webhookRequest(webhookBody([unsupportedMessageEvent()])));
    expect(logsOf("event.skipped")[0]).not.toHaveProperty("replyDurationMs");
    expect(logsOf("webhook.completed")[0]).not.toHaveProperty("replyDurationMs");
    expect(logsOf("webhook.completed")[0]).toHaveProperty("durationMs");
    expect(afterControl.scheduled).toBe(0); // 返信対象がなければ after を予約しない
  });
});
