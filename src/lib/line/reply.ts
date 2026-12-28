import { readBodyWithLimit } from "@/lib/http/read-body";

const LINE_REPLY_ENDPOINT = "https://api.line.me/v2/bot/message/reply";

/**
 * Reply API のタイムアウトの上限（暫定：1秒）。実際の値は Webhook の時間予算から決める（②-D2）。
 * LINE 公式資料（英語版 Check webhook error causes and statistics）では、2 秒以内に応答が返らない場合を request_timeout としている。
 * 内部の処理時間の目標は、それより短い 1,800ms（プロジェクト独自の目標。実行環境によっては厳密には守れない）。
 * LINE は非同期処理を推奨している。商用化に向けては、受信後すぐ 200 を返し、返信はキュー等で行う設計を検討する。
 */
export const REPLY_TIMEOUT_MS = 1000;

/** x-line-request-id は UUID 形式（ロガーの検証と同じ基準）。形式外なら返さない */
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReplyFailureReason = "timeout" | "http_error" | "network_error";

/**
 * HTTP 400 の内訳（本文の message を固定の値に分類したもの。本文そのものは返さない）
 * - invalid_reply_token：期限切れ・使用済みの replyToken（公式資料の "Invalid reply token"）
 * - other：それ以外の 400（メッセージの形式の誤りなど）
 * - unreadable：本文を読めなかった・形式が違う（内訳を判断できない）
 */
export type BadRequestKind = "invalid_reply_token" | "other" | "unreadable";

/** 400 の本文の読み取り上限 */
const MAX_ERROR_BODY_BYTES = 4096;

export type ReplyResult =
  | { ok: true; status: number; lineRequestId?: string }
  | { ok: false; reason: ReplyFailureReason; status?: number; lineRequestId?: string; badRequest?: BadRequestKind };

type ReplyParams = {
  replyToken: string;
  text: string;
  accessToken: string;
  timeoutMs?: number;
  /** テストでモックを差し込むため */
  fetchImpl?: typeof fetch;
};

/**
 * テキストを1件返信する。
 * - 自動での再試行はしない（replyToken は1回限り。結果不明のまま再送すると二重返信の危険）
 * - 例外は投げず、結果を ReplyResult で返す
 * - LINE のエラーレスポンス本文や例外メッセージは返さない（ログに混入させないため）。
 *   400 のときだけ本文を上限付き・タイムアウト内で読み、message を固定の値（BadRequestKind）に分類する
 */
export async function replyText({
  replyToken,
  text,
  accessToken,
  timeoutMs = REPLY_TIMEOUT_MS,
  fetchImpl = fetch,
}: ReplyParams): Promise<ReplyResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(LINE_REPLY_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ replyToken, messages: [{ type: "text", text }] }),
      signal,
      // Authorization 付きのリクエストがリダイレクトされないようにする
      redirect: "error",
    });
  } catch (error) {
    // DOMException が Error を継承しない環境もあるため、name を文字列で比較する
    const name =
      typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
    const isTimeout = name === "TimeoutError" || name === "AbortError";
    return { ok: false, reason: isTimeout ? "timeout" : "network_error" };
  }

  const rawRequestId = response.headers.get("x-line-request-id");
  const lineRequestId =
    rawRequestId && REQUEST_ID_PATTERN.test(rawRequestId) ? rawRequestId : undefined;

  if (response.status === 400) {
    const badRequest = await classifyBadRequest(response, signal);
    return { ok: false, reason: "http_error", status: 400, lineRequestId, badRequest };
  }

  // 本文は使わないので破棄する（接続を解放するため）。
  // 同期例外・非同期の失敗とも無視し、完了も待たない（後処理の失敗で返信結果を変えない）。
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // 何もしない
  }

  if (!response.ok) {
    return { ok: false, reason: "http_error", status: response.status, lineRequestId };
  }
  return { ok: true, status: response.status, lineRequestId };
}

/** 400 の本文を読み、message を固定の値に分類する（本文・例外は外に出さない） */
async function classifyBadRequest(response: Response, signal: AbortSignal): Promise<BadRequestKind> {
  const body = await readBodyWithLimit(response, MAX_ERROR_BODY_BYTES, signal);
  if (!body.ok) return "unreadable";
  try {
    const json: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    if (typeof json !== "object" || json === null || typeof (json as { message?: unknown }).message !== "string") {
      return "unreadable";
    }
    return (json as { message: string }).message === "Invalid reply token" ? "invalid_reply_token" : "other";
  } catch {
    return "unreadable";
  }
}
