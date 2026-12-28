/**
 * 返信対象のイベント（1対1チャットのテキスト）を、重複処理防止の手順に沿って処理する（②-D2）。
 *
 * 1 イベントの流れ（設計書 2 章）：
 *   a. イベント ID・発生時刻の確認 → b. 返信できる期間（発生から 20 分）の確認
 *   c. claim_event（処理権） → d. 返信件数の上限 → c2. 返信文の判定（②-D3。begin の前）
 *   e. begin_reply（返信許可） → f. 送信してよい時間の確認 → g. LINE への返信（1 回だけ） → h. finish_reply（結果の記録）
 *
 * C2（②-D4）：a〜d は応答の前（claimEvents）、c2〜h は応答の後の after()（processClaimedEvents）で行う。
 * after() は best-effort で再試行されないため、応答の後に止まった場合は返信されないことがある（ログと SQL で検知。復旧は C3）。
 *
 * 守ること：
 * - 返信許可（begin_reply の数値）を受け取った場合だけ、最大 1 回返信する。null・0・結果が未確定なら返信しない。
 * - 自動の再試行はしない（RPC・返信とも）。
 * - Supabase の障害時に、DB を経由しない返信に切り替えない。
 * - 受付番号（claim_token）・replyToken・本文・userId はログに出さない。
 *
 * 応答の前の結果は "done"（確定）・"retry"（やり直し。503）・claim 成功・結果待ち（503）。
 * after の中の "retry" は、処理権を返した（または許可されなかった）ことを表す。応答はすでに返しているため、
 * LINE の再送は起きない（再送 OFF の場合も同じ）。件数を after.completed に記録する。
 * 503 を返しても、LINE による再送や返信の成功は保証されない（再送は設定が有効な場合だけで、回数・間隔は非公開）。
 * DB 関数と返信の部品は引数で受け取る（テストで差し替えるため）。
 */
import type { CatalogFailReason, CatalogSource } from "@/lib/answer/catalog-loader";
import type { FaqClassifier } from "@/lib/ai/faq-classifier";
import { type DecisionKind, decideBeforeCatalog, decideWithCatalog } from "@/lib/answer/decide";
import { type AiDeps, type AiResult, decideWithAi, hasNoMatch } from "@/lib/answer/decide-ai";
import { NON_TEXT_TEXT, STAFF_TEXT, UNAVAILABLE_TEXT } from "@/lib/answer/templates";
import { log } from "@/lib/logger";
import { type HandoffDeps, recordHandoffAndNotify } from "@/lib/notify/handoff";
import type { BadRequestKind, ReplyResult } from "@/lib/line/reply";
import type { EventMeta } from "@/lib/line/types";
import type { ClaimResult, FinishOutcome, HandoffReason, FinishStatus, RpcError, RpcErrorKind, RpcName, RpcResult, RpcTypes } from "@/lib/supabase/rpc";
import { BUDGET, type C2Limits, CLAIM_LEASE_SECONDS, type Clock, MIN_CALL_MS, type TimeBudget, leaseAllowsReply } from "./time-budget";

/** replyToken を使えるのはイベント発生から 20 分未満（LINE 公式資料：再送の replyToken の条件） */
export const REPLY_WINDOW_MS = 20 * 60 * 1000;
/** 未来方向の時刻のずれの許容（DB の claim_event と同じ 5 分） */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
/** 1 回の Webhook で返信する上限（既存の値を維持） */
export const MAX_REPLIES_PER_WEBHOOK = 5;
/** 処理権の取得を並行して行う数 */
export const CLAIM_CONCURRENCY = 5;

const EVENT_ID_PATTERN = /^[0-9A-Z]{26}$/;

export type ReplyEventInput = {
  replyToken: string;
  text: string;
  /** テキスト以外（スタンプ・画像など）：判定をせず定型案内を返す */
  nonText?: boolean;
  meta: EventMeta;
  webhookEventId: unknown;
  timestamp: unknown;
};

