/**
 * お知らせの一斉配信（STEP4 FR-04）の設定と送信の手順。画面・Server Action から使う（Next.js に依存しない）。
 *
 * 誤送信の防止：
 * - 実送信は、Vercel の本番で動いているとき（VERCEL_ENV === "production"・VERCEL === "1"・NODE_ENV === "production"・
 *   VERCEL_REGION が空でない。VERCEL_REGION は Vercel の資料で「実行時だけ」の値）かつ BROADCAST_MODE === "test"
 *   かつ試験用の宛先が有効、かつ管理者として認証済み（Server Action の requireAdmin と DB の private.is_admin）のときだけ。
 *   それ以外はすべて停止（既定は停止）。next dev（NODE_ENV=development）・Mac のローカル・Vercel のプレビューでは送らない。
 *   限界：これらの値をすべて手で設定して next start で動かした場合は防げない（運用で、ローカルに本番の値を置かない）。
 *   live（友だち全員）も同じ本番の条件に加え、LINE_MONTHLY_MESSAGE_CAP（月の送信数の上限。予算）の設定が必須。既定は無効。
 * - test：BROADCAST_TEST_USER_IDS の宛先（同意済みの試験用アカウント、1〜5 件）だけに multicast で送る。
 *   test の通信（BroadcastLine）には全員への配信の機能がない（型で分離。test から全員には送れない）。
 * - live：友だち全員に broadcast で送る（LiveLine。live の設定のときだけ作る）。確認の言葉は「全員に配信する」。
 *   使う通数の見込み＝友だち追加の累計（followers。参考の上限）＋余裕（10% と 10 通の大きい方。集計後の増加の分）。
 *   この見込みは参考値で、予算の超過を完全に防ぐものではない（最後の防止は、LINE が月の上限を超える送信を拒否すること）。
 *   友だちの数・残りの通数を確かめられない、または見込みが残りを超えるときは送らない。
 * - 月の上限：LINE の上限と LINE_MONTHLY_MESSAGE_CAP の小さい方を使い、残りが必要数より少なければ送らない（test も同じ）。
 * - プレビュー（ADMIN_PREVIEW）と自動テストは、架空の通信（previewLine・テストの模擬）だけを使う。
 * - 確認の言葉（「配信する」）の入力がなければ送らない。
 * - 送る直前に LINE から上限と今月の使用数を取得し、取得できない・残りが宛先の数より少ないときは送らない（DB でも再確認）。
 * - 下書きに宛先の組の指紋（並べ替えた ID の SHA-256）を記録し、送る時点の設定の人数・指紋と違えば送らない
 *   （下書きの後に同じ人数の別の人へ設定が変わった場合も止める）。ID そのものは DB に保存しない。
 * 二重送信の防止：
 * - DB の admin_broadcast_begin で、下書き → 送信中を 1 回だけにする。送信中・結果不明の配信があれば始めない。
 * - LINE に送る文と retry key は DB から受け取る（フォームの値は使わない）。自動の再送はしない。
 */
import { createHash } from "node:crypto";
import { LINE_USER_ID_PATTERN } from "@/lib/line/push";
import {
  type FollowerCount,
  MAX_BROADCAST_BODY_CHARS,
  MAX_BROADCAST_RECIPIENTS,
  type MulticastResult,
  type QuotaResult,
  broadcastAllText,
  getFollowerCount,
  getMessageQuota,
  multicastText,
} from "@/lib/line/broadcast";
import type { AdminRepo, BroadcastItem, RepoError } from "./types";

type Env = Record<string, string | undefined>;

export const CONFIRM_WORD = "配信する";
/** 友だち全員への配信の確認の言葉（試験の配信と別にし、取り違えを防ぐ） */
export const CONFIRM_WORD_LIVE = "全員に配信する";
export const QUOTA_TIMEOUT_MS = 5_000;
export const MULTICAST_TIMEOUT_MS = 10_000;
/** 全員への配信の見込みの上限（DB の制約と同じ） */
export const MAX_LIVE_COUNT = 1_000_000;

export type BroadcastOffReason =
  | "off" | "non_production" | "invalid_mode" | "missing_recipients" | "invalid_recipients" | "missing_token" | "missing_cap" | "invalid_cap";
