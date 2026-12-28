/**
 * LINE のお知らせの一斉配信（STEP4 FR-04）と、送信できる通数の確認。
 * LINE Messaging API（公式リファレンス、2026-12-25 確認）：
 * - multicast：POST /v2/bot/message/multicast。to は最大 500 件、messages は最大 5 件、成功は 200。
 *   X-Line-Retry-Key（UUID）に対応。同じキーがすでに受け付けられていれば 409（再送されない）。
 *   200 でも、ブロック・友だちでない利用者には届かない（2xx は「LINE が受け付けた」であり、受信の保証ではない）。
 * - quota：GET /v2/bot/message/quota → { type: "none" | "limited", value?（limited のときの月の上限） }
 * - quota/consumption：GET /v2/bot/message/quota/consumption → { totalUsage }（今月の送信数の概算）
 * 方針（push.ts と同じ）：自動の再試行はしない。2xx だけを sent、409 以外の 4xx は rejected、
 * 409・5xx・タイムアウト・通信の失敗は unknown（届いた可能性がある）。例外は投げず、応答の本文・例外の内容は返さない。
 * 友だち全員への配信（broadcast）は、講座の構成では実装しない（誤送信の防止）。
 */
import { readBodyWithLimit } from "@/lib/http/read-body";
import { LINE_USER_ID_PATTERN } from "./push";

const LINE_MULTICAST_ENDPOINT = "https://api.line.me/v2/bot/message/multicast";
const LINE_QUOTA_ENDPOINT = "https://api.line.me/v2/bot/message/quota";
const LINE_CONSUMPTION_ENDPOINT = "https://api.line.me/v2/bot/message/quota/consumption";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 一斉配信の宛先の上限（講座の構成：同意済みの試験用アカウントだけ） */
export const MAX_BROADCAST_RECIPIENTS = 5;
/** 配信の文の上限（LINE のテキストの上限 5,000 文字より小さく、スマホで確認しやすい長さ） */
export const MAX_BROADCAST_BODY_CHARS = 500;
const MAX_QUOTA_BODY_BYTES = 1024;

export type MulticastResult = { result: "sent" | "rejected" | "unknown"; status?: number };

export async function multicastText(params: {
  to: readonly string[];
  text: string;
  accessToken: string;
  retryKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<MulticastResult> {
  const { to, text, accessToken, retryKey, timeoutMs, fetchImpl = fetch } = params;
  if (
    to.length < 1 ||
    to.length > MAX_BROADCAST_RECIPIENTS ||
    new Set(to).size !== to.length ||
    !to.every((id) => LINE_USER_ID_PATTERN.test(id)) ||
    !UUID_PATTERN.test(retryKey) ||
    text.length < 1 ||
    [...text].length > MAX_BROADCAST_BODY_CHARS
  ) {
    return { result: "rejected" };
  }
  let response: Response;
  try {
    response = await fetchImpl(LINE_MULTICAST_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Line-Retry-Key": retryKey,
      },
      body: JSON.stringify({ to: [...to], messages: [{ type: "text", text }] }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch {
    return { result: "unknown" };
  }
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // 何もしない
  }
  const status = response.status;
  if (status >= 200 && status < 300) return { result: "sent", status };
  if (status >= 400 && status < 500 && status !== 409) return { result: "rejected", status };
  return { result: "unknown", status };
}

/** 今月の送信できる通数。limit が null のときは上限なし（type: "none"） */
export type QuotaResult = { ok: true; limit: number | null; used: number } | { ok: false };

async function getJson(url: string, accessToken: string, signal: AbortSignal, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
    redirect: "error",
  });
  if (response.status !== 200) {
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // 何もしない
    }
    throw new Error("status");
  }
  const body = await readBodyWithLimit(response, MAX_QUOTA_BODY_BYTES, signal);
  if (!body.ok) throw new Error("body");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * 上限と今月の使用数を取得する。どちらかが取得できない・形式が違うときは { ok: false }（送信しない判断に使う）。
 * 使用数は LINE の概算（公式資料）。正確な数は LINE Official Account Manager で確かめる。
 */
export async function getMessageQuota(params: { accessToken: string; timeoutMs: number; fetchImpl?: typeof fetch }): Promise<QuotaResult> {
  const { accessToken, timeoutMs, fetchImpl = fetch } = params;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const [quota, consumption] = await Promise.all([
      getJson(LINE_QUOTA_ENDPOINT, accessToken, signal, fetchImpl),
      getJson(LINE_CONSUMPTION_ENDPOINT, accessToken, signal, fetchImpl),
    ]);
    if (typeof quota !== "object" || quota === null || typeof consumption !== "object" || consumption === null) return { ok: false };
    const { type, value } = quota as { type?: unknown; value?: unknown };
    const used = (consumption as { totalUsage?: unknown }).totalUsage;
    if (!isCount(used)) return { ok: false };
    if (type === "none") return { ok: true, limit: null, used };
    if (type === "limited" && isCount(value)) return { ok: true, limit: value, used };
    return { ok: false };
  } catch {
    return { ok: false };
  }
}
