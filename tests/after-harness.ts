/**
 * after() の差し替え（②-D4 C2 テスト設計 H1）。tests/setup.ts が、全テストで
 * "@/lib/webhook/schedule-after" をこのモジュールの fakeScheduleAfter に置き換える。
 *
 * - 予約された処理はキューに入るだけで、テストが runAfter() を呼ぶまで実行しない（＝応答の後に実行される状態を再現）。
 * - dropAfter()：予約された処理を実行せずに捨てる（応答の後にプロセスが止まった状態の再現）。
 * - afterControl.throwOnSchedule：予約の時点で例外を投げる（予約の失敗の再現）。
 * - テストの終わりにキューが空でなければ、tests/setup.ts の afterEach で失敗にする（実行も破棄もしない予約を見逃さない）。
 */
export type AfterTask = () => Promise<void>;

export const afterQueue: AfterTask[] = [];
export const afterControl = { throwOnSchedule: false, scheduled: 0, ran: 0 };

export function resetAfterHarness(): void {
  afterQueue.length = 0;
  afterControl.throwOnSchedule = false;
  afterControl.scheduled = 0;
  afterControl.ran = 0;
}

export function fakeScheduleAfter(task: AfterTask): void {
  afterControl.scheduled += 1;
  if (afterControl.throwOnSchedule) throw new Error("テスト：after の予約に失敗");
  afterQueue.push(task);
}

/** 予約された処理を順に実行する（実行中に予約されたものも含む）。Next.js の after と同じく、例外は外に出さない */
export async function runAfter(): Promise<number> {
  let ran = 0;
  for (let task = afterQueue.shift(); task; task = afterQueue.shift()) {
    ran += 1;
    afterControl.ran += 1;
    await task().catch(() => undefined);
  }
  return ran;
}

/** 予約された処理を実行せずに捨てる（応答の後の停止の再現）。捨てた件数を返す */
export function dropAfter(): number {
  const n = afterQueue.length;
  afterQueue.length = 0;
  return n;
}

/** 応答を受け取ってから after を実行する（既存テストの手順の変更：結果の確認は after の後に行う） */
export function settled(handler: (request: Request) => Promise<Response>): (request: Request) => Promise<Response> {
  return async (request) => {
    const response = await handler(request);
    await runAfter();
    return response;
  };
}

/** ログを requestId ごとにまとめ、after.scheduled があるのに after.completed / after.failed がないものを数える（H6・U-2） */
export function incompleteAfterRequests(logs: Record<string, unknown>[]): { scheduled: number; completed: number; incomplete: string[] } {
  const scheduled = new Set<string>();
  const finished = new Set<string>();
  for (const l of logs) {
    if (typeof l.requestId !== "string") continue;
    if (l.event === "after.scheduled") scheduled.add(l.requestId);
    if (l.event === "after.completed" || (l.event === "after.failed" && l.reason === "after_exception")) finished.add(l.requestId);
  }
  return { scheduled: scheduled.size, completed: [...scheduled].filter((id) => finished.has(id)).length, incomplete: [...scheduled].filter((id) => !finished.has(id)) };
}
