import { randomUUID } from "node:crypto";
import { loadAiClassifier } from "@/lib/ai/faq-classifier";
import { createCatalogLoader } from "@/lib/answer/catalog-loader";
import { loadHandoffDeps } from "@/lib/notify/config";
import { readBodyWithLimit } from "@/lib/http/read-body";
import { log } from "@/lib/logger";
import { replyText } from "@/lib/line/reply";
import { verifyLineSignature } from "@/lib/line/signature";
import { classifyEvent, parseWebhookBody } from "@/lib/line/webhook-schema";
import { callRpc, loadSupabaseConfig } from "@/lib/supabase/rpc";
import {
  type ClaimPhaseResult,
  type ProcessDeps,
  type ReplyEventInput,
  claimEvents,
  processClaimedEvents,
  releaseClaimsAfterScheduleFailure,
} from "@/lib/webhook/process-reply-event";
import { scheduleAfter } from "@/lib/webhook/schedule-after";
import { C2_LIMITS, TimeBudget } from "@/lib/webhook/time-budget";

/**
 * node:crypto を使うため Node.js ランタイムを明示する。
 * ※ Cache Components を有効化する場合はこの export を削除する必要がある（Next.js 16 ドキュメント）。
 */
export const runtime = "nodejs";

/** 本文サイズの上限（1MB）。LINE の Webhook 本文は通常これより十分小さい */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 1回の Webhook で処理するイベント数の上限（暫定値）。
 * 超過分は処理せず、件数だけを集計ログに残す。超過分のイベントは失われる
 * （永続化・キュー・復旧処理は商用化に向けて後続工程で検討する）。
 */
const MAX_EVENTS_PER_WEBHOOK = 100;

// 返信の上限（1 回の Webhook で 5 件）と重複処理防止は src/lib/webhook/process-reply-event.ts（②-D2）

/**
 * LINE Webhook（POST /api/webhook）— 重複処理防止（②-D2）＋ FAQ・メニューによる自動返信（②-D3）
 *
 * 1. LINE の環境変数の確認（なければ 500。ログには変数名のみ）
 * 2. 本文サイズ上限（Content-Length の事前確認＋ストリームでの監視。超過は 413）
 * 3. 生の本文（バイト列）で署名検証（不正なら 401、以降は何もしない。DB も呼ばない）
 * 4. JSON 解析・構造確認（不正なら 400）
 * 5. 受信ログ → イベントを分類（返信対象は 1対1チャットのテキストだけ）
 * 6. 返信対象があれば Supabase の設定を確認（不足・不正なら 500。DB を経由しない返信はしない）
 * 7. 返信対象の処理権（claim）を取る（応答の前。受信から 1,500ms が目標。process-reply-event.ts の claimEvents）。
 *    claim に成功したもの・結果待ちのものは、after() で回答処理を行う（応答の後。受信から 25 秒まで。processClaimedEvents）。
 *    返信文は、承認済みの FAQ・メニューとの完全一致で決める（src/lib/answer。一覧の取得は Webhook ごとに最大 1 回）。
 *    after() は best-effort で再試行されない。C2 は学習・試作向けで、イベントの消失防止は保証しない（②-D4 C2 設計メモ）。
 * 8. やり直しが必要なイベント・結果待ちのイベントが 1 件でもあれば 503、なければ 200（200 は「回答した」ことを意味しない）。
 *    503 を返しても、LINE による再送や、その後の返信の成功は保証されない（再送は設定が有効な場合だけで、回数・間隔は非公開）。
 *    処理時間：LINE 公式資料（英語版）の request_timeout の基準は 2 秒以内の応答。内部の予算 1,800ms はプロジェクト独自の目標で、
 *    実行環境によっては厳密には守れない。
 */
