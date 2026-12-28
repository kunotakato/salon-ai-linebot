/**
 * Supabase の RPC（データベース関数）をサーバー側から呼び出す共通部品。
 *
 * - サーバー専用：`import "server-only"` により、クライアントコンポーネントから読み込むとビルドエラーになる。
 * - 呼び出せる関数は設計済みの 6 つだけ（RPC_SPECS）。引数と戻り値はマイグレーション
 *   `supabase/migrations/20261212000200_functions.sql` と一致させ、送信前・受信後の両方で検証する。
 * - secret key は `apikey` ヘッダーで送る（新しい API キーの方式）。
 * - タイムアウトは、接続から応答本文の読み取りまでを含めた全体にかける。
 * - 自動再試行はしない。リダイレクトは追わない。
 * - 例外を投げず、結果を RpcResult で返す。結果には secret key・リクエスト本文・応答本文・
 *   例外メッセージを入れない（HTTP ステータスと、形式を確認したエラーコードだけ）。
 * - この部品自身はログを出さない（ログは呼び出し側が logger で固定の項目だけを出す）。
 */
import "server-only";
import { readBodyWithLimit } from "@/lib/http/read-body";

/** RPC 1 回あたりのタイムアウトの既定値。Webhook の処理時間の目標（1,800ms。プロジェクト独自の目標。LINE 公式資料の request_timeout の基準は 2 秒以内の応答）に収めるため短くする。実際の値は呼び出し側が時間予算から決める */
export const RPC_TIMEOUT_MS = 1000;
/** RPC のタイムアウトの下限（これ未満を指定しても 100ms に切り上げる。呼び出し側は 100ms 未満では呼ばないこと） */
export const RPC_TIMEOUT_MIN_MS = 100;
const RPC_TIMEOUT_MAX_MS = 5000;
/** 応答本文の上限（FAQ・メニュー一覧を含めても十分な大きさ） */
const RPC_MAX_RESPONSE_BYTES = 512 * 1024;

// ---------------------------------------------------------------------------
// 設定（環境変数）
// ---------------------------------------------------------------------------

export type SupabaseConfig = { readonly baseUrl: string; readonly secretKey: string };

export type ConfigError = "missing_url" | "invalid_url" | "missing_secret_key" | "invalid_secret_key" | "secret_in_public_env";

/** 接続先は Supabase のプロジェクト URL（https://<20 文字の ref>.supabase.co）に限る */
const SUPABASE_HOST_PATTERN = /^[a-z0-9]{20}\.supabase\.co$/;
/** secret key の形式（値そのものは結果・ログに出さない） */
const SECRET_KEY_PATTERN = /^sb_secret_[A-Za-z0-9_-]{16,200}$/;

type Env = Record<string, string | undefined>;

/**
 * 環境変数から接続設定を読み、形式を検証する。通信はしない。
 * NEXT_PUBLIC_ 付きの環境変数に secret key が入っている場合も拒否する（ブラウザに渡る危険があるため）。
 */
