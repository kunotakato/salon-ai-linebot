/**
 * 安全なログ出力。
 *
 * - 型（LogFields）で渡せる項目を制限するだけでなく、出力直前に**項目ごとに値の形式を検証**し、
 *   合格した値だけを出力する（文字列の切り詰めには頼らない）。
 * - 許可されていない項目・形式に合わない値は出力せず、件数だけを droppedFields に記録する。
 * - 出さないもの：チャネルシークレット、アクセストークン、Authorization ヘッダー、
 *   署名、replyToken、userId、メッセージ本文、受信本文、外部APIのエラー本文、例外オブジェクト。
 */

const LOG_EVENT_NAMES = [
  "config.missing_env",
  "webhook.rejected",
  "webhook.received",
  "webhook.completed",
  "event.skipped",
  "event.failed",
  "reply.succeeded",
  "reply.failed",
  // ②-D2：重複処理防止
  "config.invalid_env",
  "event.claim",
  "event.recorded",
  "event.not_replied",
  "event.deferred",
  "rpc.failed",
  // ②-D3：FAQ・メニューの一覧（Webhook ごとの集計）
  "catalog.loaded",
  // ②-D4 C2：応答の後（after()）の処理
  "after.scheduled",
  "after.completed",
  "after.failed",
  "claim.pending_resolved",
  // STEP3-④：対応待ち・オーナー通知・管理画面
  "handoff.recorded",
  "notify.skipped",
  "notify.finished",
  "admin.action",
] as const;
export type LogEventName = (typeof LOG_EVENT_NAMES)[number];

/** ログに出す理由は固定値のみ（利用者由来の文字列を入れない） */
const LOG_REASONS = [
  "missing_signature",
  "invalid_signature",
  "body_too_large",
  "body_read_failed",
  "invalid_json",
  "invalid_structure",
  "invalid_event",
  "event_limit",
  "standby_mode",
  "invalid_mode",
  "not_message",
  "not_user_chat",
  "not_text",
  "no_reply_token",
  "empty_text",
  "text_too_long",
  "reply_limit",
  "timeout",
  "http_error",
  "network_error",
  "unexpected_error",
  // ②-D2：重複処理防止（いずれも固定の値）
  "missing_url",
  "invalid_url",
  "missing_secret_key",
  "invalid_secret_key",
  "secret_in_public_env",
  "reply_window_expired",
  "time_budget_exhausted",
  "claim_failed",
  "claim_rejected",
  "in_progress",
  "begin_denied",
  "begin_reply_failed",
  "reply_deadline_exceeded",
  "finish_failed",
  "finish_skipped",
  "end_failed",
  // ②-D4 C2
  "claim_pending",
  "after_schedule_failed",
  "after_exception",
  // STEP3-③：AI 分類の設定不備（AI を使わずに従来どおり判定する）
  "missing_ai_key",
  "invalid_ai_key",
  "ai_key_in_public_env",
  // STEP3-④：通知の設定不備・送らなかった理由
  "missing_owner_id",
  "invalid_owner_id",
  "notify_not_acquired",
  "notify_acquire_failed",
  "notify_finish_failed",
  "handoff_failed",
] as const;
export type LogReason = (typeof LOG_REASONS)[number];

/** ログに出してよいイベント種別（未知の値は呼び出し側で "other" にする） */
export const LOG_EVENT_TYPES = [
  "message", "unsend", "follow", "unfollow", "join", "leave", "memberJoined",
  "memberLeft", "postback", "videoPlayComplete", "beacon", "accountLink",
  "things", "membership", "module", "activated", "deactivated", "botSuspended",
  "botResumed", "other",
] as const;

/** ログに出してよいメッセージ種別（未知の値は呼び出し側で "other" にする） */
export const LOG_MESSAGE_TYPES = [
  "text", "image", "video", "audio", "file", "location", "sticker", "other",
] as const;