export async function POST(request: Request): Promise<Response> {
  // 経過時間の測定と、イベント処理で共有する時間予算（受信の時点から数える。回答処理の期限は受信から 25 秒）
  const budget = new TimeBudget(C2_LIMITS.afterDeadlineMs);
  const elapsed = () => Math.round(budget.elapsed());
  // ログの対応づけ用（受信ごとの乱数。利用者のデータから作らない）
  const requestId = randomUUID();

  const channelSecret = process.env.LINE_CHANNEL_SECRET;
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!channelSecret || !accessToken) {
    if (!channelSecret) log("error", { event: "config.missing_env", missingEnv: "LINE_CHANNEL_SECRET" });
    if (!accessToken) log("error", { event: "config.missing_env", missingEnv: "LINE_CHANNEL_ACCESS_TOKEN" });
    return new Response(null, { status: 500 });
  }

  // Content-Length が上限を超えていれば読まずに拒否する
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    log("warn", { event: "webhook.rejected", reason: "body_too_large", durationMs: elapsed() });
    return new Response(null, { status: 413 });
  }

  // Content-Length がない・偽りの場合に備え、ストリームで上限を監視しながら読む
  const read = await readBodyWithLimit(request, MAX_BODY_BYTES);
  if (!read.ok) {
    log("warn", { event: "webhook.rejected", reason: read.reason, durationMs: elapsed() });
    return new Response(null, { status: read.reason === "body_too_large" ? 413 : 400 });
  }
  const rawBody = read.bytes;

  // 文字列に変換する前のバイト列で署名を検証する
  const signature = request.headers.get("x-line-signature");
  if (!verifyLineSignature(rawBody, signature, channelSecret)) {
    log("warn", {
      event: "webhook.rejected",
      reason: signature ? "invalid_signature" : "missing_signature",
      durationMs: elapsed(),
    });
    return new Response(null, { status: 401 });
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
  } catch {
    log("warn", { event: "webhook.rejected", reason: "invalid_json", durationMs: elapsed() });
    return new Response(null, { status: 400 });
  }

  const body = parseWebhookBody(json);
  if (!body.ok) {
    log("warn", { event: "webhook.rejected", reason: "invalid_structure", durationMs: elapsed() });
    return new Response(null, { status: 400 });
  }

  // 受信成功（返信の成否とは別に記録する）
  log("info", { event: "webhook.received", count: body.events.length, requestId });

  const events = body.events.slice(0, MAX_EVENTS_PER_WEBHOOK);
  const overflow = body.events.length - events.length;
  if (overflow > 0) {
    // 超過分は処理しない（失われる）。件数だけを1行で記録する
    log("warn", { event: "event.skipped", reason: "event_limit", count: overflow });
  }

  // 分類（同期処理）。1 件で例外が起きても、ほかのイベントは処理する
  const replyTargets: ReplyEventInput[] = [];
  let classifyFailed = 0;
  for (const event of events) {
    try {
      const classified = classifyEvent(event);
      if (classified.kind === "invalid") {
        log("warn", { event: "event.skipped", reason: "invalid_event", requestId });
      } else if (classified.kind === "skip") {
        log("info", { event: "event.skipped", reason: classified.reason, ...classified.meta, requestId });
      } else {
        replyTargets.push({
          replyToken: classified.replyToken,
          text: classified.text,
          ...(classified.nonText ? { nonText: true } : {}),
          meta: { ...classified.meta, requestId },
          webhookEventId: classified.webhookEventId,
          timestamp: classified.timestamp,
        });
      }
    } catch {
      classifyFailed += 1;
    }
  }
  if (classifyFailed > 0) {
    // 想定外の失敗は件数だけを1行に集計する（例外オブジェクトはログに渡さない）
    log("error", { event: "event.failed", reason: "unexpected_error", count: classifyFailed });
  }

  let retry = 0;
  if (replyTargets.length > 0) {
    // 重複を防げないまま返信しないため、Supabase の設定がなければ返信せずに 500
    const supabase = loadSupabaseConfig();
    if (!supabase.ok) {
      const missingEnv =
        supabase.error === "missing_url" ? "SUPABASE_URL" : supabase.error === "missing_secret_key" ? "SUPABASE_SECRET_KEY" : undefined;
      if (missingEnv) log("error", { event: "config.missing_env", missingEnv });
      else log("error", { event: "config.invalid_env", reason: supabase.error });
      return new Response(null, { status: 500 });
    }
    const config = supabase.config;
    const rpc: ProcessDeps["rpc"] = (name, args, timeoutMs) => callRpc(name, args, { config, timeoutMs });
    // STEP3-③：AI 分類（既定は無効）。設定不備なら AI を使わずに従来どおり判定する（返信は止めない）
    const aiConfig = loadAiClassifier();
    if (!aiConfig.enabled && aiConfig.reason !== "disabled") log("warn", { event: "config.invalid_env", reason: aiConfig.reason });
    const deps: ProcessDeps = {
      rpc,
      reply: (replyToken, text, timeoutMs) => replyText({ replyToken, text, accessToken, timeoutMs }),
      budget,
      limits: C2_LIMITS,
      monotonicNow: () => performance.now(),
      wallNow: () => Date.now(),
      // STEP3-④：承認は DB（bot_list_approvals）から取得する
      catalog: createCatalogLoader({ rpc, budget }),
      handoff: loadHandoffDeps(accessToken),
      ai: aiConfig.enabled ? aiConfig.classifier : null,
    };
    const claims = await claimEvents(replyTargets, deps);
    retry = claims.retry + claims.pending.length;
    if (claims.claimed.length + claims.pending.length > 0) {
      retry += await schedule(claims, deps, requestId, elapsed);
    }
  }

  const status = retry > 0 ? 503 : 200;
  log("info", { event: "webhook.completed", count: body.events.length, status, durationMs: elapsed(), requestId, phase: "sync" });
  return new Response(null, { status });
}

