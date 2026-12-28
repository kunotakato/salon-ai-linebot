/**
 * Next.js の after() の薄い包み（②-D4 C2）。テストではこのモジュールを差し替えて、予約された処理を
 * 「応答の後に実行する」「実行しない（停止の再現）」「予約で例外」を選べるようにする（Next.js の外では after() を使えないため）。
 *
 * - after() は応答の後に実行され、best-effort で再試行されない（Next.js 公式資料）。
 * - 予約の失敗（リクエストの外での呼び出し・waitUntil が使えない等）は、コールバックを登録する前に同期的に例外になる
 *   （next/dist/server/after/after-context.js で確認）。例外は呼び出し側にそのまま出す。
 */
import { after } from "next/server";

export function scheduleAfter(task: () => Promise<void>): void {
  after(task);
}
