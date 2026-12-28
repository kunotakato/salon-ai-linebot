/**
 * 全テスト共通の設定
 *
 * 1. fetch を「呼ばれたら記録して失敗する」モックに置き換え、実際の外部通信を防ぐ。
 *    アプリ側が例外を捕捉しても、afterEach で記録を確認してテストを失敗させる。
 *    （fetch を使うテストは、各テストで vi.stubGlobal("fetch", ...) により明示的に差し替える）
 * 2. console 出力を収集し（画面には出さない）、全テストの終了時に
 *    秘密情報・個人情報（ダミー値）が含まれていないことを確認する。
 */
import { afterEach, beforeEach, expect, vi } from "vitest";
import { afterQueue, resetAfterHarness } from "./after-harness";
import { capturedLogs, resetSensitiveValues, sensitiveValues } from "./helpers";

// ②-D4 C2：after() は Next.js のリクエストの外では使えないため、全テストで差し替える（tests/after-harness.ts）
vi.mock("@/lib/webhook/schedule-after", async () => {
  const harness = await import("./after-harness");
  return { scheduleAfter: harness.fakeScheduleAfter };
});

// 未処理の Promise のエラーを記録し、テストごとに 0 件であることを確かめる（C2 テスト設計 H5）
const unhandledRejections: string[] = [];
process.on("unhandledRejection", (reason) => {
  unhandledRejections.push(reason instanceof Error ? reason.name : typeof reason);
});

const unexpectedFetchCalls: string[] = [];

beforeEach(() => {
  unexpectedFetchCalls.length = 0;
  unhandledRejections.length = 0;
  resetAfterHarness();
  capturedLogs.length = 0;
  resetSensitiveValues();

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      unexpectedFetchCalls.push(typeof input === "string" ? input : "non-string-input");
      throw new Error("予期しない fetch 呼び出し（テストで fetch をモックしていません）");
    }),
  );

  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      capturedLogs.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
    });
  }
});

afterEach(async () => {
  expect(unexpectedFetchCalls, "予期しない fetch 呼び出しがありました").toEqual([]);
  expect(afterQueue.length, "予約された after の処理が、実行も破棄もされていません（runAfter / dropAfter を呼ぶ）").toBe(0);
  // 未処理の Promise のエラーは次のイベントループで報告されるため、1 回待ってから確かめる
  await new Promise((resolve) => setImmediate(resolve));
  expect(unhandledRejections, "未処理の Promise のエラーがありました").toEqual([]);

  for (const line of capturedLogs) {
    for (const value of sensitiveValues) {
      expect(line.includes(value), `ログに秘密情報・個人情報が含まれています: ${line.slice(0, 80)}`).toBe(
        false,
      );
    }
  }
});