export type RpcCaller = <N extends RpcName>(name: N, args: RpcTypes[N]["args"], timeoutMs: number) => Promise<RpcResult<N>>;
export type ReplySender = (replyToken: string, text: string, timeoutMs: number) => Promise<ReplyResult>;

export type ProcessDeps = {
  rpc: RpcCaller;
  reply: ReplySender;
  /** Webhook 全体で共有する時間予算（受信の時点から。C2 では受信から afterDeadlineMs まで） */
  budget: TimeBudget;
  /** C2 の時間の区切り（route は C2_LIMITS。テストでは縮めた値を渡せる） */
  limits: C2Limits;
  /** 単調増加の時計（返信許可の残り時間の判定に使う） */
  monotonicNow: Clock;
  /** 現在時刻（エポックミリ秒。イベント発生時刻との比較に使う） */
  wallNow: () => number;
  /** FAQ・メニューの一覧（②-D3。Webhook ごとに 1 つ。承認済み一覧を含む） */
  catalog: CatalogSource;
  /** AI 分類（STEP3-③）。null・未指定なら使わない（従来どおりの判定） */
  ai?: FaqClassifier | null;
  /** 対応待ちの記録とオーナー通知（STEP3-④）。null・未指定なら記録しない */
  handoff?: HandoffDeps | null;
};

/** 対応待ちとして記録する場合の分類（返信の失敗を優先。answer・あいさつ・聞き返しの成功は記録しない） */
export function handoffReasonFor(decision: ReplyDecision["decision"], replied: boolean | "not_attempted"): HandoffReason | null {
  if (replied === "not_attempted") return "not_replied";
  if (!replied) return "reply_failed";
  if (decision === "staff") return "staff";
  if (decision === "unavailable") return "unavailable";
  return null;
}

async function handoffIfNeeded(deps: ProcessDeps, eventId: string, reason: HandoffReason | null, meta: Meta): Promise<void> {
  if (!deps.handoff || reason === null) return;
  try {
    await recordHandoffAndNotify({ rpc: deps.rpc, budget: deps.budget, handoff: deps.handoff }, eventId, reason, meta);
  } catch {
    log("warn", { event: "handoff.recorded", recorded: false, reason: "handoff_failed", ...meta });
  }
}

/** AI 分類の 1 回の呼び出しの上限（ms）と、その後に begin・返信・記録のために残す時間 */
export const AI_CALL_CAP_MS = 4000;

/** 返信文の判定の結果（②-D3） */
export type ReplyDecision = {
  decision: DecisionKind | "unavailable" | "non_text";
  text: string;
  unavailableCause?: CatalogFailReason | "decide_exception";
  /** AI 分類を試みた場合だけ（STEP3-③） */
  aiResult?: AiResult;
  aiCandidateCount?: number;
  aiDurationMs?: number;
};

/**
 * 返信文を決める（②-D3 設計書 3-1・4-2）。例外を投げない（例外のときは unavailable）。
 * 通信は catalog.get() だけで、一覧が要らない判定（個別判断・あいさつなど）や、承認済み一覧が空のときは取得しない。
 */
export async function decideReply(text: string, catalog: CatalogSource, ai?: AiDeps | null): Promise<ReplyDecision> {
  try {
    const before = decideBeforeCatalog(text);
    if (before.kind !== "need_catalog") return { decision: before.kind, text: before.text };
    if (!catalog.hasApproved()) return { decision: "staff", text: STAFF_TEXT };
    const loaded = await catalog.get();
    if (!loaded.ok) return { decision: "unavailable", text: UNAVAILABLE_TEXT, unavailableCause: loaded.reason };
    const decided = decideWithCatalog(text, loaded.index);
    // STEP3-③：完全一致で何にも一致しなかった文だけ AI 分類を試す（それ以外の staff は AI に渡さない）
    if (decided.kind === "staff" && ai && hasNoMatch(text, loaded.index)) {
      const viaAi = await decideWithAi(text, loaded.index, ai);
      return {
        decision: viaAi.decision,
        text: viaAi.text,
        aiResult: viaAi.aiResult,
        aiCandidateCount: viaAi.aiCandidateCount,
        aiDurationMs: viaAi.aiDurationMs,
      };
    }
    return { decision: decided.kind, text: decided.text };
  } catch {
    // 例外の内容は出さない
    return { decision: "unavailable", text: UNAVAILABLE_TEXT, unavailableCause: "decide_exception" };
  }
}

