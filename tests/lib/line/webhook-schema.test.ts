import { describe, expect, it } from "vitest";
import { classifyEvent, parseWebhookBody } from "@/lib/line/webhook-schema";
import { followEvent, stickerEvent, textEvent, unsupportedMessageEvent } from "../../helpers";

describe("parseWebhookBody", () => {
  it("events が配列なら受け入れる（空配列も可）", () => {
    expect(parseWebhookBody({ events: [] })).toEqual({ ok: true, events: [] });
    expect(parseWebhookBody({ destination: "U", events: [1, 2] })).toEqual({ ok: true, events: [1, 2] });
  });

  it.each([
    ["events がない", { destination: "U" }],
    ["events が null", { events: null }],
    ["events がオブジェクト", { events: {} }],
    ["events が文字列", { events: "x" }],
    ["本文が配列", []],
    ["本文が数値", 123],
    ["本文が null", null],
  ])("J2-J4: %s → 不正", (_label, value) => {
    expect(parseWebhookBody(value)).toEqual({ ok: false });
  });
});

describe("classifyEvent", () => {
  it("active のテキストで replyToken があれば返信対象", () => {
    const ev = textEvent("ダミー本文-schema-1");
    const result = classifyEvent(ev);
    expect(result.kind).toBe("text");
    if (result.kind === "text") {
      expect(result.text).toBe("ダミー本文-schema-1");
      expect(result.replyToken).toBe(ev.replyToken);
      expect(result.meta).toMatchObject({ eventType: "message", messageType: "text", isRedelivery: false });
      // meta に本文・replyToken・userId を含めない
      expect(JSON.stringify(result.meta)).not.toContain("ダミー本文");
      expect(JSON.stringify(result.meta)).not.toContain("dummy-reply-token");
    }
  });

  it.each([
    ["standby", () => textEvent("ダミー本文-schema-2", { mode: "standby" }), "standby_mode"],
    ["mode なし", () => ({ ...textEvent("ダミー本文-schema-3"), mode: undefined }), "invalid_mode"],
    ["未知のメッセージ種別", () => unsupportedMessageEvent(), "not_text"],
    ["replyToken なしのスタンプ", () => ({ ...stickerEvent(), replyToken: null }), "no_reply_token"],
    ["follow", () => followEvent(), "not_message"],
    ["group のテキスト", () => ({ ...textEvent("ダミー本文-schema-g"), source: { type: "group", groupId: "Cdummygroup" } }), "not_user_chat"],
    ["room のテキスト", () => ({ ...textEvent("ダミー本文-schema-r"), source: { type: "room", roomId: "Rdummyroom" } }), "not_user_chat"],
    ["未知の送信元のテキスト", () => ({ ...textEvent("ダミー本文-schema-u"), source: { type: "somethingNew" } }), "not_user_chat"],
    ["送信元なしのテキスト", () => ({ ...textEvent("ダミー本文-schema-n"), source: undefined }), "not_user_chat"],
    ["送信元が null", () => ({ ...textEvent("ダミー本文-schema-0"), source: null }), "not_user_chat"],
    ["送信元が配列", () => ({ ...textEvent("ダミー本文-schema-a"), source: [] }), "not_user_chat"],
    ["group のスタンプ（送信元の判定がテキスト判定より先）", () => ({ ...stickerEvent(), source: { type: "group", groupId: "Cdummygroup" } }), "not_user_chat"],
    ["group の join（メッセージ判定が送信元判定より先）", () => ({ ...followEvent(), type: "join", source: { type: "group", groupId: "Cdummygroup" } }), "not_message"],
    ["replyToken なし", () => textEvent("ダミー本文-schema-4", { replyToken: null }), "no_reply_token"],
    ["replyToken が空", () => textEvent("ダミー本文-schema-5", { replyToken: "" }), "no_reply_token"],
    ["本文が空", () => ({ ...textEvent("ダミー本文-schema-6"), message: { type: "text", text: "" } }), "empty_text"],
    ["本文が5001文字", () => ({ ...textEvent("ダミー本文-schema-7"), message: { type: "text", text: "あ".repeat(5001) } }), "text_too_long"],
  ])("%s → 返信しない（%s）", (_label, make, reason) => {
    const result = classifyEvent(make());
    expect(result).toMatchObject({ kind: "skip", reason });
  });

  it.each(["sticker", "image", "video", "audio", "file", "location"])("%s → 定型案内の対象（nonText、本文は空）", (type) => {
    const ev: Record<string, unknown> = { ...stickerEvent(), message: { id: "100004", type } };
    const result = classifyEvent(ev);
    expect(result).toMatchObject({ kind: "text", nonText: true, text: "", replyToken: ev.replyToken, meta: { messageType: type } });
  });

  it("source.type が user なら userId がなくても返信対象（返信は userId を使わない。現在の仕様）", () => {
    const ev = { ...textEvent("ダミー本文-schema-nouid"), source: { type: "user" } };
    expect(classifyEvent(ev).kind).toBe("text");
  });

  it("本文がちょうど5000文字なら返信対象", () => {
    const ev = { ...textEvent("ダミー本文-schema-8"), message: { type: "text", text: "あ".repeat(5000) } };
    expect(classifyEvent(ev).kind).toBe("text");
  });

  it.each([["文字列", "x"], ["null", null], ["type なし", { mode: "active" }], ["type が数値", { type: 1 }]])(
    "E4: 形の不正なイベント（%s）は invalid",
    (_label, value) => {
      expect(classifyEvent(value)).toEqual({ kind: "invalid" });
    },
  );

  it("未知のイベント種別・メッセージ種別は other としてメタ情報に入る", () => {
    const result = classifyEvent({ type: "somethingNew", mode: "active", message: { type: "hologram" } });
    expect(result).toMatchObject({ kind: "skip", meta: { eventType: "other", messageType: "other" } });
  });
});
