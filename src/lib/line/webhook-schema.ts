import { LOG_EVENT_TYPES, LOG_MESSAGE_TYPES } from "@/lib/logger";
import type { ClassifiedEvent, EventMeta, ParsedWebhookBody } from "./types";

/** LINE のテキストメッセージの最大文字数（Reply API の text 上限） */
const MAX_TEXT_LENGTH = 5000;

/** 定型案内を返すテキスト以外のメッセージ種別（未知の種別には返信しない） */
const NON_TEXT_REPLY_TYPES: ReadonlySet<string> = new Set(["sticker", "image", "video", "audio", "file", "location"]);

/** ログに出すイベント種別・メッセージ種別は既知の値だけ（それ以外は "other"） */
const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(LOG_EVENT_TYPES);
const KNOWN_MESSAGE_TYPES: ReadonlySet<string> = new Set(LOG_MESSAGE_TYPES);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 署名検証後の本文の構造を確認する。events が配列でなければ不正。 */
export function parseWebhookBody(value: unknown): ParsedWebhookBody {
  if (!isObject(value) || !Array.isArray(value.events)) {
    return { ok: false };
  }
  return { ok: true, events: value.events };
}

function toMeta(event: Record<string, unknown>, type: string): EventMeta {
  const meta: EventMeta = { eventType: KNOWN_EVENT_TYPES.has(type) ? type : "other" };

  // 形式（ULID）の検証はロガー側で行う。形式外の値はログに出ない
  if (typeof event.webhookEventId === "string") {
    meta.webhookEventId = event.webhookEventId;
  }
  if (isObject(event.deliveryContext) && typeof event.deliveryContext.isRedelivery === "boolean") {
    meta.isRedelivery = event.deliveryContext.isRedelivery;
  }
  if (isObject(event.message) && typeof event.message.type === "string") {
    meta.messageType = KNOWN_MESSAGE_TYPES.has(event.message.type) ? event.message.type : "other";
  }
  return meta;
}

/**
 * 個々のイベントを分類する。返信するのは次をすべて満たす場合だけ：
 * mode が "active"、type が "message"、source.type が "user"（個別チャット）、
 * message.type が "text"、replyToken が空でない文字列。
 * スタンプ・画像・動画・音声・ファイル・位置情報は、同じ条件で定型案内の対象（nonText。本文は扱わない）。
 * グループ・トークルーム・未知の送信元・送信元情報なしには返信しない（not_user_chat）。
 * 送信元の ID（userId・groupId・roomId）はログに出さない。
 */
export function classifyEvent(event: unknown): ClassifiedEvent {
  if (!isObject(event) || typeof event.type !== "string") {
    return { kind: "invalid" };
  }
  const meta = toMeta(event, event.type);

  if (event.mode === "standby") return { kind: "skip", reason: "standby_mode", meta };
  if (event.mode !== "active") return { kind: "skip", reason: "invalid_mode", meta };
  if (event.type !== "message") return { kind: "skip", reason: "not_message", meta };
  if (!isObject(event.source) || event.source.type !== "user") {
    return { kind: "skip", reason: "not_user_chat", meta };
  }
  if (isObject(event.message) && typeof event.message.type === "string" && NON_TEXT_REPLY_TYPES.has(event.message.type)) {
    if (typeof event.replyToken !== "string" || event.replyToken.length === 0) {
      return { kind: "skip", reason: "no_reply_token", meta };
    }
    return {
      kind: "text",
      replyToken: event.replyToken,
      text: "",
      nonText: true,
      meta,
      webhookEventId: event.webhookEventId,
      timestamp: event.timestamp,
    };
  }
  if (!isObject(event.message) || event.message.type !== "text") {
    return { kind: "skip", reason: "not_text", meta };
  }
  if (typeof event.replyToken !== "string" || event.replyToken.length === 0) {
    return { kind: "skip", reason: "no_reply_token", meta };
  }
  const text = event.message.text;
  if (typeof text !== "string" || text.length === 0) {
    return { kind: "skip", reason: "empty_text", meta };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return { kind: "skip", reason: "text_too_long", meta };
  }
  return {
    kind: "text",
    replyToken: event.replyToken,
    text,
    meta,
    webhookEventId: event.webhookEventId,
    timestamp: event.timestamp,
  };
}