export type Disposition = "done" | "retry";

type Meta = EventMeta;

function logRpcFailure(rpcName: RpcName, error: RpcError, meta: Meta, extra: { rpcDurationMs?: number; phase?: "sync" | "after" } = {}): void {
  log("warn", {
    event: "rpc.failed",
    rpcName,
    rpcKind: error.kind,
    rpcCommit: error.commit,
    status: error.httpStatus,
    pgCode: error.code,
    ...extra,
    ...meta,
  });
}

/** 処理権を返す（end_without_reply）。返信許可が記録済みの行は DB 側で変更されないため、許可の有無が不明でも安全 */
async function endWithoutReply(
  deps: ProcessDeps,
  eventId: string,
  token: string,
  retryable: boolean,
  errorCode: string,
  meta: Meta,
): Promise<void> {
  const timeout = deps.budget.timeoutFor(BUDGET.endCap);
  if (timeout === null) {
    // 時間がなければ呼ばない。処理権は期限（35 秒）で自然に切れる
    log("warn", { event: "event.deferred", reason: "end_failed", ...meta });
    return;
  }
  const result = await deps.rpc("end_without_reply", { p_event_id: eventId, p_claim_token: token, p_retryable: retryable, p_error_code: errorCode }, timeout);
  if (!result.ok) logRpcFailure("end_without_reply", result.error, meta, { phase: "after" });
}

/** LINE の返信結果を、DB 設計書 4 章の分類（status / reply_outcome / error_code）に変換する */
export function classifyReplyResult(result: ReplyResult): {
  status: FinishStatus;
  outcome: FinishOutcome;
  errorCode: string | null;
  httpStatus: number | null;
} {
  if (result.ok) return { status: "succeeded", outcome: "sent", errorCode: null, httpStatus: result.status };
  const httpStatus = result.status ?? null;
  if (result.reason === "timeout") return { status: "unknown", outcome: "unknown", errorCode: "reply_timeout", httpStatus };
  if (result.reason === "network_error") return { status: "unknown", outcome: "unknown", errorCode: "reply_network_error", httpStatus };
  const status = result.status ?? 0;
  if (status >= 500) return { status: "unknown", outcome: "unknown", errorCode: "reply_http_5xx", httpStatus };
  if (status === 400) {
    const kind: BadRequestKind = result.badRequest ?? "unreadable";
    // Invalid reply token：別の処理でトークンが使われた可能性を否定できない（過去の送信成功の証拠としても扱わない）
    if (kind === "invalid_reply_token") return { status: "unknown", outcome: "rejected", errorCode: "invalid_reply_token", httpStatus };
    if (kind === "other") return { status: "failed", outcome: "rejected", errorCode: "reply_bad_request", httpStatus };
    return { status: "unknown", outcome: "rejected", errorCode: "reply_bad_request_unclassified", httpStatus };
  }
  // 公式資料：エラーの場合、メッセージは送られない（認証・権限・レート制限）
  if (status === 401 || status === 403 || status === 429) {
    return { status: "failed", outcome: "rejected", errorCode: `reply_http_${status}`, httpStatus };
  }
  return { status: "unknown", outcome: "rejected", errorCode: "reply_http_4xx_other", httpStatus };
}

// ---------------------------------------------------------------------------
// C2（②-D4）：claim は同期（応答の前）、claim の後は after()（応答の後）
// ---------------------------------------------------------------------------

/** claim の結果（rpcKind・claimResult はログ用） */
export type ClaimSettled =
  | { kind: "claimed"; token: string; claimResult: "claimed" | "reclaimed"; claimDurationMs: number }
  | { kind: "done" | "retry"; claimResult?: ClaimResult; rpcKind?: RpcErrorKind; claimDurationMs: number; unexpected?: boolean };