export function loadSupabaseConfig(env: Env = process.env): { ok: true; config: SupabaseConfig } | { ok: false; error: ConfigError } {
  if (hasSecretInPublicEnv(env)) return { ok: false, error: "secret_in_public_env" };
  return validateConfigValues(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
}

function hasSecretInPublicEnv(env: Env): boolean {
  return Object.entries(env).some(
    ([name, value]) => name.startsWith("NEXT_PUBLIC_") && typeof value === "string" && value.trim().startsWith("sb_secret_"),
  );
}

/** URL とキーの形式を検証する（環境変数から読む場合も、config を直接渡す場合も同じ基準） */
function validateConfigValues(
  rawUrl: string | undefined,
  secretKey: string | undefined,
): { ok: true; config: SupabaseConfig } | { ok: false; error: ConfigError } {
  if (typeof rawUrl !== "string" || !rawUrl) return { ok: false, error: "missing_url" };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  const isBareOrigin =
    rawUrl === url.origin || rawUrl === `${url.origin}/`; // パス・クエリ・ユーザー情報・ポートを含めない
  if (url.protocol !== "https:" || !SUPABASE_HOST_PATTERN.test(url.hostname) || url.port !== "" || !isBareOrigin) {
    return { ok: false, error: "invalid_url" };
  }

  if (typeof secretKey !== "string" || !secretKey) return { ok: false, error: "missing_secret_key" };
  if (!SECRET_KEY_PATTERN.test(secretKey)) return { ok: false, error: "invalid_secret_key" };

  return { ok: true, config: { baseUrl: url.origin, secretKey } };
}

// ---------------------------------------------------------------------------
// 関数ごとの引数・戻り値の型（マイグレーションと一致させる）
// ---------------------------------------------------------------------------

/** claim_event の r_result（マイグレーションが返す値のすべて） */
export const CLAIM_RESULTS = [
  "claimed",
  "reclaimed",
  "too_old",
  "retry",
  "in_progress",
  "duplicate_succeeded",
  "duplicate_failed",
  "duplicate_unknown",
  "stale_marked_unknown",
] as const;
export type ClaimResult = (typeof CLAIM_RESULTS)[number];

export type ClaimEventArgs = {
  /** LINE の webhookEventId（ULID：英大文字と数字の 26 文字） */
  p_event_id: string;
  /** イベント種別（英字 1〜40 文字）。不明なら null */
  p_event_type: string | null;
  p_is_redelivery: boolean;
  /** イベント発生時刻（ISO 8601、タイムゾーン付き） */
  p_event_timestamp: string;
  /** 顧客の参照値（SHA-256 の 16 進 64 文字）。userId そのものは渡さない */
  p_customer_ref?: string | null;
  /** 処理権の期限（秒、5〜120。省略時は DB の既定値 20） */
  p_lease_seconds?: number;
};
export type ClaimEventRow = {
  r_result: ClaimResult;
  /** claimed・reclaimed のときだけ値がある */
  r_claim_token: string | null;
  r_attempt_count: number;
};

export type BeginReplyArgs = { p_event_id: string; p_claim_token: string };

export const FINISH_COMBINATIONS = [
  ["succeeded", "sent"],
  ["failed", "rejected"],
  ["failed", "not_attempted"],
  ["unknown", "rejected"],
  ["unknown", "unknown"],
] as const;
export type FinishStatus = (typeof FINISH_COMBINATIONS)[number][0];
export type FinishOutcome = (typeof FINISH_COMBINATIONS)[number][1];
export type FinishReplyArgs = {
  p_event_id: string;
  p_claim_token: string;
  p_status: FinishStatus;
  p_reply_outcome: FinishOutcome;
  /** 英小文字・数字・_ の 1〜60 文字。なければ null */
  p_error_code: string | null;
  /** 100〜599。なければ null */
  p_http_status: number | null;
};

export type EndWithoutReplyArgs = {
  p_event_id: string;
  p_claim_token: string;
  p_retryable: boolean;
  p_error_code: string | null;
};

export type FaqRow = {
  id: number;
  category: string;
  question: string;
  answer: string;
  keywords: string[];
  conditions: string | null;
};
export type MenuRow = {
  id: number;
  name: string;
  price_yen: number | null;
  price_note: string | null;
  duration_min: number | null;
  conditions: string | null;
};

/** STEP3-④：Bot 用の承認の一覧（今の版と一致し、対象が有効なものだけ。DB 側で絞り込み済み） */
export type ApprovalRow = {
  kind: "faq" | "menu";
  /** 承認の対象の ID（承認は種類・ID・ハッシュの組で照合する） */
  target_id: number;
  sha256: string;
  /** FAQ だけ（メニューは null） */
  requires: string[] | null;
  /** 承認日（YYYY-MM-DD、日本時間） */
  approved_on: string;
};
/** STEP3-④：対応待ちの分類（固定の値。本文などは保存しない） */
export const HANDOFF_REASONS = ["staff", "unavailable", "reply_failed", "not_replied"] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];
export type RecordHandoffArgs = { p_event_id: string; p_reason: HandoffReason };
export type NotifyAcquireRow = { r_token: string; r_open_count: number };
/** not_sent：枠を得たが時間が足りず送らなかった */
export const NOTIFY_RESULTS = ["sent", "rejected", "unknown", "not_sent"] as const;
export type NotifyResult = (typeof NOTIFY_RESULTS)[number];
export type NotifyFinishArgs = { p_token: string; p_result: NotifyResult; p_http_status: number | null };

