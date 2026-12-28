/**
 * LINE の push メッセージ（STEP3-④ オーナー通知）。
 * - 送る先はオーナー 1 人（環境変数の LINE_OWNER_USER_ID）。文は固定の文（顧客の内容を含めない）。
 * - 自動の再試行はしない。X-Line-Retry-Key を付ける（LINE 側の重複防止。再試行はしないが、結果不明の扱いを明確にするため）。
 * - 2xx だけを「送信できた（sent）」とする。4xx は rejected、5xx・タイムアウト・通信の失敗・409 は unknown（届いた可能性がある）。
 * - 例外は投げない。応答の本文・例外の内容は返さない。
 */
const LINE_PUSH_ENDPOINT = "https://api.line.me/v2/bot/message/push";

/** LINE のユーザー ID の形式（U ＋ 16 進数 32 文字） */
export const LINE_USER_ID_PATTERN = /^U[0-9a-f]{32}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PushResult = { result: "sent" | "rejected" | "unknown"; status?: number };

export async function pushText(params: {
  to: string;
  text: string;
  accessToken: string;
  retryKey: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<PushResult> {
  const { to, text, accessToken, retryKey, timeoutMs, fetchImpl = fetch } = params;
  if (!LINE_USER_ID_PATTERN.test(to) || !UUID_PATTERN.test(retryKey)) return { result: "rejected" };
  let response: Response;
  try {
    response = await fetchImpl(LINE_PUSH_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
        "X-Line-Retry-Key": retryKey,
      },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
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