export type BroadcastConfig =
  | { mode: "off"; reason: BroadcastOffReason }
  | { mode: "test"; recipients: string[]; accessToken: string; cap: number | null }
  | { mode: "live"; accessToken: string; cap: number };

/** LINE_MONTHLY_MESSAGE_CAP：空欄なら null（アプリ側の上限なし）。正の整数以外は invalid */
export function parseMonthlyCap(raw: string | undefined): { ok: true; cap: number | null } | { ok: false } {
  const v = (raw ?? "").trim();
  if (v === "") return { ok: true, cap: null };
  if (!/^[1-9][0-9]{0,8}$/.test(v)) return { ok: false };
  return { ok: true, cap: Number(v) };
}

export function loadBroadcastConfig(env: Env = process.env): BroadcastConfig {
  // 実送信は Vercel の本番だけ（どれか 1 つでも未設定・空欄・違う値なら停止）
  if (env.VERCEL_ENV !== "production" || env.VERCEL !== "1" || env.NODE_ENV !== "production" || !env.VERCEL_REGION?.trim()) {
    return { mode: "off", reason: "non_production" };
  }
  const mode = env.BROADCAST_MODE;
  if (mode !== "test" && mode !== "live") return { mode: "off", reason: mode === undefined || mode === "" || mode === "off" ? "off" : "invalid_mode" };
  const cap = parseMonthlyCap(env.LINE_MONTHLY_MESSAGE_CAP);
  if (!cap.ok) return { mode: "off", reason: "invalid_cap" };
  if (mode === "live") {
    if (cap.cap === null) return { mode: "off", reason: "missing_cap" };
    const token = env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
    if (!token) return { mode: "off", reason: "missing_token" };
    return { mode: "live", accessToken: token, cap: cap.cap };
  }
  const ids = (env.BROADCAST_TEST_USER_IDS ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (ids.length === 0) return { mode: "off", reason: "missing_recipients" };
  if (ids.length > MAX_BROADCAST_RECIPIENTS || new Set(ids).size !== ids.length || !ids.every((id) => LINE_USER_ID_PATTERN.test(id))) {
    return { mode: "off", reason: "invalid_recipients" };
  }
  const accessToken = env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
  if (!accessToken) return { mode: "off", reason: "missing_token" };
  return { mode: "test", recipients: ids, accessToken, cap: cap.cap };
}

/** 宛先の組の指紋（順番によらない）。ID の代わりに DB に記録し、下書きと送信時で宛先が同じかを確かめる */
export function recipientsFingerprint(recipients: readonly string[]): string {
  return createHash("sha256").update([...recipients].sort().join("\n"), "utf8").digest("hex");
}

/** 友だち全員への配信の目印の指紋（宛先の ID の代わり。試験の宛先の指紋とは別の値） */
export const LIVE_AUDIENCE_SHA256 = createHash("sha256").update("salon-line-broadcast:all-friends", "utf8").digest("hex");

/** 送り先：試験の宛先（ID の一覧）か、友だち全員 */
export type Audience = { target: "test"; recipients: string[] } | { target: "live" };

/**
 * 全員への配信で使う通数の見込み（参考値）：友だち追加の累計＋余裕（10% と 10 通の大きい方）。
 * 0 人・形式外・上限超えなら null（判断できないため送らない）。
 */
export function liveRequiredCount(followers: number): number | null {
  if (!Number.isSafeInteger(followers) || followers < 1) return null;
  const n = followers + Math.max(10, Math.ceil(followers * 0.1));
  return n <= MAX_LIVE_COUNT ? n : null;
}

/** 月の上限：LINE の上限とアプリの上限（予算）の小さい方。どちらもなければ null（上限なし） */
export function effectiveLimit(lineLimit: number | null, cap: number | null): number | null {
  if (lineLimit === null) return cap;
  if (cap === null) return lineLimit;
  return Math.min(lineLimit, cap);
}

/** 今月の LINE の送信数の表示と警告（残りが上限の 20% 以下で warn、0 以下で over） */
export const USAGE_WARN_RATIO = 0.2;
export type UsageSummary =
  | { state: "unknown" }
  | { state: "ok" | "warn" | "over"; used: number; limit: number | null; remaining: number | null; lineLimit: number | null; cap: number | null };
export function usageSummary(quota: QuotaResult | null, cap: number | null): UsageSummary {
  if (!quota || !quota.ok) return { state: "unknown" };
  const limit = effectiveLimit(quota.limit, cap);
  const remaining = limit === null ? null : limit - quota.used;
  const state = limit === null || remaining === null ? "ok" : remaining <= 0 ? "over" : remaining <= limit * USAGE_WARN_RATIO ? "warn" : "ok";
  return { state, used: quota.used, limit, remaining, lineLimit: quota.limit, cap };
}

/** 試験の宛先への配信の通信（本番は LINE、プレビュー・テストは架空のもの）。全員への配信の機能は持たない */
export type BroadcastLine = {
  getQuota(): Promise<QuotaResult>;
  multicast(to: readonly string[], text: string, retryKey: string): Promise<MulticastResult>;
};

/** 友だち全員への配信の通信（live の設定のときだけ作る）。試験の宛先への送信の機能は持たない */
export type LiveLine = {
  getQuota(): Promise<QuotaResult>;
  getFollowers(): Promise<FollowerCount>;
  broadcastAll(text: string, retryKey: string): Promise<MulticastResult>;
};

export function liveLineFor(accessToken: string): LiveLine {
  return {
    getQuota: () => getMessageQuota({ accessToken, timeoutMs: QUOTA_TIMEOUT_MS }),
    getFollowers: () => getFollowerCount({ accessToken, timeoutMs: QUOTA_TIMEOUT_MS }),
    broadcastAll: (text, retryKey) => broadcastAllText({ text, accessToken, retryKey, timeoutMs: MULTICAST_TIMEOUT_MS }),
  };
}

export function lineFor(accessToken: string): BroadcastLine {
  return {
    getQuota: () => getMessageQuota({ accessToken, timeoutMs: QUOTA_TIMEOUT_MS }),
    multicast: (to, text, retryKey) => multicastText({ to, text, accessToken, retryKey, timeoutMs: MULTICAST_TIMEOUT_MS }),
  };
}

/** プレビュー（架空のデータ）：LINE に接続しない。架空の宛先 2 件・上限 200 通 */
export const PREVIEW_RECIPIENTS = ["U" + "0".repeat(31) + "1", "U" + "0".repeat(31) + "2"];
export function previewLine(): BroadcastLine {
  return {
    getQuota: async () => ({ ok: true, limit: 200, used: 10 }),
    multicast: async () => ({ result: "sent", status: 200 }),
  };
}

/**
 * 画面・Server Action で使う送信先と通信。管理画面のモード（requireAdmin の結果）で分ける。
 * - preview（next dev かテストで ADMIN_PREVIEW=1 のときだけ）：架空の宛先と、通信しない架空の送信。
 * - supabase：loadBroadcastConfig の条件をすべて満たすときだけ、宛先と LINE の通信。それ以外は宛先も通信も null。
 */
export type BroadcastSetup =
  | { audience: { target: "test"; recipients: string[] }; recipients: string[]; line: BroadcastLine; liveLine: null; preview: boolean; cap: number | null }
  | { audience: { target: "live" }; recipients: null; line: null; liveLine: LiveLine; preview: false; cap: number }
  | { audience: null; recipients: null; line: null; liveLine: null; reason: BroadcastOffReason; cap: null };
export function broadcastSetup(adminMode: "preview" | "supabase", env: Env = process.env): BroadcastSetup {
  if (adminMode === "preview") {
    const recipients = [...PREVIEW_RECIPIENTS];
    return { audience: { target: "test", recipients }, recipients, line: previewLine(), liveLine: null, preview: true, cap: null };
  }
  const config = loadBroadcastConfig(env);
  if (config.mode === "off") return { audience: null, recipients: null, line: null, liveLine: null, reason: config.reason, cap: null };
  if (config.mode === "live") {
    return { audience: { target: "live" }, recipients: null, line: null, liveLine: liveLineFor(config.accessToken), preview: false, cap: config.cap };
  }
  return { audience: { target: "test", recipients: config.recipients }, recipients: config.recipients, line: lineFor(config.accessToken), liveLine: null, preview: false, cap: config.cap };
}

/** 今月の LINE の送信数の確認（配信のモードと別。トークンがあれば読み取りだけを行う）。プレビューは架空 */
export function usageSource(adminMode: "preview" | "supabase", env: Env = process.env): { getQuota(): Promise<QuotaResult>; cap: number | null; capInvalid: boolean } | null {
  const cap = parseMonthlyCap(env.LINE_MONTHLY_MESSAGE_CAP);
  if (adminMode === "preview") return { getQuota: previewLine().getQuota, cap: cap.ok ? cap.cap : null, capInvalid: !cap.ok };
  const token = env.LINE_CHANNEL_ACCESS_TOKEN?.trim();
  if (!token) return null;
  return { getQuota: () => getMessageQuota({ accessToken: token, timeoutMs: QUOTA_TIMEOUT_MS }), cap: cap.ok ? cap.cap : null, capInvalid: !cap.ok };
}

export const BROADCAST_OFF_LABELS: Record<BroadcastOffReason, string> = {
  off: "配信は停止中です（設定が off）。",
  non_production: "本番環境ではないため、配信は停止中です。",
  invalid_mode: "配信の設定が正しくないため、停止中です。",
  missing_recipients: "試験の宛先が設定されていないため、停止中です。",
  invalid_recipients: "試験の宛先の設定が正しくないため、停止中です。",
  missing_token: "LINE の設定が足りないため、停止中です。",
  missing_cap: "友だち全員への配信には、月の送信数の上限（予算）の設定が必要なため、停止中です。",
  invalid_cap: "月の送信数の上限（予算）の設定が正しくないため、停止中です。",
};

/** 送信を始めてから、処理が止まったとみなすまでの時間（DB の admin_broadcast_resolve と同じ 5 分） */
export const BROADCAST_STUCK_MS = 5 * 60_000;
/** 結果を手動で記録できるか（結果不明、または 5 分以上送信中のまま）。DB の admin_broadcast_resolve と同じ基準 */
export function broadcastResolvable(b: Pick<BroadcastItem, "status" | "sending_at">, nowMs: number = Date.now()): boolean {
  if (b.status === "unknown") return true;
  return b.status === "sending" && b.sending_at !== null && nowMs - Date.parse(b.sending_at) > BROADCAST_STUCK_MS;
}

/**
 * 確認の画面に出す知らせの種類（URL の msg を、DB から読んだ状態と照らし合わせて決める。URL だけでは成功を表示しない）。
 * - DB を読めない（item が null）：broadcast_* の知らせ（broadcast_error_* を含む）はすべて「確かめられない」にする。
 *   送信の成功・失敗を、URL の値だけで断定しない。
 * - DB を読めた：成功の知らせは、DB の状態と合うときだけ出す（合わなければ「確かめられない」）。
 *   broadcast_sent・broadcast_already_sent：送信済み。broadcast_resolved：送信済みか送信できずで、手動で記録したもの。
 *   broadcast_draft：下書き。broadcast_failed（LINE が受け付けなかった）：送信できずで、手動の記録でないもの。
 *   broadcast_unrecorded_sent・_failed（受付・拒否を言う）：DB が送信中なら broadcast_unrecorded_unknown（受付・拒否を言わない）、
 *   それ以外は「確かめられない」。
 *   送信済みのお知らせで「送信済み・送信中」の拒否になった場合（ボタンの連打など）は「送信済み」として知らせる。
 *   それ以外（今回の送信の拒否・結果不明・broadcast_error_* など）は、送信の成功・失敗を言わない知らせのため、そのまま出す。
 * - broadcast_ で始まらない知らせ（error_* など）は変えない。
 */
export function broadcastNoticeKey(
  msg: string | string[] | undefined,
  item: Pick<BroadcastItem, "status" | "resolved_manually"> | null,
): string | string[] | undefined {
  if (typeof msg !== "string" || !msg.startsWith("broadcast_")) return msg;
  if (item === null) return "broadcast_unverified";
  if (msg === "broadcast_not_draft" && item.status === "sent") return "broadcast_already_sent";
  // 記録の失敗の知らせ（LINE の受付・拒否を言うもの）は、URL だけでは断定しない。
  // DB が「送信中」（記録できていない）なら、受付・拒否を言わない「結果が分からず記録もできない」の知らせにする。それ以外は「確かめられない」
  if (msg === "broadcast_unrecorded_sent" || msg === "broadcast_unrecorded_failed") {
    return item.status === "sending" ? "broadcast_unrecorded_unknown" : "broadcast_unverified";
  }
  const sent = item.status === "sent";
  const consistent: Record<string, boolean> = {
    broadcast_sent: sent,
    broadcast_already_sent: sent,
    broadcast_resolved: item.resolved_manually && (sent || item.status === "failed"),
    broadcast_draft: item.status === "draft",
    // 「LINE が受け付けなかった（送信されていない）」は、DB が送信できずで、手動の記録でないときだけ。
    // 手動で記録した送信できずは、LINE の拒否とは限らないため「確かめられない」にする
    broadcast_failed: item.status === "failed" && !item.resolved_manually,
  };
  return msg in consistent && !consistent[msg] ? "broadcast_unverified" : msg;
}

/** 配信の文の検査（固定の文で返す。入力値は含めない） */
export function parseBroadcastBody(raw: FormDataEntryValue | null): { ok: true; body: string } | { ok: false; error: string } {
  const body = typeof raw === "string" ? raw.replace(/\r\n/g, "\n").trim() : "";
  const n = [...body].length;
  if (n < 1) return { ok: false, error: "お知らせの文を入力してください。" };
  if (n > MAX_BROADCAST_BODY_CHARS) return { ok: false, error: `お知らせの文は ${MAX_BROADCAST_BODY_CHARS} 文字以内で入力してください。` };
  return { ok: true, body };
}

export type SendOutcome =
  | "sent" // LINE が受け付けた（2xx）
  | "failed" // LINE が拒否した（送られていない）
  | "unknown" // 届いたか分からない
  | "unrecorded_sent" // LINE は受け付けたが、結果を DB に記録できなかった
  | "unrecorded_failed" // LINE は拒否したが、結果を DB に記録できなかった
  | "unrecorded_unknown" // 届いたか分からず、結果も DB に記録できなかった
  | "off" // 配信のモードが off・設定の誤り
  | "confirm" // 確認の言葉がない・違う
  | "not_draft" // 送信済み・送信中など（二重送信の防止）
  | "busy" // ほかに送信中・結果不明の配信がある
  | "mismatch" // 宛先が下書きと違う（人数・組）
  | "quota" // 残りの通数が足りない
  | "quota_unknown" // 残りの通数を確かめられない
  | "audience_unknown" // 友だちの数（全員への配信の通数の見込み）を確かめられない
  | `error_${RepoError}`;

/**
 * 送信の結果を DB に記録する。記録の失敗・例外では DB への記録だけをもう 1 回試す（LINE には再送しない）。
 * それでも確かめられなければ、配信の状態を読んで、記録済みかを判定する（応答だけが失われた場合）。
 */
async function recordResult(repo: AdminRepo, id: number, retryKey: string, result: "sent" | "failed" | "unknown", httpStatus: number | null): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      const fin = await repo.finishBroadcast(id, retryKey, result, httpStatus);
      if (fin.ok && fin.data) return true;
      if (fin.ok) break; // 送信中ではない：すでに記録された可能性がある → 状態を確かめる
    } catch {
      // 例外：もう 1 回だけ記録を試す
    }
  }
  try {
    const now = await repo.getBroadcast(id);
    return now.ok && now.data.status === result;
  } catch {
    return false;
  }
}

