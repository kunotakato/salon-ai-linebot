import { connection } from "next/server";

/**
 * ヘルスチェック API（GET /api/health）
 *
 * Next.js サーバーが応答できるかだけを確認する。
 * LINE や Supabase など外部サービスの稼働は確認しない（保証しない）。
 * 環境変数・秘密情報・内部構成・バージョン情報は返さない。
 */
export async function GET() {
  // 実行時に毎回応答させる（ビルド時に固定させない）。
  // 現在の設定（cacheComponents: false）では Route Handler は既定で動的なため必須ではないが、
  // 将来 Cache Components を有効化したときに timestamp が固定されないよう、保険として維持する。
  // `export const dynamic` は Cache Components 有効時に使えないため connection() を使う。
  // ※ 将来の Next.js での互換性は未検証。
  await connection();

  return Response.json(
    { status: "ok", timestamp: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
