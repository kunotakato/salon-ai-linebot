import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * LINE Webhook の署名（x-line-signature）を検証する。
 *
 * - rawBody：JSON 解析・文字列変換**前**のリクエスト本文（バイト列）
 * - HMAC-SHA256（鍵：チャネルシークレット）の結果と比較する
 * - Base64 の妥当性 → バイト長 → timingSafeEqual（定数時間比較）の順に確認する
 *   （timingSafeEqual は長さが異なると例外を投げるため、先に長さを比べる）
 *
 * 例外は投げず、不正な場合は false を返す。
 */
export function verifyLineSignature(
  rawBody: Uint8Array,
  signature: string | null,
  channelSecret: string,
): boolean {
  if (!signature) return false;

  // Base64 の妥当性：復号→再符号化で元の文字列に戻ること。
  // （Buffer.from は不正な文字を黙って無視するため、往復で厳密に確認する。非正規形も拒否される）
  const received = Buffer.from(signature, "base64");
  if (received.length === 0 || received.toString("base64") !== signature) {
    return false;
  }

  const expected = createHmac("sha256", channelSecret).update(rawBody).digest();
  if (received.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(received, expected);
}
