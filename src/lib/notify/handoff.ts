/**
 * 対応待ちの記録とオーナー通知（STEP3-④ F4）。after() の中で、返信（または返信しないこと）が決まった後に呼ぶ。
 *
 * - 記録する内容は、イベント ID・受信時刻（DB の now()）・分類（固定の値）だけ。本文・userId・電話番号などは保存しない。
 * - 通知は DB の notify_try_acquire で枠を得た場合だけ送る（直近 1 時間に試みた送信があれば送らない。並行しても 1 件だけ）。
 *   枠を得た後は、送った結果（sent / rejected / unknown / not_sent）を必ず記録する。sent 以外は「送れた」と扱わない。
 * - 通知に含まれなかった対応待ちも、DB には open のまま残る（管理画面の「対応待ち」に表示される）。
 * - 自動の再試行はしない。例外を投げない。
 */
import { log } from "@/lib/logger";
import type { PushResult } from "@/lib/line/push";
import type { HandoffReason, RpcError, RpcName } from "@/lib/supabase/rpc";
import type { RpcCaller } from "@/lib/webhook/process-reply-event";
import { BUDGET, MIN_CALL_MS, type TimeBudget } from "@/lib/webhook/time-budget";
import type { EventMeta } from "@/lib/line/types";

/** 通知の固定の文（件数だけを入れる。顧客の内容は含めない） */
export function ownerNotifyText(openCount: number): string {
  return `【自動応答】スタッフの対応が必要な問い合わせがあります（未対応 ${openCount} 件）。LINE のチャットと、管理画面の「対応待ち」をご確認ください。`;
}

/** push の 1 回の上限（ms） */
export const PUSH_CAP_MS = 3000;

export type PushSender = (text: string, retryKey: string, timeoutMs: number) => Promise<PushResult>;

export type HandoffDeps = {
  /** 通知の送信。null のときは通知しない（記録だけ）。disabledReason にその理由 */
  push: PushSender | null;
  disabledReason?: "missing_owner_id" | "invalid_owner_id";
};

function rpcFailed(rpcName: RpcName, error: RpcError, meta: EventMeta | Record<string, never>): void {
  log("warn", { event: "rpc.failed", rpcName, rpcKind: error.kind, rpcCommit: error.commit, status: error.httpStatus, pgCode: error.code, phase: "after", ...meta });
}

/**
 * 対応待ちを記録し、新しく記録できたら通知を試みる。
 * 戻り値はテスト用（記録できたか・通知の結果）
 */
export async function recordHandoffAndNotify(
  deps: { rpc: RpcCaller; budget: TimeBudget; handoff: HandoffDeps },
  eventId: string,
  reason: HandoffReason,
  meta: EventMeta,
): Promise<{ recorded: boolean; notify?: PushResult["result"] | "not_sent" | "skipped" }> {
  const timeout = deps.budget.timeoutFor(BUDGET.finishCap);
  if (timeout === null) {
    log("warn", { event: "handoff.recorded", recorded: false, handoffReason: reason, reason: "time_budget_exhausted", ...meta });
    return { recorded: false };
  }
  const rec = await deps.rpc("record_handoff", { p_event_id: eventId, p_reason: reason }, timeout);
  if (!rec.ok) {
    rpcFailed("record_handoff", rec.error, meta);
    log("warn", { event: "handoff.recorded", recorded: false, handoffReason: reason, reason: "handoff_failed", ...meta });
    return { recorded: false };
  }
  log("info", { event: "handoff.recorded", recorded: rec.data, handoffReason: reason, ...meta });
  if (!rec.data) return { recorded: false }; // 記録済み（同じイベント）。通知も繰り返さない
  return { recorded: true, notify: await notifyOwner(deps) };
}

async function notifyOwner(deps: { rpc: RpcCaller; budget: TimeBudget; handoff: HandoffDeps }): Promise<PushResult["result"] | "not_sent" | "skipped"> {
  const push = deps.handoff.push;
  if (!push) {
    log("warn", { event: "notify.skipped", reason: deps.handoff.disabledReason ?? "missing_owner_id" });
    return "skipped";
  }
  // 枠を取る前に、送信（最短）と記録の時間が残っているか確かめる（枠だけ取って送れない状態を減らす）
  const acquireTimeout = deps.budget.timeoutFor(BUDGET.finishCap, MIN_CALL_MS + BUDGET.finishReserve);
  if (acquireTimeout === null) {
    log("warn", { event: "notify.skipped", reason: "time_budget_exhausted" });
    return "skipped";
  }
  const acquired = await deps.rpc("notify_try_acquire", {}, acquireTimeout);
  if (!acquired.ok) {
    rpcFailed("notify_try_acquire", acquired.error, {});
    log("warn", { event: "notify.skipped", reason: "notify_acquire_failed" });
    return "skipped";
  }
  if (acquired.data === null) {
    log("info", { event: "notify.skipped", reason: "notify_not_acquired" });
    return "skipped";
  }
  const { r_token: token, r_open_count: openCount } = acquired.data;

  const pushTimeout = deps.budget.timeoutFor(PUSH_CAP_MS, BUDGET.finishReserve);
  let outcome: PushResult["result"] | "not_sent";
  let status: number | undefined;
  if (pushTimeout === null) {
    outcome = "not_sent";
  } else {
    try {
      const r = await push(ownerNotifyText(openCount), token, pushTimeout);
      outcome = r.result;
      status = r.status;
    } catch {
      outcome = "unknown";
    }
  }

  const finishTimeout = deps.budget.timeoutFor(BUDGET.finishCap);
  const finish =
    finishTimeout === null
      ? undefined
      : await deps.rpc("notify_finish", { p_token: token, p_result: outcome, p_http_status: status ?? null }, finishTimeout);
  if (!finish || !finish.ok) {
    if (finish && !finish.ok) rpcFailed("notify_finish", finish.error, {});
    log("warn", { event: "notify.finished", notifyResult: outcome, status, openCount, reason: "notify_finish_failed" });
    return outcome;
  }
  log(outcome === "sent" ? "info" : "warn", { event: "notify.finished", notifyResult: outcome, status, openCount });
  return outcome;
}
