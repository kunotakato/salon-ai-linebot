/**
 * 処理層のテスト用の組み合わせ（②-D4 C2）。応答の前（claimEvents）と応答の後（processClaimedEvents）を続けて実行し、
 * 以前の processReplyEvent / processReplyEvents と同じ形（done / retry の件数）で結果を返す。
 * 本番では route が 2 つを分けて呼ぶ（間に HTTP 応答と after() の予約が入る）。
 */
import { type ProcessDeps, type ReplyEventInput, claimEvents, processClaimedEvents } from "@/lib/webhook/process-reply-event";

export async function runAll(inputs: ReplyEventInput[], deps: ProcessDeps): Promise<{ retry: number; done: number }> {
  const phase = await claimEvents(inputs, deps);
  const after = await processClaimedEvents(phase, deps);
  return { retry: phase.retry + after.retry + after.unexpected, done: phase.done + after.done };
}

export async function processOne(input: ReplyEventInput, deps: ProcessDeps): Promise<"done" | "retry"> {
  const r = await runAll([input], deps);
  return r.retry > 0 ? "retry" : "done";
}