const MISSING_ENV_NAMES = ["LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN", "SUPABASE_URL", "SUPABASE_SECRET_KEY"] as const;

/** ログに出してよい値の一覧（②-D2）。claim_event の結果名・RPC 名・失敗の種類・DB の変更・返信結果の分類 */
const CLAIM_RESULT_NAMES = [
  "claimed", "reclaimed", "too_old", "retry", "in_progress",
  "duplicate_succeeded", "duplicate_failed", "duplicate_unknown", "stale_marked_unknown",
] as const;
const RPC_NAMES = [
  "claim_event", "begin_reply", "finish_reply", "end_without_reply", "bot_list_active_faqs", "bot_list_active_menus",
  "bot_list_approvals", "record_handoff", "notify_try_acquire", "notify_finish",
] as const;
/** STEP3-④：対応待ちの分類・通知の結果・管理画面の操作（固定の値） */
const HANDOFF_REASON_VALUES = ["staff", "unavailable", "reply_failed", "not_replied"] as const;
const NOTIFY_RESULT_VALUES = ["sent", "rejected", "unknown", "not_sent"] as const;
const ADMIN_ACTIONS = [
  "login", "logout", "faq_create", "faq_update", "faq_active", "menu_create", "menu_update", "menu_active",
  "approve", "revoke", "handoff_status",
  // STEP4：お知らせの一斉配信
  "broadcast_create", "broadcast_send", "broadcast_resolve",
] as const;
const ADMIN_RESULTS = ["ok", "denied", "invalid", "stale", "failed"] as const;
/** STEP4：一斉配信の送信の結果（固定の値。文・宛先は出さない） */
const BROADCAST_OUTCOMES = [
  "sent", "failed", "unknown", "unrecorded_sent", "unrecorded_failed", "unrecorded_unknown", "off", "confirm", "not_draft", "busy", "mismatch", "quota", "quota_unknown", "audience_unknown",
  "error_not_found", "error_stale", "error_invalid", "error_duplicate", "error_denied", "error_failed",
] as const;
const RPC_KINDS = ["config", "invalid_input", "auth", "timeout", "network", "server", "unexpected_response", "not_allowed"] as const;
const RPC_COMMITS = ["not_applied", "unknown"] as const;
const REPLY_STATUSES = ["succeeded", "failed", "unknown"] as const;
const REPLY_OUTCOMES = ["sent", "rejected", "not_attempted", "unknown"] as const;
/** ②-D3：判定の種類と、一覧の取得の結果（エラーの種類。顧客の内容ではない） */
const DECISIONS = ["answer", "clarify", "staff", "greeting", "unavailable", "non_text"] as const;
const CATALOG_FAIL_REASONS = [
  "timeout", "network", "http", "unexpected_response", "rpc_error", "time_budget_exhausted", "index_error",
] as const;
const UNAVAILABLE_CAUSES = [...CATALOG_FAIL_REASONS, "decide_exception"] as const;
const CATALOG_RESULTS = ["ok", ...CATALOG_FAIL_REASONS] as const;
const PHASES = ["sync", "after"] as const;
/** STEP3-③：AI 分類の結果（固定の値。decide-ai.ts の AI_RESULTS と同じ。本文・候補・選んだ ID は出さない） */
const AI_RESULT_VALUES = [
  "selected", "none", "invalid_id", "condition_failed", "too_long", "excluded", "possible_pii", "no_candidates",
  "too_many_candidates", "time_budget_exhausted", "timeout", "rate_limited", "auth", "billing", "bad_request", "server",
  "network", "refusal", "invalid_output", "unexpected",
] as const;
/** PostgreSQL / PostgREST のエラーコード */
const PG_CODE_PATTERN = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;