/** claim に成功したイベント（after で回答処理を行う） */
export type ClaimedEvent = { input: ReplyEventInput; eventId: string; token: string };
/** 応答の時点で claim の結果が出ていないイベント。after では、この同じ通信の結果だけを待つ（claim を呼び直さない） */
export type PendingClaim = { input: ReplyEventInput; eventId: string; result: Promise<ClaimSettled> };

export type ClaimPhaseResult = {
  claimed: ClaimedEvent[];
  pending: PendingClaim[];
  /** 確定（返信不要：処理済み・期限切れ・不正など） */
  done: number;
  /** やり直し（claim の失敗・処理中・上限や時間のため着手しなかった） */
  retry: number;
};

/** a・b：イベント ID と発生時刻の確認。返信しない場合は done */
function prepare(input: ReplyEventInput, deps: ProcessDeps): { ok: true; eventId: string; ts: number } | { ok: false } {
  const meta = input.meta;
  const eventId = input.webhookEventId;
  const ts = input.timestamp;
  if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId) || typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0) {
    log("warn", { event: "event.not_replied", reason: "invalid_event", ...meta });
    return { ok: false };
  }
  const age = deps.wallNow() - ts;
  if (age < -FUTURE_TOLERANCE_MS) {
    // 未来すぎる時刻（DB も 22023 で拒否する）
    log("warn", { event: "event.not_replied", reason: "invalid_event", ...meta });
    return { ok: false };
  }
  // 返信できる期間を過ぎたイベントは、DB に記録せず返信もしない（replyToken が使えないため）
  if (age >= REPLY_WINDOW_MS) {
    log("info", { event: "event.not_replied", reason: "reply_window_expired", ...meta });
    return { ok: false };
  }
  return { ok: true, eventId, ts };
}

/**
 * c：claim_event を 1 回だけ呼ぶ。タイムアウトは「受信から claimWaitDeadlineMs まで」の残り時間で、
 * 応答の時点で結果が出ていなくても通信は打ち切らない（after で同じ結果を待つ）。返す Promise は例外を出さない。
 */
function startClaim(input: ReplyEventInput, eventId: string, ts: number, deps: ProcessDeps, phase: () => "sync" | "after"): Promise<ClaimSettled> {
  const meta = input.meta;
  const timeoutMs = Math.floor(deps.limits.claimWaitDeadlineMs - deps.budget.elapsed());
  const startedAt = deps.monotonicNow();
  const took = () => Math.max(0, Math.round(deps.monotonicNow() - startedAt));
  const run = async (): Promise<ClaimSettled> => {
    const claim = await deps.rpc(
      "claim_event",
      {
        p_event_id: eventId,
        p_event_type: "message",
        p_is_redelivery: meta.isRedelivery === true,
        p_event_timestamp: new Date(ts).toISOString(),
        p_lease_seconds: CLAIM_LEASE_SECONDS,
      },
      timeoutMs,
    );
    const claimDurationMs = took();
    if (!claim.ok) {
      logRpcFailure("claim_event", claim.error, meta, { rpcDurationMs: claimDurationMs, phase: phase() });
      // 入力不正（22023）は再送しても直らない。それ以外（通信・タイムアウト・5xx・認証）はやり直し可能
      return { kind: claim.error.kind === "invalid_input" ? "done" : "retry", rpcKind: claim.error.kind, claimDurationMs };
    }
    const { r_result: claimResult, r_claim_token: token, r_attempt_count: attemptCount } = claim.data;
    log("info", { event: "event.claim", claimResult, attemptCount, rpcDurationMs: claimDurationMs, phase: phase(), ...meta });
    if (claimResult === "in_progress" || claimResult === "retry") return { kind: "retry", claimResult, claimDurationMs };
    if (claimResult !== "claimed" && claimResult !== "reclaimed") return { kind: "done", claimResult, claimDurationMs }; // 処理済み・受付期限切れ
    if (token === null) return { kind: "retry", claimResult, claimDurationMs }; // 型の上ではありえない（rpc.ts が検証済み）
    return { kind: "claimed", token, claimResult, claimDurationMs };
  };
  // 想定外の例外：安全側（やり直し・回答しない）。例外の内容は出さない
  return run().catch((): ClaimSettled => ({ kind: "retry", claimDurationMs: took(), unexpected: true }));
}

