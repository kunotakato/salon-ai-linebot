/**
 * 管理者の認証（STEP3-④ F3）。ページ・Server Action の**中で毎回**確かめる（proxy の確認には頼らない）。
 * - Supabase：getUser()（Auth サーバーで確認。ログアウト済み・無効なセッションを拒否）→ am_i_admin()（admin_users に登録された人だけ）
 *   → ログインからの時間が ADMIN_SESSION_MAX_MS を超えていれば拒否（再ログイン）。
 * - プレビュー：架空のアカウントと、メモリ上のセッション（PREVIEW_SESSION_MS で期限切れ）。
 */
import { randomUUID } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createServerClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { PREVIEW_ACCOUNTS, PREVIEW_SESSION_MS, loadAdminConfig, sessionExpired } from "./config";
import { type FakeStore, createFakeRepo, createFakeStore } from "./fake-repo";
import { createSupabaseRepo } from "./supabase-repo";
import type { AdminRepo } from "./types";

export const PREVIEW_COOKIE = "admin_preview_session";

export type AdminContext = { repo: AdminRepo; mode: "supabase" | "preview" };
export type DenyReason = "login_required" | "expired" | "not_admin" | "unconfigured";

/** プレビューのデータ（開発サーバーの再読み込みでも消えないよう globalThis に置く） */
export function previewStore(): FakeStore {
  const g = globalThis as { __salonAdminPreview?: FakeStore };
  g.__salonAdminPreview ??= createFakeStore();
  return g.__salonAdminPreview;
}

async function supabaseClient(url: string, key: string): Promise<SupabaseClient> {
  const store = await cookies();
  return createServerClient(url, key, {
    cookies: {
      getAll: () => store.getAll(),
      setAll: (list) => {
        try {
          for (const { name, value, options } of list) store.set(name, value, options);
        } catch {
          // Server Component からは Cookie を書けない（proxy が更新する）
        }
      },
    },
    // 認証付きの通信がリダイレクトされないようにする
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: "error" }) },
  });
}

export async function checkAdmin(): Promise<{ ok: true; ctx: AdminContext } | { ok: false; reason: DenyReason }> {
  const config = loadAdminConfig();
  if (config.mode === "unconfigured") return { ok: false, reason: "unconfigured" };
  if (config.mode === "preview") {
    const token = (await cookies()).get(PREVIEW_COOKIE)?.value;
    const store = previewStore();
    const session = token ? store.sessions.get(token) : undefined;
    if (!token || !session) return { ok: false, reason: "login_required" };
    if (session.expiresAt <= Date.now()) {
      store.sessions.delete(token);
      return { ok: false, reason: "expired" };
    }
    if (!session.admin) return { ok: false, reason: "not_admin" };
    return { ok: true, ctx: { mode: "preview", repo: createFakeRepo(store, () => store.sessions.get(token)?.admin === true) } };
  }
  const client = await supabaseClient(config.url, config.publishableKey);
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) return { ok: false, reason: "login_required" };
  if (sessionExpired(data.user.last_sign_in_at, Date.now())) return { ok: false, reason: "expired" };
  const admin = await client.rpc("am_i_admin");
  if (admin.error || admin.data !== true) return { ok: false, reason: "not_admin" };
  return { ok: true, ctx: { mode: "supabase", repo: createSupabaseRepo(client) } };
}

/** ページ・Server Action の先頭で呼ぶ。管理者でなければログイン画面へ（理由を付ける） */
export async function requireAdmin(): Promise<AdminContext> {
  const result = await checkAdmin();
  if (!result.ok) {
    if (result.reason === "expired" || result.reason === "not_admin") await signOut();
    redirect(`/admin/login?reason=${result.reason}`);
  }
  return result.ctx;
}

export type SignInResult = "ok" | "invalid" | "not_admin" | "unconfigured" | "failed";

export async function signIn(email: string, password: string): Promise<SignInResult> {
  const config = loadAdminConfig();
  if (config.mode === "unconfigured") return "unconfigured";
  if (config.mode === "preview") {
    const account = [PREVIEW_ACCOUNTS.admin, PREVIEW_ACCOUNTS.nonAdmin].find((a) => a.email === email && a.password === password);
    if (!account) return "invalid";
    const admin = account === PREVIEW_ACCOUNTS.admin;
    if (!admin) return "not_admin";
    const token = randomUUID();
    previewStore().sessions.set(token, { expiresAt: Date.now() + PREVIEW_SESSION_MS, admin });
    (await cookies()).set(PREVIEW_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/admin", maxAge: PREVIEW_SESSION_MS / 1000 });
    return "ok";
  }
  const client = await supabaseClient(config.url, config.publishableKey);
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) return error.status === 400 ? "invalid" : "failed";
  const admin = await client.rpc("am_i_admin");
  if (admin.error || admin.data !== true) {
    await client.auth.signOut();
    return "not_admin";
  }
  return "ok";
}

export async function signOut(): Promise<void> {
  const config = loadAdminConfig();
  if (config.mode === "preview") {
    const store = await cookies();
    const token = store.get(PREVIEW_COOKIE)?.value;
    if (token) previewStore().sessions.delete(token);
    store.delete({ name: PREVIEW_COOKIE, path: "/admin" });
    return;
  }
  if (config.mode === "supabase") {
    const client = await supabaseClient(config.url, config.publishableKey);
    await client.auth.signOut();
  }
}