export type LogFields = {
  event: LogEventName;
  missingEnv?: (typeof MISSING_ENV_NAMES)[number];
  reason?: LogReason;
  count?: number;
  webhookEventId?: string;
  isRedelivery?: boolean;
  eventType?: string;
  messageType?: string;
  status?: number;
  lineRequestId?: string;
  /** Webhook 処理（POST ハンドラ）開始からの累積時間（ms） */
  durationMs?: number;
  /**
   * 返信関数（replyText）の実行時間（ms）。返信成功・失敗のログにだけ付ける。
   * 純粋なネットワーク通信時間ではない（関数内の前後処理や、並列実行時の待ち時間を含みうる）。
   */
  replyDurationMs?: number;
  // ②-D2（受付番号 claim_token・replyToken・本文・userId は項目自体を設けない）
  claimResult?: (typeof CLAIM_RESULT_NAMES)[number];
  attemptCount?: number;
  rpcName?: (typeof RPC_NAMES)[number];
  rpcKind?: (typeof RPC_KINDS)[number];
  rpcCommit?: (typeof RPC_COMMITS)[number];
  pgCode?: string;
  replyStatus?: (typeof REPLY_STATUSES)[number];
  replyOutcome?: (typeof REPLY_OUTCOMES)[number];
  /** finish_reply が記録できたか（false：処理権を失っていた） */
  recorded?: boolean;
  // ②-D3（FAQ・メニューの ID、staff の理由の区別、個別判断の分類名、本文・返信文は項目自体を設けない）
  decision?: (typeof DECISIONS)[number];
  unavailableCause?: (typeof UNAVAILABLE_CAUSES)[number];
  catalogResult?: (typeof CATALOG_RESULTS)[number];
  faqCount?: number;
  menuCount?: number;
  approvedFaqCount?: number;
  approvedMenuCount?: number;
  collisionCount?: number;
  paraphraseIgnoredCount?: number;
  blockedKeyCount?: number;
  invalidApprovalCount?: number;
  // ②-D4 C2（requestId は受信ごとの乱数。利用者のデータから作らない）
  requestId?: string;
  /** 応答の前（sync）か後（after）か */
  phase?: (typeof PHASES)[number];
  /** RPC 1 回の所要時間（ms。呼び出しの前後で測る） */
  rpcDurationMs?: number;
  beginDurationMs?: number;
  finishDurationMs?: number;
  claimedCount?: number;
  pendingCount?: number;
  repliedCount?: number;
  doneCount?: number;
  retryCount?: number;
  unexpectedCount?: number;
  releasedCount?: number;
  releaseUnknownCount?: number;
  // STEP3-③
  aiResult?: (typeof AI_RESULT_VALUES)[number];
  aiCandidateCount?: number;
  aiDurationMs?: number;
  // STEP3-④
  handoffReason?: (typeof HANDOFF_REASON_VALUES)[number];
  notifyResult?: (typeof NOTIFY_RESULT_VALUES)[number];
  openCount?: number;
  adminAction?: (typeof ADMIN_ACTIONS)[number];
  adminResult?: (typeof ADMIN_RESULTS)[number];
  // STEP4
  broadcastOutcome?: (typeof BROADCAST_OUTCOMES)[number];
};

type LogValue = string | number | boolean;

const oneOf =
  (values: readonly string[]) =>
  (v: unknown): v is string =>
    typeof v === "string" && values.includes(v);

const isNonNegativeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** webhookEventId は ULID（英大文字・数字26文字） */
const WEBHOOK_EVENT_ID_PATTERN = /^[0-9A-Z]{26}$/;
/** x-line-request-id は UUID */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 項目ごとの値の検証（ここにない項目は出力しない） */
const VALIDATORS: { [K in keyof LogFields]-?: (v: unknown) => boolean } = {
  event: oneOf(LOG_EVENT_NAMES),
  missingEnv: oneOf(MISSING_ENV_NAMES),
  reason: oneOf(LOG_REASONS),
  count: isNonNegativeInt,
  webhookEventId: (v) => typeof v === "string" && WEBHOOK_EVENT_ID_PATTERN.test(v),
  isRedelivery: (v) => typeof v === "boolean",
  eventType: oneOf(LOG_EVENT_TYPES),
  messageType: oneOf(LOG_MESSAGE_TYPES),
  status: (v) => typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599,
  lineRequestId: (v) => typeof v === "string" && UUID_PATTERN.test(v),
  durationMs: isNonNegativeInt,
  replyDurationMs: isNonNegativeInt,
  claimResult: oneOf(CLAIM_RESULT_NAMES),
  attemptCount: isNonNegativeInt,
  rpcName: oneOf(RPC_NAMES),
  rpcKind: oneOf(RPC_KINDS),
  rpcCommit: oneOf(RPC_COMMITS),
  pgCode: (v) => typeof v === "string" && PG_CODE_PATTERN.test(v),
  replyStatus: oneOf(REPLY_STATUSES),
  replyOutcome: oneOf(REPLY_OUTCOMES),
  recorded: (v) => typeof v === "boolean",
  decision: oneOf(DECISIONS),
  unavailableCause: oneOf(UNAVAILABLE_CAUSES),
  catalogResult: oneOf(CATALOG_RESULTS),
  faqCount: isNonNegativeInt,
  menuCount: isNonNegativeInt,
  approvedFaqCount: isNonNegativeInt,
  approvedMenuCount: isNonNegativeInt,
  collisionCount: isNonNegativeInt,
  paraphraseIgnoredCount: isNonNegativeInt,
  blockedKeyCount: isNonNegativeInt,
  invalidApprovalCount: isNonNegativeInt,
  requestId: (v) => typeof v === "string" && UUID_PATTERN.test(v),
  phase: oneOf(PHASES),
  rpcDurationMs: isNonNegativeInt,
  beginDurationMs: isNonNegativeInt,
  finishDurationMs: isNonNegativeInt,
  claimedCount: isNonNegativeInt,
  pendingCount: isNonNegativeInt,
  repliedCount: isNonNegativeInt,
  doneCount: isNonNegativeInt,
  retryCount: isNonNegativeInt,
  unexpectedCount: isNonNegativeInt,
  releasedCount: isNonNegativeInt,
  releaseUnknownCount: isNonNegativeInt,
  aiResult: oneOf(AI_RESULT_VALUES),
  aiCandidateCount: isNonNegativeInt,
  aiDurationMs: isNonNegativeInt,
  handoffReason: oneOf(HANDOFF_REASON_VALUES),
  notifyResult: oneOf(NOTIFY_RESULT_VALUES),
  openCount: isNonNegativeInt,
  adminAction: oneOf(ADMIN_ACTIONS),
  adminResult: oneOf(ADMIN_RESULTS),
  broadcastOutcome: oneOf(BROADCAST_OUTCOMES),
};

/**
 * 出力してよい項目・値だけを取り出す。
 * event が不正な場合は "log.invalid" に置き換える。
 */
export function sanitizeLogFields(fields: LogFields): Record<string, LogValue> {
  const out: Record<string, LogValue> = {};
  let dropped = 0;
  const source = fields as Record<string, unknown>;

  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value === undefined) continue;
    const validate = Object.prototype.hasOwnProperty.call(VALIDATORS, key)
      ? VALIDATORS[key as keyof LogFields]
      : undefined;
    if (validate && validate(value)) {
      out[key] = value as LogValue;
    } else {
      dropped += 1;
    }
  }

  if (!("event" in out)) out.event = "log.invalid";
  if (dropped > 0) out.droppedFields = dropped;
  return out;
}

export function log(level: "info" | "warn" | "error", fields: LogFields): void {
  let line: string;
  try {
    line = JSON.stringify({ level, ...sanitizeLogFields(fields) });
  } catch {
    // ログ処理の失敗で本処理を止めない（例外の内容は出さない）
    line = JSON.stringify({ level, event: "log.invalid" });
  }
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}