type NoArgs = Record<string, never>;

/** 関数名と、引数・戻り値の型の対応表 */
export type RpcTypes = {
  claim_event: { args: ClaimEventArgs; result: ClaimEventRow };
  /** 返信してよい残り時間（ミリ秒、0 以上）。許可されないときは null */
  begin_reply: { args: BeginReplyArgs; result: number | null };
  /** 記録できたら true。処理権を失っていたら false */
  finish_reply: { args: FinishReplyArgs; result: boolean };
  end_without_reply: { args: EndWithoutReplyArgs; result: boolean };
  bot_list_active_faqs: { args: NoArgs; result: FaqRow[] };
  bot_list_active_menus: { args: NoArgs; result: MenuRow[] };
  // STEP3-④
  bot_list_approvals: { args: NoArgs; result: ApprovalRow[] };
  /** 新しく記録したら true（同じイベントは 1 件だけ） */
  record_handoff: { args: RecordHandoffArgs; result: boolean };
  /** 送信の枠を得たら行、得られなければ null（1 時間以内に試みた・未通知が 0 件） */
  notify_try_acquire: { args: NoArgs; result: NotifyAcquireRow | null };
  notify_finish: { args: NotifyFinishArgs; result: boolean };
};
export type RpcName = keyof RpcTypes;

// ---------------------------------------------------------------------------
// 結果の型
// ---------------------------------------------------------------------------

/**
 * 失敗の種類。
 * - config：環境変数の不足・不正（通信していない）
 * - invalid_input：引数が不正（送信前の検証、または DB の 22023）
 * - auth：認証・権限の拒否（401・403・42501・PGRST30x）
 * - timeout / network：タイムアウト・通信障害
 * - server：サーバーエラー（5xx）
 * - unexpected_response：リダイレクト、想定外の 4xx、本文の形式違反、上限超過など
 * - not_allowed：対象外の関数名（通信していない）
 */
export type RpcErrorKind =
  | "config"
  | "invalid_input"
  | "auth"
  | "timeout"
  | "network"
  | "server"
  | "unexpected_response"
  | "not_allowed";

/**
 * DB の変更が確定したかどうか。
 * - "not_applied"：DB は変更されていない（送信していない、または DB がエラーで取り消した）
 * - "unknown"：DB 側で処理が終わっている可能性がある（タイムアウト・通信障害・5xx・応答の形式違反）
 *   → 呼び出し側は「失敗」と決めつけず、未確定として扱う（再試行で確かめない）
 * 読み取り専用の関数（一覧取得）は DB を変更しないため、常に "not_applied"。
 */
export type RpcCommit = "not_applied" | "unknown";

export type RpcError = {
  kind: RpcErrorKind;
  commit: RpcCommit;
  /** HTTP ステータス（応答を受け取った場合のみ） */
  httpStatus?: number;
  /** PostgreSQL / PostgREST のエラーコード（形式を確認できた場合のみ。例：22023、PGRST202） */
  code?: string;
  /** 補足（固定の値のみ） */
  detail?: ConfigError | "redirect" | "body_too_large" | "invalid_json" | "invalid_shape" | "invalid_args";
};

export type RpcResult<N extends RpcName> = { ok: true; data: RpcTypes[N]["result"] } | { ok: false; error: RpcError };

// ---------------------------------------------------------------------------
// 検証（DB の入口の検証と同じ基準。送信前に弾けるものは送らない）
// ---------------------------------------------------------------------------