/**
 * claim 済み・結果待ちのイベントの回答処理を after() に予約する。戻り値は、予約に失敗して処理できなくなった件数（503 の対象）。
 *
 * 予約に失敗した場合（2026-12-22 承認の条件 B）：
 * - after() の例外は登録の前に同期的に出るため、処理は実行されない。念のため gate で無効化し、実行が始まっていないことも確かめる。
 * - そのうえで、受付番号を持つ claim 済みのイベントだけ処理権を返す（1 回だけ。結果が不明でも呼び直さない）。
 *   結果待ちのイベントは返さない（DB に「処理中」の行が残る可能性があり、検知の対象）。
 */
async function schedule(claims: ClaimPhaseResult, deps: ProcessDeps, requestId: string, elapsed: () => number): Promise<number> {
  const counts = { claimedCount: claims.claimed.length, pendingCount: claims.pending.length };
  const gate = { cancelled: false, started: false };
  try {
    scheduleAfter(async () => {
      if (gate.cancelled) return;
      gate.started = true;
      await runAfterPhase(claims, deps, requestId, counts, elapsed);
    });
  } catch {
    gate.cancelled = true;
    if (gate.started) {
      // ここには来ない想定（実行状況が不明なので返却しない）
      log("error", { event: "after.failed", reason: "after_schedule_failed", requestId, ...counts, durationMs: elapsed() });
      return counts.claimedCount;
    }
    const released = await releaseClaimsAfterScheduleFailure(claims.claimed, deps);
    log("error", {
      event: "after.failed",
      reason: "after_schedule_failed",
      requestId,
      ...counts,
      releasedCount: released.released,
      releaseUnknownCount: released.unknown,
      durationMs: elapsed(),
    });
    return counts.claimedCount; // 結果待ちの分は呼び出し側で 503 の対象に数え済み
  }
  log("info", { event: "after.scheduled", requestId, ...counts, durationMs: elapsed() });
  return 0;
}

/** after の中の処理。例外を外に出さず、開始・完了の件数をログに残す（未完了は after.scheduled との対応で検知する） */
async function runAfterPhase(
  claims: ClaimPhaseResult,
  deps: ProcessDeps,
  requestId: string,
  counts: { claimedCount: number; pendingCount: number },
  elapsed: () => number,
): Promise<void> {
  try {
    const o = await processClaimedEvents(claims, deps);
    log(o.retry + o.unexpected > 0 ? "warn" : "info", {
      event: "after.completed",
      requestId,
      phase: "after",
      ...counts,
      repliedCount: o.replied,
      doneCount: o.done,
      retryCount: o.retry,
      unexpectedCount: o.unexpected,
      durationMs: elapsed(),
    });
  } catch {
    log("error", { event: "after.failed", reason: "after_exception", requestId, phase: "after", ...counts, durationMs: elapsed() });
  }
}