/**
 * 応答の前の処理：返信対象のイベントの処理権（claim）を取る。
 * - 最大 CLAIM_CONCURRENCY 件ずつ並行し、返信の上限（MAX_REPLIES_PER_WEBHOOK）を超えて claim しない。
 *   処理済み（duplicate など）のイベントは上限を消費しない（再送のたびに先へ進める。②-D2 と同じ）。
 * - 新しい claim は、受信から syncTargetMs − 100ms までに開始できるものだけ。syncTargetMs の時点で
 *   結果が出ていない claim は「結果待ち」（pending）として返し、以後このフェーズでは新しい claim を始めない。
 * - 上限・時間のために着手しなかったイベントは retry（正常処理として扱わない）。
 */
export async function claimEvents(inputs: ReplyEventInput[], deps: ProcessDeps): Promise<ClaimPhaseResult> {
  const quota = { used: 0, max: MAX_REPLIES_PER_WEBHOOK };
  type Slot = { eventId: string; result: Promise<ClaimSettled>; settled?: ClaimSettled };
  const slots: (Slot | "done" | "retry" | undefined)[] = new Array(inputs.length).fill(undefined);
  let next = 0;
  let closed = false; // syncTargetMs に達した（以後、新しい claim を始めない）
  let unexpected = 0;
  const phase = () => (closed ? "after" : "sync");
  const canStart = () => !closed && deps.budget.elapsed() <= deps.limits.syncTargetMs - MIN_CALL_MS;

  const worker = async () => {
    for (;;) {
      if (next >= inputs.length || quota.used >= quota.max || !canStart()) return;
      const i = next;
      next += 1;
      try {
        const prepared = prepare(inputs[i], deps);
        if (!prepared.ok) {
          slots[i] = "done";
          continue;
        }
        quota.used += 1;
        const slot: Slot = { eventId: prepared.eventId, result: startClaim(inputs[i], prepared.eventId, prepared.ts, deps, phase) };
        slot.result.then((s) => {
          slot.settled = s;
        });
        slots[i] = slot;
        const settled = await slot.result;
        // 返信に進まないイベントは枠を戻す（処理済みのイベントは上限を消費しない）
        if (settled.kind !== "claimed") quota.used -= 1;
        if (settled.kind !== "claimed" && settled.unexpected) unexpected += 1;
      } catch {
        unexpected += 1;
        // prepare の想定外の例外：claim していないので返信しない。正常処理とは扱わず、やり直し（retry・503）に数える
        if (slots[i] === undefined) slots[i] = "retry";
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(
      () => {
        closed = true; // タイマーの中で同期的に閉じる（この後に新しい claim が始まらないように）
        resolve();
      },
      Math.max(0, deps.limits.syncTargetMs - deps.budget.elapsed()),
    );
  });
  await Promise.race([Promise.all(Array.from({ length: Math.min(CLAIM_CONCURRENCY, inputs.length) }, worker)), deadline]);
  closed = true;
  clearTimeout(timer);

  // 結果を 1 回だけ読み取る（ここで決めた区分で、応答のコードと after の対象を決める。二重に処理しない）
  const result: ClaimPhaseResult = { claimed: [], pending: [], done: 0, retry: 0 };
  let stoppedByLimit = 0;
  let stoppedByTime = 0;
  for (let i = 0; i < inputs.length; i += 1) {
    const slot = slots[i];
    if (slot === "done") {
      result.done += 1;
    } else if (slot === "retry") {
      result.retry += 1;
    } else if (slot === undefined) {
      result.retry += 1;
      if (quota.used >= quota.max) stoppedByLimit += 1;
      else stoppedByTime += 1;
    } else if (slot.settled === undefined) {
      result.pending.push({ input: inputs[i], eventId: slot.eventId, result: slot.result });
    } else if (slot.settled.kind === "claimed") {
      result.claimed.push({ input: inputs[i], eventId: slot.eventId, token: slot.settled.token });
    } else {
      result[slot.settled.kind] += 1;
    }
  }
  if (stoppedByLimit > 0) log("warn", { event: "event.deferred", reason: "reply_limit", count: stoppedByLimit });
  if (stoppedByTime > 0) log("warn", { event: "event.deferred", reason: "time_budget_exhausted", count: stoppedByTime });
  if (result.pending.length > 0) log("warn", { event: "event.deferred", reason: "claim_pending", count: result.pending.length });
  if (unexpected > 0) log("error", { event: "event.failed", reason: "unexpected_error", count: unexpected });
  return result;
}

export type AfterOutcome = { replied: number; done: number; retry: number; unexpected: number };

/**
 * 応答の後（after）の処理：claim に成功したイベントと、結果待ちのイベントの回答処理を行う。
 * - 結果待ちは、同じ claim の通信の結果だけを待つ（受信から claimWaitDeadlineMs で通信が打ち切られる）。
 *   claimed / reclaimed を確認できた場合だけ回答処理に進む。結果が不明・失敗なら回答しない。
 * - 各工程は、受信から afterDeadlineMs の予算（deps.budget）と、処理権の期限（begin_reply の残り時間）で制御する。
 * - 例外を投げない。after() は再試行されないため、失敗は件数をログに残すだけ（自動で再返信しない）。
 */
export async function processClaimedEvents(phase: Pick<ClaimPhaseResult, "claimed" | "pending">, deps: ProcessDeps): Promise<AfterOutcome> {
  const outcome: AfterOutcome = { replied: 0, done: 0, retry: 0, unexpected: 0 };
  const one = async (event: ClaimedEvent): Promise<void> => {
    const marker = { replied: false };
    const disposition = await replyAfterClaim(event.input, deps, event.eventId, event.token, marker);
    outcome[disposition] += 1;
    if (marker.replied) outcome.replied += 1;
  };
  const tasks: Promise<void>[] = [
    ...phase.claimed.map((event) => one(event)),
    ...phase.pending.map(async (p) => {
      const settled = await p.result; // 例外を出さない Promise
      log(settled.kind === "claimed" ? "info" : "warn", {
        event: "claim.pending_resolved",
        claimResult: settled.claimResult,
        rpcKind: settled.kind === "claimed" ? undefined : settled.rpcKind,
        rpcDurationMs: settled.claimDurationMs,
        durationMs: Math.round(deps.budget.elapsed()),
        ...p.input.meta,
      });
      if (settled.kind !== "claimed") {
        outcome[settled.kind] += 1;
        return;
      }
      await one({ input: p.input, eventId: p.eventId, token: settled.token });
    }),
  ];
  const settled = await Promise.allSettled(tasks);
  outcome.unexpected = settled.filter((s) => s.status === "rejected").length;
  return outcome;
}

/** claim の後（判定 → begin → 返信 → 記録）。after の中で呼ぶ */
async function replyAfterClaim(
  input: ReplyEventInput,
  deps: ProcessDeps,
  eventId: string,
  token: string,
  marker: { replied: boolean },
): Promise<Disposition> {
  const meta = input.meta;

  // c2. 返信文の判定（②-D3）。返信の許可を得る前に決める（許可の残り時間を一覧の取得に使わないため）
  const ai: AiDeps | null = deps.ai
    ? {
        classify: deps.ai,
        timeoutMs: () => deps.budget.timeoutFor(AI_CALL_CAP_MS, BUDGET.afterCatalogReserve),
        now: deps.monotonicNow,
      }
    : null;
  // テキスト以外は FAQ・AI の判定をせず、定型案内を返す（対応待ちには記録しない）
  const decided: ReplyDecision = input.nonText ? { decision: "non_text", text: NON_TEXT_TEXT } : await decideReply(input.text, deps.catalog, ai);
  const decisionFields = {
    decision: decided.decision,
    unavailableCause: decided.unavailableCause,
    aiResult: decided.aiResult,
    aiCandidateCount: decided.aiCandidateCount,
    aiDurationMs: decided.aiDurationMs,
  };

  // e. 返信許可（begin_reply）。許可の後に返信と記録の時間を確保できなければ、許可を取らずに処理権を返す（許可取得前の時間不足）
  const beginTimeout = deps.budget.timeoutFor(BUDGET.beginCap, BUDGET.replyMin + BUDGET.finishReserve);
  if (beginTimeout === null) {
    await endWithoutReply(deps, eventId, token, true, "time_budget_exhausted", meta);
    log("warn", { event: "event.deferred", reason: "time_budget_exhausted", ...meta });
    return "retry";
  }
  const beginStartedAt = deps.monotonicNow();
  const begin = await deps.rpc("begin_reply", { p_event_id: eventId, p_claim_token: token }, beginTimeout);
  const beginReceivedAt = deps.monotonicNow();
  const beginDurationMs = Math.max(0, Math.round(beginReceivedAt - beginStartedAt));
  if (!begin.ok) {
    // 結果が未確定（DB 側で許可が記録された可能性）でも返信しない。end_without_reply は許可済みの行を変えない
    logRpcFailure("begin_reply", begin.error, meta, { rpcDurationMs: beginDurationMs, phase: "after" });
    await endWithoutReply(deps, eventId, token, true, "begin_reply_failed", meta);
    log("warn", { event: "event.not_replied", reason: "begin_reply_failed", ...meta });
    return "retry";
  }
  if (begin.data === null) {
    // 許可されない。DB は変更されていない。原因が「引き継がれた」か「処理権の期限切れ」かを区別できず、
    // 期限切れの場合は誰も返信しないまま残るため、やり直し（再送で reclaimed として処理できる）とする。
    // 引き継がれた場合は、再送時に処理済み（duplicate）か in_progress になり、二重返信しない
    log("warn", { event: "event.not_replied", reason: "begin_denied", beginDurationMs, ...meta });
    return "retry";
  }
  const leaseRemainingMs = begin.data;

  // f. 送信してよい時間（受信からの期限と処理権の期限。許可取得後の時間不足は「送らなかった」と記録する）
  const replyTimeout = deps.budget.timeoutFor(BUDGET.replyCap, BUDGET.finishReserve);
  const sinceBegin = deps.monotonicNow() - beginReceivedAt;
  if (replyTimeout === null || replyTimeout < BUDGET.replyMin || !leaseAllowsReply(leaseRemainingMs, sinceBegin, replyTimeout)) {
    log("warn", { event: "event.not_replied", reason: "reply_deadline_exceeded", beginDurationMs, ...meta });
    await finishReply(deps, eventId, token, { status: "failed", outcome: "not_attempted", errorCode: "reply_deadline_exceeded", httpStatus: null }, meta);
    await handoffIfNeeded(deps, eventId, handoffReasonFor(decided.decision, "not_attempted"), meta);
    return "done";
  }

  // g. 返信（1 回だけ）
  const replyStartedAt = deps.monotonicNow();
  marker.replied = true;
  const result = await deps.reply(input.replyToken, decided.text, replyTimeout);
  const replyDurationMs = Math.round(deps.monotonicNow() - replyStartedAt);
  const durationMs = Math.round(deps.budget.elapsed());
  if (result.ok) {
    log("info", { event: "reply.succeeded", ...meta, ...decisionFields, status: result.status, lineRequestId: result.lineRequestId, durationMs, replyDurationMs, beginDurationMs });
  } else {
    log("warn", {
      event: "reply.failed",
      ...meta,
      ...decisionFields,
      reason: result.reason,
      status: result.status,
      lineRequestId: result.lineRequestId,
      durationMs,
      replyDurationMs,
      beginDurationMs,
    });
  }

  // h. 結果の記録（返信の結果が未確定でも自動で再返信しない）
  await finishReply(deps, eventId, token, classifyReplyResult(result), meta, decisionFields);
  // 対応待ちの記録と通知は、返信と結果の記録の後（返信を遅らせない）
  await handoffIfNeeded(deps, eventId, handoffReasonFor(decided.decision, result.ok), meta);
  return "done";
}

/**
 * after() の予約に失敗した場合だけ使う：claim に成功したイベントの処理権を返す（2026-12-22 承認の条件 B）。
 * - 呼び出し側が「after の処理が実行されないことが確実」と確認した場合だけ呼ぶ。
 * - 受付番号（claim_token）を持つ claim 済みのイベントだけ。結果待ち（pending）は返さない。
 * - 応答の内部上限の中で 1 回だけ呼ぶ。結果が不明でも呼び直さない。
 */
export async function releaseClaimsAfterScheduleFailure(claimed: ClaimedEvent[], deps: ProcessDeps): Promise<{ released: number; unknown: number }> {
  const outcome = { released: 0, unknown: 0 };
  await Promise.all(
    claimed.map(async (event) => {
      const meta = event.input.meta;
      const remaining = deps.limits.responseCapMs - deps.budget.elapsed() - MIN_CALL_MS; // 応答の準備に 100ms 残す
      const timeout = Math.floor(Math.min(BUDGET.endCap, remaining));
      if (timeout < MIN_CALL_MS) {
        outcome.unknown += 1;
        log("warn", { event: "event.deferred", reason: "end_failed", ...meta });
        return;
      }
      let result: RpcResult<"end_without_reply"> | undefined;
      try {
        result = await deps.rpc(
          "end_without_reply",
          { p_event_id: event.eventId, p_claim_token: event.token, p_retryable: true, p_error_code: "after_schedule_failed" },
          timeout,
        );
      } catch {
        result = undefined; // 同期・非同期どちらの例外も外に出さない（結果不明として扱い、呼び直さない）
      }
      if (result?.ok) outcome.released += 1;
      else {
        outcome.unknown += 1;
        if (result) logRpcFailure("end_without_reply", result.error, meta, { phase: "sync" });
      }
    }),
  );
  return outcome;
}

/** finish_reply。失敗しても返信の結果は変えない（返信の失敗と記録の失敗を混同しない） */
async function finishReply(
  deps: ProcessDeps,
  eventId: string,
  token: string,
  r: { status: FinishStatus; outcome: FinishOutcome; errorCode: string | null; httpStatus: number | null },
  meta: Meta,
  /** 返信を試みた場合だけ、判定の種類を記録のログに付ける（返信しなかったイベントを answer と記録しない） */
  decisionFields: Pick<ReplyDecision, "decision" | "unavailableCause" | "aiResult" | "aiCandidateCount" | "aiDurationMs"> | Record<string, never> = {},
): Promise<void> {
  const timeout = deps.budget.timeoutFor(BUDGET.finishCap);
  if (timeout === null) {
    // 記録できない。行は許可済みのまま残り、期限切れ後の claim で unknown になる（二重返信しない）
    log("warn", { event: "event.not_replied", reason: "finish_skipped", replyStatus: r.status, replyOutcome: r.outcome, ...meta });
    return;
  }
  const finishStartedAt = deps.monotonicNow();
  const finish = await deps.rpc(
    "finish_reply",
    { p_event_id: eventId, p_claim_token: token, p_status: r.status, p_reply_outcome: r.outcome, p_error_code: r.errorCode, p_http_status: r.httpStatus },
    timeout,
  );
  const finishDurationMs = Math.max(0, Math.round(deps.monotonicNow() - finishStartedAt));
  if (!finish.ok) {
    logRpcFailure("finish_reply", finish.error, meta, { rpcDurationMs: finishDurationMs, phase: "after" });
    log("warn", { event: "event.not_replied", reason: "finish_failed", replyStatus: r.status, replyOutcome: r.outcome, ...meta });
    return;
  }
  log(finish.data ? "info" : "warn", {
    event: "event.recorded",
    replyStatus: r.status,
    replyOutcome: r.outcome,
    recorded: finish.data,
    finishDurationMs,
    ...decisionFields,
    ...meta,
  });
}