const EVENT_ID_PATTERN = /^[0-9A-Z]{26}$/;
const EVENT_TYPE_PATTERN = /^[A-Za-z]{1,40}$/;
const CUSTOMER_REF_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_CODE_PATTERN = /^[a-z0-9_]{1,60}$/;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
/** ログ・結果に出してよいエラーコードの形式 */
const PG_CODE_PATTERN = /^(?:[0-9A-Z]{5}|PGRST\d{3})$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";
const isNullableInt = (v: unknown): v is number | null => v === null || isInt(v);
const hasOnlyKeys = (o: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((k) => k in o) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k));
const isErrorCodeArg = (v: unknown) => v === null || (typeof v === "string" && ERROR_CODE_PATTERN.test(v));

type Spec<N extends RpcName> = {
  /** DB を変更する関数か（通信障害時の commit の判定に使う） */
  mutates: boolean;
  validateArgs: (args: unknown) => args is RpcTypes[N]["args"];
  /** PostgREST の応答（JSON）を検証し、戻り値に変換する。形式違反なら undefined */
  parse: (json: unknown) => RpcTypes[N]["result"] | undefined;
};

const noArgs = (args: unknown): args is NoArgs => isObject(args) && Object.keys(args).length === 0;

function parseFaq(row: unknown): FaqRow | undefined {
  if (!isObject(row) || !hasOnlyKeys(row, ["id", "category", "question", "answer", "keywords", "conditions"])) return undefined;
  const { id, category, question, answer, keywords, conditions } = row;
  if (!isInt(id) || typeof category !== "string" || typeof question !== "string" || typeof answer !== "string") return undefined;
  if (!Array.isArray(keywords) || !keywords.every((k) => typeof k === "string") || !isNullableString(conditions)) return undefined;
  return { id, category, question, answer, keywords: keywords as string[], conditions };
}

