/**
 * 管理画面の設定（サーバー側のみ）。
 * - 本番：SUPABASE_URL ＋ SUPABASE_PUBLISHABLE_KEY（publishable key。RLS の下で動く公開用の鍵。ブラウザには渡さない運用）。
 *   secret key を誤って入れた場合は使わない。
 * - ローカルプレビュー：NODE_ENV が development か test で、ADMIN_PREVIEW=1 のときだけ。架空データで動く（DB に接続しない）。
 *   本番のビルド（next start）では、設定しても有効にならない。
 */
type Env = Record<string, string | undefined>;

const SUPABASE_HOST_PATTERN = /^[a-z0-9]{20}\.supabase\.co$/;
const PUBLISHABLE_KEY_PATTERN = /^sb_publishable_[A-Za-z0-9_-]{16,200}$/;

export type AdminConfig =
  | { mode: "preview" }
  | { mode: "supabase"; url: string; publishableKey: string }
  | { mode: "unconfigured"; reason: "missing_url" | "invalid_url" | "missing_publishable_key" | "invalid_publishable_key" };

/** 開発（next dev）とテストのときだけ。production・未設定・それ以外の値では有効にならない */
export function isPreviewAllowed(env: Env = process.env): boolean {
  return (env.NODE_ENV === "development" || env.NODE_ENV === "test") && env.ADMIN_PREVIEW === "1";
}

export function loadAdminConfig(env: Env = process.env): AdminConfig {
  if (isPreviewAllowed(env)) return { mode: "preview" };
  const rawUrl = env.SUPABASE_URL?.trim();
  if (!rawUrl) return { mode: "unconfigured", reason: "missing_url" };
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { mode: "unconfigured", reason: "invalid_url" };
  }
  if (url.protocol !== "https:" || !SUPABASE_HOST_PATTERN.test(url.hostname) || url.port !== "" || (url.pathname !== "/" && url.pathname !== "")) {
    return { mode: "unconfigured", reason: "invalid_url" };
  }
  const key = env.SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!key) return { mode: "unconfigured", reason: "missing_publishable_key" };
  if (!PUBLISHABLE_KEY_PATTERN.test(key)) return { mode: "unconfigured", reason: "invalid_publishable_key" };
  return { mode: "supabase", url: url.origin, publishableKey: key };
}

/** ログインからの最長の利用時間（これを過ぎたら再ログイン）。Supabase のセッションの期限とは別に、管理画面として設ける */
export const ADMIN_SESSION_MAX_MS = 12 * 3600_000;
/** プレビューのログインの期限（操作のない時間ではなく、ログインからの時間） */
export const PREVIEW_SESSION_MS = 30 * 60_000;

export function sessionExpired(lastSignInAt: string | null | undefined, nowMs: number, maxMs = ADMIN_SESSION_MAX_MS): boolean {
  if (!lastSignInAt) return true;
  const t = Date.parse(lastSignInAt);
  return !Number.isFinite(t) || nowMs - t > maxMs || t - nowMs > 5 * 60_000;
}

/** プレビュー用の架空のアカウント（画面に表示する。実在のアカウントではない） */
export const PREVIEW_ACCOUNTS = {
  admin: { email: "owner@example.test", password: "preview-owner-0000" },
  nonAdmin: { email: "staff@example.test", password: "preview-staff-0000" },
} as const;