/**
 * 送信の手順（この順で確かめ、どこかで止まれば LINE には送らない）：
 * モード → 確認の言葉 → 下書きの状態・宛先（人数と組の指紋） → 残りの通数 → DB で送信の開始（1 回だけ）→ multicast → 結果の記録
 */
export async function sendBroadcast(params: {
  repo: AdminRepo;
  recipients: readonly string[] | null;
  line: BroadcastLine | null;
  id: number;
  confirm: FormDataEntryValue | null;
  /** 友だち全員への配信の通信（live の設定のときだけ）。試験の配信（line）とは別 */
  liveLine?: LiveLine | null;
  /** 月の送信数の上限（予算）。null・省略はアプリ側の上限なし（live では必須） */
  cap?: number | null;
}): Promise<SendOutcome> {
  const { repo, recipients, line, id, confirm, cap = null } = params;
  if (params.liveLine) return sendLive({ repo, liveLine: params.liveLine, id, confirm, cap });
  // 配信の停止中・設定の誤り：DB・LINE に触れる前に止める
  if (!recipients || !line || recipients.length < 1 || recipients.length > MAX_BROADCAST_RECIPIENTS) return "off";
  if (typeof confirm !== "string" || confirm.trim() !== CONFIRM_WORD) return "confirm";
  const fingerprint = recipientsFingerprint(recipients);
  let begin: { body: string; retryKey: string };
  try {
    const item = await repo.getBroadcast(id);
    if (!item.ok) return `error_${item.error}`;
    if (item.data.status !== "draft") return "not_draft";
    if (item.data.target !== "test") return "mismatch";
    if (item.data.recipient_count !== recipients.length || item.data.recipients_sha256 !== fingerprint) return "mismatch";
    const quota = await line.getQuota();
    if (!quota.ok) return "quota_unknown";
    const limit = effectiveLimit(quota.limit, cap);
    if (limit !== null && limit - quota.used < recipients.length) return "quota";
    const b = await repo.beginBroadcast(id, recipients.length, fingerprint, { limit, used: quota.used });
    if (!b.ok) return `error_${b.error}`;
    if (b.data.result !== "ok") return b.data.result === "not_found" ? "error_not_found" : b.data.result;
    begin = { body: b.data.body, retryKey: b.data.retryKey };
  } catch {
    // LINE に送る前の例外：送っていない（開始の記録だけが残った場合は、5 分後に手動で「届いていなかった」を記録できる）
    return "error_failed";
  }
  let result: "sent" | "failed" | "unknown";
  let httpStatus: number | null = null;
  try {
    const r = await line.multicast(recipients, begin.body, begin.retryKey);
    result = r.result === "sent" ? "sent" : r.result === "rejected" ? "failed" : "unknown";
    httpStatus = r.status ?? null;
  } catch {
    result = "unknown"; // 送信の途中の例外は、届いたか分からないとして扱う（成功にはしない）
  }
  if (!(await recordResult(repo, id, begin.retryKey, result, httpStatus))) return `unrecorded_${result}`;
  return result;
}

