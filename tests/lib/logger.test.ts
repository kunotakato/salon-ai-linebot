import { describe, expect, it } from "vitest";
import { type LogFields, log, sanitizeLogFields } from "@/lib/logger";
import { DUMMY_SECRET, DUMMY_TOKEN, DUMMY_USER_ID, capturedLogs, markSensitive } from "../helpers";

const VALID_EVENT_ID = "01TESTEVENT000000000000LOG"; // 26文字
const SHORT_EVENT_ID = VALID_EVENT_ID.slice(0, 25); // 25文字
const LOWER_EVENT_ID = VALID_EVENT_ID.toLowerCase(); // 26文字・小文字
const VALID_REQUEST_ID = "00000000-0000-4000-8000-000000000000";

describe("sanitizeLogFields（許可リストと値の形式検証）", () => {
  it("正しい値はそのまま出力する", () => {
    const fields: LogFields = {
      event: "reply.failed",
      reason: "timeout",
      count: 3,
      webhookEventId: VALID_EVENT_ID,
      isRedelivery: false,
      eventType: "message",
      messageType: "text",
      status: 500,
      lineRequestId: VALID_REQUEST_ID,
      durationMs: 12,
      replyDurationMs: 7,
      missingEnv: "LINE_CHANNEL_SECRET",
    };
    expect(sanitizeLogFields(fields)).toEqual(fields);
  });

  it("許可されていない項目（秘密情報・個人情報）は出力しない", () => {
    const replyToken = markSensitive("dummy-reply-token-logger");
    const text = markSensitive("ダミー本文-logger");
    const fields = {
      event: "reply.succeeded",
      replyToken,
      userId: DUMMY_USER_ID,
      text,
      authorization: `Bearer ${DUMMY_TOKEN}`,
      signature: "dummy-signature",
      channelSecret: DUMMY_SECRET,
      error: new Error("boom"),
    } as unknown as LogFields;
    const out = sanitizeLogFields(fields);
    expect(out).toEqual({ event: "reply.succeeded", droppedFields: 7 });
  });

  it.each<[keyof LogFields, unknown]>([
    // 許可された項目に秘密情報・不適切な値を渡した場合
    ["webhookEventId", DUMMY_SECRET],
    ["webhookEventId", DUMMY_TOKEN],
    ["webhookEventId", DUMMY_USER_ID],
    ["webhookEventId", LOWER_EVENT_ID],
    ["webhookEventId", SHORT_EVENT_ID],
    ["lineRequestId", DUMMY_TOKEN],
    ["lineRequestId", "not-a-uuid"],
    ["reason", DUMMY_SECRET],
    ["reason", "ダミー本文"],
    ["eventType", DUMMY_USER_ID],
    ["messageType", "ダミー本文"],
    ["missingEnv", DUMMY_SECRET],
    ["count", -1],
    ["count", 1.5],
    ["count", Number.NaN],
    ["count", Number.POSITIVE_INFINITY],
    ["count", "3"],
    ["durationMs", -5],
    ["replyDurationMs", -1],
    ["replyDurationMs", 1.5],
    ["replyDurationMs", "7"],
    ["status", 99],
    ["status", 600],
    ["status", 200.5],
    ["isRedelivery", "true"],
    ["isRedelivery", 1],
    ["webhookEventId", { toString: () => VALID_EVENT_ID }],
    ["reason", () => "timeout"],
  ])("%s に不正な値（%s）を渡すと出力しない", (key, value) => {
    const out = sanitizeLogFields({ event: "event.skipped", [key]: value } as unknown as LogFields);
    expect(out).toEqual({ event: "event.skipped", droppedFields: 1 });
  });

  it("②-D3：判定の種類と一覧の集計は、決まった値・0 以上の整数だけ出力する", () => {
    const fields: LogFields = {
      event: "catalog.loaded",
      catalogResult: "ok",
      faqCount: 7,
      menuCount: 5,
      approvedFaqCount: 0,
      approvedMenuCount: 0,
      collisionCount: 0,
      paraphraseIgnoredCount: 0,
      blockedKeyCount: 0,
      invalidApprovalCount: 0,
    };
    expect(sanitizeLogFields(fields)).toEqual(fields);
    const reply: LogFields = { event: "reply.succeeded", decision: "unavailable", unavailableCause: "decide_exception" };
    expect(sanitizeLogFields(reply)).toEqual(reply);
  });

  it.each<[keyof LogFields, unknown]>([
    ["decision", "staff_sensitive"], // staff の理由の区別は出さない
    ["decision", "ダミー本文"],
    ["unavailableCause", "boom"],
    ["catalogResult", "auth"],
    ["faqCount", -1],
    ["blockedKeyCount", 1.5],
    ["invalidApprovalCount", "3"],
  ])("②-D3：%s に不正な値（%s）を渡すと出力しない", (key, value) => {
    const out = sanitizeLogFields({ event: "catalog.loaded", [key]: value } as unknown as LogFields);
    expect(out).toEqual({ event: "catalog.loaded", droppedFields: 1 });
  });

  it("②-D3：FAQ・メニューの ID や名前の項目は許可されていない", () => {
    const out = sanitizeLogFields({ event: "reply.succeeded", faqId: 1, menuId: 2, menuName: "カット", sensitiveCategory: "allergy" } as unknown as LogFields);
    expect(out).toEqual({ event: "reply.succeeded", droppedFields: 4 });
  });

  it("event が不正なら log.invalid に置き換える", () => {
    expect(sanitizeLogFields({ event: DUMMY_SECRET } as unknown as LogFields)).toEqual({
      event: "log.invalid",
      droppedFields: 1,
    });
  });

  it("undefined の項目は無視する（数に含めない）", () => {
    expect(sanitizeLogFields({ event: "webhook.received", status: undefined })).toEqual({ event: "webhook.received" });
  });
});

describe("log（出力）", () => {
  it("1行の JSON で出力し、level に応じた console メソッドを使う", () => {
    log("info", { event: "webhook.received", count: 1 });
    log("warn", { event: "webhook.rejected", reason: "invalid_signature" });
    log("error", { event: "event.failed", reason: "unexpected_error" });

    expect(capturedLogs).toHaveLength(3);
    expect(JSON.parse(capturedLogs[0])).toEqual({ level: "info", event: "webhook.received", count: 1 });
    expect(JSON.parse(capturedLogs[1])).toMatchObject({ level: "warn", reason: "invalid_signature" });
    expect(JSON.parse(capturedLogs[2])).toMatchObject({ level: "error", event: "event.failed" });
    for (const line of capturedLogs) expect(line).not.toContain("\n");
  });

  it("秘密情報を渡しても出力に含まれない", () => {
    log("info", { event: "reply.succeeded", webhookEventId: DUMMY_SECRET, lineRequestId: DUMMY_TOKEN } as LogFields);
    expect(capturedLogs).toHaveLength(1);
    expect(capturedLogs[0]).not.toContain(DUMMY_SECRET);
    expect(capturedLogs[0]).not.toContain(DUMMY_TOKEN);
    expect(JSON.parse(capturedLogs[0])).toEqual({ level: "info", event: "reply.succeeded", droppedFields: 2 });
  });
});
