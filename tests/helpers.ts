/**
 * テスト用のダミーデータと補助関数（実在の値は一切使わない）
 */
import { createHmac } from "node:crypto";
import { vi } from "vitest";

export const DUMMY_SECRET = "test-dummy-channel-secret-0000";
export const DUMMY_TOKEN = "test-dummy-access-token-0000";
export const DUMMY_USER_ID = "U0000000000000000000000000dummy0";
export const WEBHOOK_URL = "http://127.0.0.1:3000/api/webhook";
export const LINE_REPLY_URL = "https://api.line.me/v2/bot/message/reply";

/** console 出力の収集先（tests/setup.ts が設定） */
export const capturedLogs: string[] = [];

/** ログに出てはいけない値（全テストの終了時に tests/setup.ts が確認） */
const BASE_SENSITIVE = [DUMMY_SECRET, DUMMY_TOKEN, DUMMY_USER_ID, "Bearer"];
export const sensitiveValues = new Set<string>(BASE_SENSITIVE);
export function resetSensitiveValues(): void {
  sensitiveValues.clear();
  for (const v of BASE_SENSITIVE) sensitiveValues.add(v);
}
export function markSensitive(value: string): string {
  sensitiveValues.add(value);
  return value;
}

/** 収集したログ（JSON 行）を解析して返す */
export function parsedLogs(): Record<string, unknown>[] {
  return capturedLogs.map((line) => JSON.parse(line) as Record<string, unknown>);
}
export function logsOf(event: string): Record<string, unknown>[] {
  return parsedLogs().filter((l) => l.event === event);
}

export function setLineEnv(): void {
  vi.stubEnv("LINE_CHANNEL_SECRET", DUMMY_SECRET);
  vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", DUMMY_TOKEN);
}

export function sign(body: string | Uint8Array, secret = DUMMY_SECRET): string {
  return markSensitive(createHmac("sha256", secret).update(body).digest("base64"));
}

type RequestOptions = { signature?: string | null; headers?: Record<string, string> };

/** 署名付き（既定）の Webhook リクエストを作る */
export function webhookRequest(body: string | Uint8Array, options: RequestOptions = {}): Request {
  const headers = new Headers({ "content-type": "application/json", ...options.headers });
  const signature = options.signature === undefined ? sign(body) : options.signature;
  if (signature !== null) headers.set("x-line-signature", signature);
  return new Request(WEBHOOK_URL, { method: "POST", headers, body: body as BodyInit });
}

/** ストリーム本文（Content-Length なし）のリクエストを作る */
export function streamRequest(stream: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
  return new Request(WEBHOOK_URL, {
    method: "POST",
    headers: new Headers(headers),
    body: stream,
    duplex: "half",
  } as RequestInit);
}

/** 指定サイズのチャンクを無限に返すストリーム（読まれたチャンク数を数える） */
export function infiniteStream(chunkSize: number): { stream: ReadableStream<Uint8Array>; pulls: () => number; cancelled: () => boolean } {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, pulls: () => pulls, cancelled: () => cancelled };
}

let eventSeq = 0;
/** ダミーの webhookEventId（ULID 形式：英大文字・数字26文字） */
export function dummyEventId(): string {
  eventSeq += 1;
  return `01TESTEVENT${String(eventSeq).padStart(15, "0")}`;
}

type EventOptions = { mode?: string; replyToken?: string | null; isRedelivery?: boolean };

/** テキストメッセージイベント（本文・replyToken は自動でログ禁止値に登録） */
export function textEvent(text: string, options: EventOptions = {}): Record<string, unknown> {
  markSensitive(text);
  const replyToken = options.replyToken === undefined ? `dummy-reply-token-${dummyEventId()}` : options.replyToken;
  if (replyToken) markSensitive(replyToken);
  return {
    type: "message",
    mode: options.mode ?? "active",
    timestamp: Date.now(),
    webhookEventId: dummyEventId(),
    deliveryContext: { isRedelivery: options.isRedelivery ?? false },
    ...(replyToken === null ? {} : { replyToken }),
    source: { type: "user", userId: DUMMY_USER_ID },
    message: { id: "100001", type: "text", quoteToken: "dummy-quote", text },
  };
}

/** 返信の対象外のメッセージ（未知の種別。not_text として扱われる）。返信しないイベントの代表として使う */
export function unsupportedMessageEvent(): Record<string, unknown> {
  return { ...stickerEvent(), message: { id: "100003", type: "hologram" } };
}

export function stickerEvent(): Record<string, unknown> {
  const replyToken = markSensitive(`dummy-reply-token-${dummyEventId()}`);
  return {
    type: "message",
    mode: "active",
    timestamp: Date.now(),
    webhookEventId: dummyEventId(),
    deliveryContext: { isRedelivery: false },
    replyToken,
    source: { type: "user", userId: DUMMY_USER_ID },
    message: { id: "100002", type: "sticker", packageId: "1", stickerId: "1" },
  };
}

export function followEvent(): Record<string, unknown> {
  const replyToken = markSensitive(`dummy-reply-token-${dummyEventId()}`);
  return {
    type: "follow",
    mode: "active",
    timestamp: Date.now(),
    webhookEventId: dummyEventId(),
    deliveryContext: { isRedelivery: false },
    replyToken,
    source: { type: "user", userId: DUMMY_USER_ID },
  };
}

export function webhookBody(events: unknown[]): string {
  return JSON.stringify({ destination: "Udummydestination", events });
}

/** Reply API 用の fetch モック（成功）。x-line-request-id はダミーの UUID */
export function okResponse(): Response {
  return new Response(null, {
    status: 200,
    headers: { "x-line-request-id": "00000000-0000-4000-8000-000000000000" },
  });
}

/** AbortSignal に従う「応答しない」fetch モック（実際のタイムアウト動作を再現） */
export function hangingFetch() {
  return vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return; // signal がなければ永遠に待つ（テストのタイムアウトで検出）
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