function parseMenu(row: unknown): MenuRow | undefined {
  if (!isObject(row) || !hasOnlyKeys(row, ["id", "name", "price_yen", "price_note", "duration_min", "conditions"])) return undefined;
  const { id, name, price_yen, price_note, duration_min, conditions } = row;
  if (!isInt(id) || typeof name !== "string" || !isNullableInt(price_yen) || !isNullableString(price_note)) return undefined;
  if (!isNullableInt(duration_min) || !isNullableString(conditions)) return undefined;
  return { id, name, price_yen, price_note, duration_min, conditions };
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseApproval(row: unknown): ApprovalRow | undefined {
  if (!isObject(row) || !hasOnlyKeys(row, ["kind", "target_id", "sha256", "requires", "approved_on"])) return undefined;
  const { kind, target_id, sha256, requires, approved_on } = row;
  if ((kind !== "faq" && kind !== "menu") || typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) return undefined;
  if (!isInt(target_id) || target_id < 1) return undefined;
  if (typeof approved_on !== "string" || !DATE_PATTERN.test(approved_on)) return undefined;
  if (kind === "menu" ? requires !== null : !(Array.isArray(requires) && requires.every((r) => typeof r === "string" && SHA256_PATTERN.test(r)))) {
    return undefined;
  }
  return { kind, target_id, sha256, requires: requires as string[] | null, approved_on };
}

function parseList<T>(json: unknown, parseRow: (row: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(json)) return undefined;
  const rows: T[] = [];
  for (const raw of json) {
    const row = parseRow(raw);
    if (row === undefined) return undefined;
    rows.push(row);
  }
  return rows;
}

export const RPC_SPECS: { readonly [N in RpcName]: Spec<N> } = {
  claim_event: {
    mutates: true,
    validateArgs: (a): a is ClaimEventArgs => {
      if (!isObject(a) || !hasOnlyKeys(a, ["p_event_id", "p_event_type", "p_is_redelivery", "p_event_timestamp"], ["p_customer_ref", "p_lease_seconds"])) {
        return false;
      }
      const ts = a.p_event_timestamp;
      return (
        typeof a.p_event_id === "string" && EVENT_ID_PATTERN.test(a.p_event_id) &&
        (a.p_event_type === null || (typeof a.p_event_type === "string" && EVENT_TYPE_PATTERN.test(a.p_event_type))) &&
        typeof a.p_is_redelivery === "boolean" &&
        typeof ts === "string" && ISO_TIMESTAMP_PATTERN.test(ts) && Number.isFinite(Date.parse(ts)) &&
        (a.p_customer_ref === undefined || a.p_customer_ref === null ||
          (typeof a.p_customer_ref === "string" && CUSTOMER_REF_PATTERN.test(a.p_customer_ref))) &&
        (a.p_lease_seconds === undefined || (isInt(a.p_lease_seconds) && a.p_lease_seconds >= 5 && a.p_lease_seconds <= 120))
      );
    },
    parse: (json) => {
      // returns table → 1 行の配列で返る
      if (!Array.isArray(json) || json.length !== 1) return undefined;
      const row = json[0];
      if (!isObject(row) || !hasOnlyKeys(row, ["r_result", "r_claim_token", "r_attempt_count"])) return undefined;
      const { r_result, r_claim_token, r_attempt_count } = row;
      if (typeof r_result !== "string" || !(CLAIM_RESULTS as readonly string[]).includes(r_result)) return undefined;
      if (!isInt(r_attempt_count) || r_attempt_count < 0) return undefined;
      const needsToken = r_result === "claimed" || r_result === "reclaimed";
      if (needsToken ? !(typeof r_claim_token === "string" && UUID_PATTERN.test(r_claim_token)) : r_claim_token !== null) {
        return undefined;
      }
      return { r_result: r_result as ClaimResult, r_claim_token: r_claim_token as string | null, r_attempt_count };
    },
  },
  begin_reply: {
    mutates: true,
    validateArgs: (a): a is BeginReplyArgs =>
      isObject(a) && hasOnlyKeys(a, ["p_event_id", "p_claim_token"]) &&
      typeof a.p_event_id === "string" && EVENT_ID_PATTERN.test(a.p_event_id) &&
      typeof a.p_claim_token === "string" && UUID_PATTERN.test(a.p_claim_token),
    // null（許可なし）と 0（残り 0 ミリ秒）はどちらも正しい値
    parse: (json) => (json === null ? null : isInt(json) && json >= 0 ? json : undefined),
  },
  finish_reply: {
    mutates: true,
    validateArgs: (a): a is FinishReplyArgs =>
      isObject(a) && hasOnlyKeys(a, ["p_event_id", "p_claim_token", "p_status", "p_reply_outcome", "p_error_code", "p_http_status"]) &&
      typeof a.p_event_id === "string" && EVENT_ID_PATTERN.test(a.p_event_id) &&
      typeof a.p_claim_token === "string" && UUID_PATTERN.test(a.p_claim_token) &&
      FINISH_COMBINATIONS.some(([s, o]) => s === a.p_status && o === a.p_reply_outcome) &&
      isErrorCodeArg(a.p_error_code) &&
      (a.p_http_status === null || (isInt(a.p_http_status) && a.p_http_status >= 100 && a.p_http_status <= 599)),
    parse: (json) => (typeof json === "boolean" ? json : undefined),
  },
  end_without_reply: {
    mutates: true,
    validateArgs: (a): a is EndWithoutReplyArgs =>
      isObject(a) && hasOnlyKeys(a, ["p_event_id", "p_claim_token", "p_retryable", "p_error_code"]) &&
      typeof a.p_event_id === "string" && EVENT_ID_PATTERN.test(a.p_event_id) &&
      typeof a.p_claim_token === "string" && UUID_PATTERN.test(a.p_claim_token) &&
      typeof a.p_retryable === "boolean" && isErrorCodeArg(a.p_error_code),
    parse: (json) => (typeof json === "boolean" ? json : undefined),
  },
  bot_list_active_faqs: { mutates: false, validateArgs: noArgs, parse: (json) => parseList(json, parseFaq) },
  bot_list_active_menus: { mutates: false, validateArgs: noArgs, parse: (json) => parseList(json, parseMenu) },
  bot_list_approvals: { mutates: false, validateArgs: noArgs, parse: (json) => parseList(json, parseApproval) },
  record_handoff: {
    mutates: true,
    validateArgs: (a): a is RecordHandoffArgs =>
      isObject(a) && hasOnlyKeys(a, ["p_event_id", "p_reason"]) &&
      typeof a.p_event_id === "string" && EVENT_ID_PATTERN.test(a.p_event_id) &&
      typeof a.p_reason === "string" && (HANDOFF_REASONS as readonly string[]).includes(a.p_reason),
    parse: (json) => (typeof json === "boolean" ? json : undefined),
  },
  notify_try_acquire: {
    mutates: true,
    validateArgs: noArgs,
    // returns table → 0 行（枠なし）か 1 行
    parse: (json) => {
      if (!Array.isArray(json) || json.length > 1) return undefined;
      if (json.length === 0) return null;
      const row = json[0];
      if (!isObject(row) || !hasOnlyKeys(row, ["r_token", "r_open_count"])) return undefined;
      const { r_token, r_open_count } = row;
      if (typeof r_token !== "string" || !UUID_PATTERN.test(r_token) || !isInt(r_open_count) || r_open_count < 1) return undefined;
      return { r_token, r_open_count };
    },
  },
  notify_finish: {
    mutates: true,
    validateArgs: (a): a is NotifyFinishArgs =>
      isObject(a) && hasOnlyKeys(a, ["p_token", "p_result", "p_http_status"]) &&
      typeof a.p_token === "string" && UUID_PATTERN.test(a.p_token) &&
      typeof a.p_result === "string" && (NOTIFY_RESULTS as readonly string[]).includes(a.p_result) &&
      (a.p_http_status === null || (isInt(a.p_http_status) && a.p_http_status >= 100 && a.p_http_status <= 599)),
    parse: (json) => (typeof json === "boolean" ? json : undefined),
  },
};

const ALLOWED_RPC_NAMES = Object.keys(RPC_SPECS) as RpcName[];

// ---------------------------------------------------------------------------
// 呼び出し
// ---------------------------------------------------------------------------

type CallOptions = {
  /** 省略時は環境変数から読む */
  config?: SupabaseConfig;
  timeoutMs?: number;
  /** テストでモックを差し込むため */
  fetchImpl?: typeof fetch;
};

/** DB が変更されていないと判断できる 4xx（PostgREST・API ゲートウェイの拒否） */
const NOT_APPLIED_4XX = new Set([400, 401, 403, 404, 405, 406, 409, 413, 415, 422, 429]);

const fail = (error: RpcError): { ok: false; error: RpcError } => ({ ok: false, error });

/**
 * 許可された RPC を 1 回だけ呼ぶ。
 * 順番：関数名の確認 → 設定の確認 → 引数の検証 → 送信（タイムアウト付き） → 状態コードの分類 → 本文の検証
 */
export async function callRpc<N extends RpcName>(name: N, args: RpcTypes[N]["args"], options: CallOptions = {}): Promise<RpcResult<N>> {
  // 1. 関数名（型で制限しているが、実行時にも確認する）
  if (!(ALLOWED_RPC_NAMES as string[]).includes(name)) {
    return fail({ kind: "not_allowed", commit: "not_applied" });
  }
  const spec = RPC_SPECS[name] as unknown as Spec<N>;

  // 2. 設定（config を直接渡した場合も同じ検証を通す。検証を迂回する経路は作らない）
  const loaded = options.config
    ? hasSecretInPublicEnv(process.env)
      ? ({ ok: false, error: "secret_in_public_env" } as const)
      : validateConfigValues(options.config.baseUrl, options.config.secretKey)
    : loadSupabaseConfig();
  if (!loaded.ok) return fail({ kind: "config", commit: "not_applied", detail: loaded.error });
  const config = loaded.config;

  // 3. 引数
  if (!spec.validateArgs(args)) {
    return fail({ kind: "invalid_input", commit: "not_applied", detail: "invalid_args" });
  }

  const requested = Number.isFinite(options.timeoutMs) ? (options.timeoutMs as number) : RPC_TIMEOUT_MS;
  const timeoutMs = Math.min(Math.max(requested, RPC_TIMEOUT_MIN_MS), RPC_TIMEOUT_MAX_MS);
  const fetchImpl = options.fetchImpl ?? fetch;
  // 送信後に結果が分からなくなった場合の commit（読み取り専用の関数は DB を変えない）
  const uncertain: RpcCommit = spec.mutates ? "unknown" : "not_applied";

  // 4. 送信から本文の読み取りまでを、1 つの期限で打ち切る
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
  });

  const exchange = async (): Promise<RpcResult<N>> => {
    let response: Response;
    try {
      response = await fetchImpl(`${config.baseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: config.secretKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(args),
        signal: controller.signal,
        // リダイレクトを追わない（secret key 付きの要求を別の場所へ送らない）。3xx はそのまま受け取って拒否する
        redirect: "manual",
      });
    } catch {
      // 例外の内容は使わない（URL などが含まれる場合があるため）
      return fail({ kind: controller.signal.aborted ? "timeout" : "network", commit: uncertain });
    }

    const status = response.status;
    if (response.type === "opaqueredirect" || (status >= 300 && status < 400)) {
      cancelBody(response);
      return fail({ kind: "unexpected_response", commit: uncertain, httpStatus: status || undefined, detail: "redirect" });
    }

    // 期限切れ（abort）になったら本文の読み取りも打ち切る
    const body = await readBodyWithLimit(response, RPC_MAX_RESPONSE_BYTES, controller.signal);
    if (!body.ok) {
      if (controller.signal.aborted) return fail({ kind: "timeout", commit: uncertain, httpStatus: status });
      return body.reason === "body_too_large"
        ? fail({ kind: "unexpected_response", commit: uncertain, httpStatus: status, detail: "body_too_large" })
        : fail({ kind: "network", commit: uncertain, httpStatus: status });
    }

    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    } catch {
      json = undefined;
    }

    if (status >= 200 && status < 300) {
      if (json === undefined) return fail({ kind: "unexpected_response", commit: uncertain, httpStatus: status, detail: "invalid_json" });
      const data = spec.parse(json);
      if (data === undefined) return fail({ kind: "unexpected_response", commit: uncertain, httpStatus: status, detail: "invalid_shape" });
      return { ok: true, data };
    }

    const code = isObject(json) && typeof json.code === "string" && PG_CODE_PATTERN.test(json.code) ? json.code : undefined;
    const withCode = code ? { code } : {};
    if (status >= 500) return fail({ kind: "server", commit: uncertain, httpStatus: status, ...withCode });
    // 4xx：PostgREST はエラー時にトランザクションを取り消すため、下記の既知の 4xx は DB が変更されていない。
    // それ以外の 4xx（408・499 など途中の機器が返すもの）は、DB 側で処理が進んだ可能性を否定できないため未確定とする
    // さらに、途中の機器が返した 4xx と区別するため、401・403 以外は PostgREST／PostgreSQL のエラーコードが付いている場合に限る
    if (!NOT_APPLIED_4XX.has(status) || (!code && status !== 401 && status !== 403)) {
      return fail({ kind: "unexpected_response", commit: uncertain, httpStatus: status, ...withCode });
    }
    if (status === 401 || status === 403 || code === "42501" || code?.startsWith("PGRST30")) {
      return fail({ kind: "auth", commit: "not_applied", httpStatus: status, ...withCode });
    }
    if (code === "22023") return fail({ kind: "invalid_input", commit: "not_applied", httpStatus: status, code });
    return fail({ kind: "unexpected_response", commit: "not_applied", httpStatus: status, ...withCode });
  };

  try {
    const outcome = await Promise.race([exchange(), deadline]);
    if (outcome === "timeout") return fail({ kind: "timeout", commit: uncertain });
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/** 使わない本文を破棄する（失敗は無視し、完了を待たない） */
function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // 何もしない
  }
}