/**
 * 友だち全員への配信（live）。どこかで止まれば LINE には送らない：
 * 予算の上限の設定 → 確認の言葉（全員用） → 下書きの状態・送り先（全員の目印） → 友だちの数 → 残りの通数（LINE と予算の小さい方）
 * → DB で送信の開始（1 回だけ。DB でも残りを再確認）→ broadcast → 結果の記録（自動の再送はしない）
 */
async function sendLive(params: { repo: AdminRepo; liveLine: LiveLine; id: number; confirm: FormDataEntryValue | null; cap: number | null }): Promise<SendOutcome> {
  const { repo, liveLine, id, confirm, cap } = params;
  if (cap === null) return "off";
  if (typeof confirm !== "string" || confirm.trim() !== CONFIRM_WORD_LIVE) return "confirm";
  let begin: { body: string; retryKey: string };
  try {
    const item = await repo.getBroadcast(id);
    if (!item.ok) return `error_${item.error}`;
    if (item.data.status !== "draft") return "not_draft";
    if (item.data.target !== "live" || item.data.recipients_sha256 !== LIVE_AUDIENCE_SHA256) return "mismatch";
    const followers = await liveLine.getFollowers();
    const required = followers.ok ? liveRequiredCount(followers.followers) : null;
    if (required === null) return "audience_unknown";
    const quota = await liveLine.getQuota();
    if (!quota.ok) return "quota_unknown";
    const limit = effectiveLimit(quota.limit, cap);
    if (limit === null || limit - quota.used < required) return "quota";
    const b = await repo.beginBroadcast(id, required, LIVE_AUDIENCE_SHA256, { limit, used: quota.used });
    if (!b.ok) return `error_${b.error}`;
    if (b.data.result !== "ok") return b.data.result === "not_found" ? "error_not_found" : b.data.result;
    begin = { body: b.data.body, retryKey: b.data.retryKey };
  } catch {
    return "error_failed";
  }
  let result: "sent" | "failed" | "unknown";
  let httpStatus: number | null = null;
  try {
    const r = await liveLine.broadcastAll(begin.body, begin.retryKey);
    result = r.result === "sent" ? "sent" : r.result === "rejected" ? "failed" : "unknown";
    httpStatus = r.status ?? null;
  } catch {
    result = "unknown";
  }
  if (!(await recordResult(repo, id, begin.retryKey, result, httpStatus))) return `unrecorded_${result}`;
  return result;
}
