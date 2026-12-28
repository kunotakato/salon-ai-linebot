"use server";
/**
 * 管理画面の Server Actions（STEP3-④ F3）。
 * - すべての操作の先頭で requireAdmin()（管理者かを毎回確かめる）。CSRF は Server Actions の Origin の確認に任せる。
 * - 承認は approveContent（サーバーで DB から読み直してハッシュを計算）だけで行う。フォームから受け取るのは ID・版・関連メニューの ID だけ。
 * - ログには操作の種類と結果だけを出す（内容・利用者は出さない）。
 */
import { redirect } from "next/navigation";
import { log } from "@/lib/logger";
import { approveContent } from "@/lib/admin/approve";
import { type AdminContext, requireAdmin, signIn, signOut } from "@/lib/admin/session";
import { type BroadcastLine, broadcastSetup, parseBroadcastBody, recipientsFingerprint, sendBroadcast, type LiveLine, LIVE_AUDIENCE_SHA256, liveRequiredCount } from "@/lib/admin/broadcast";
import type { ContentKind, HandoffStatus, RepoError } from "@/lib/admin/types";
import { parseFaqForm, parseMenuForm, positiveInt } from "@/lib/admin/validate";

export type FormState = { errors: string[] };

type AdminAction = "login" | "logout" | "faq_create" | "faq_update" | "faq_active" | "menu_create" | "menu_update" | "menu_active" | "approve" | "revoke" | "handoff_status" | "broadcast_create" | "broadcast_resolve";
const audit = (adminAction: AdminAction, adminResult: "ok" | "denied" | "invalid" | "stale" | "failed") =>
  log(adminResult === "ok" ? "info" : "warn", { event: "admin.action", adminAction, adminResult });
const resultOf = (e: RepoError | "menu_not_approved" | "menu_required" | "menu_mismatch") =>
  e === "denied" ? "denied" : e === "stale" ? "stale" : e === "failed" ? "failed" : "invalid";

const ERROR_TEXT: Record<RepoError, string> = {
  not_found: "対象が見つかりません。一覧から開き直してください。",
  stale: "ほかの画面で内容が変更されています。ページを開き直して、最新の内容で編集してください。",
  invalid: "入力内容を確認してください。",
  duplicate: "同じ分類に、同じ質問がすでにあります。",
  denied: "この操作の権限がありません。",
  failed: "保存できませんでした。時間をおいてもう一度お試しください。",
};

// ---------------------------------------------------------------------------
// ログイン・ログアウト
// ---------------------------------------------------------------------------
export async function loginAction(_prev: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get("email") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (email === "" || password === "" || email.length > 254 || password.length > 200) {
    return { errors: ["メールアドレスとパスワードを入力してください。"] };
  }
  const r = await signIn(email, password);
  audit("login", r === "ok" ? "ok" : r === "not_admin" ? "denied" : r === "invalid" ? "invalid" : "failed");
  if (r === "ok") redirect("/admin");
  return {
    errors: [
      r === "invalid"
        ? "メールアドレスまたはパスワードが違います。"
        : r === "not_admin"
          ? "このアカウントには管理画面の権限がありません。"
          : r === "unconfigured"
            ? "管理画面の設定が完了していません（運用担当者にご連絡ください）。"
            : "ログインできませんでした。時間をおいてもう一度お試しください。",
    ],
  };
}

export async function logoutAction(): Promise<void> {
  await signOut();
  audit("logout", "ok");
  redirect("/admin/login?msg=logged_out");
}

// ---------------------------------------------------------------------------
// FAQ・メニュー
// ---------------------------------------------------------------------------
export async function saveFaqAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { repo } = await requireAdmin();
  const parsed = parseFaqForm(form);
  const id = positiveInt(form.get("id"));
  const action: AdminAction = id ? "faq_update" : "faq_create";
  if (!parsed.ok) {
    audit(action, "invalid");
    return { errors: parsed.errors };
  }
  let savedId: number;
  if (id) {
    const revision = positiveInt(form.get("revision"));
    if (!revision) return { errors: [ERROR_TEXT.invalid] };
    const r = await repo.updateFaq(id, parsed.value, revision);
    audit(action, r.ok ? "ok" : resultOf(r.error));
    if (!r.ok) return { errors: [ERROR_TEXT[r.error]] };
    savedId = id;
  } else {
    const r = await repo.createFaq(parsed.value);
    audit(action, r.ok ? "ok" : resultOf(r.error));
    if (!r.ok) return { errors: [ERROR_TEXT[r.error]] };
    savedId = r.data.id;
  }
  // 「保存して承認へ」でも、承認は確認画面で別に行う（保存だけでは承認しない）
  if (form.get("intent") === "review") redirect(`/admin/faq/${savedId}/approve?msg=saved`);
  redirect(`/admin/faq/${savedId}?msg=saved`);
}

export async function saveMenuAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { repo } = await requireAdmin();
  const parsed = parseMenuForm(form);
  const id = positiveInt(form.get("id"));
  const action: AdminAction = id ? "menu_update" : "menu_create";
  if (!parsed.ok) {
    audit(action, "invalid");
    return { errors: parsed.errors };
  }
  let savedId: number;
  if (id) {
    const revision = positiveInt(form.get("revision"));
    if (!revision) return { errors: [ERROR_TEXT.invalid] };
    const r = await repo.updateMenu(id, parsed.value, revision);
    audit(action, r.ok ? "ok" : resultOf(r.error));
    if (!r.ok) return { errors: [ERROR_TEXT[r.error]] };
    savedId = id;
  } else {
    const r = await repo.createMenu(parsed.value);
    audit(action, r.ok ? "ok" : resultOf(r.error));
    if (!r.ok) return { errors: [ERROR_TEXT[r.error]] };
    savedId = r.data.id;
  }
  if (form.get("intent") === "review") redirect(`/admin/menus/${savedId}/approve?msg=saved`);
  redirect(`/admin/menus/${savedId}?msg=saved`);
}

const pathOf = (kind: ContentKind, id: number) => (kind === "faq" ? `/admin/faq/${id}` : `/admin/menus/${id}`);

export async function setActiveAction(form: FormData): Promise<void> {
  const { repo } = await requireAdmin();
  const kind = form.get("kind") === "menu" ? "menu" : "faq";
  const id = positiveInt(form.get("id"));
  const active = form.get("active") === "true";
  if (!id) redirect("/admin");
  const r = kind === "faq" ? await repo.setFaqActive(id, active) : await repo.setMenuActive(id, active);
  audit(kind === "faq" ? "faq_active" : "menu_active", r.ok ? "ok" : resultOf(r.error));
  redirect(`${pathOf(kind, id)}?msg=${r.ok ? (active ? "activated" : "deactivated") : `error_${r.error}`}`);
}

// ---------------------------------------------------------------------------
// 承認・取り消し
// ---------------------------------------------------------------------------
export async function approveAction(form: FormData): Promise<void> {
  const { repo } = await requireAdmin();
  const kind: ContentKind = form.get("kind") === "menu" ? "menu" : "faq";
  const id = positiveInt(form.get("id"));
  const revision = positiveInt(form.get("revision"));
  const menuIds = form.getAll("require_menu").map((v) => positiveInt(v));
  if (!id || !revision || menuIds.some((m) => m === null)) {
    audit("approve", "invalid");
    redirect("/admin/approvals?msg=error_invalid");
  }
  const r = await approveContent(repo, { kind, id, expectedRevision: revision, requireMenuIds: menuIds as number[] });
  audit("approve", r.ok ? "ok" : resultOf(r.error));
  redirect(`${pathOf(kind, id)}/approve?msg=${r.ok ? "approved" : `error_${r.error}`}`);
}

export async function revokeAction(form: FormData): Promise<void> {
  const { repo } = await requireAdmin();
  const kind: ContentKind = form.get("kind") === "menu" ? "menu" : "faq";
  const id = positiveInt(form.get("id"));
  if (!id) redirect("/admin/approvals?msg=error_invalid");
  const r = await repo.revoke(kind, id);
  audit("revoke", r.ok ? "ok" : resultOf(r.error));
  redirect(`${pathOf(kind, id)}/approve?msg=${r.ok ? "revoked" : `error_${r.error}`}`);
}

// ---------------------------------------------------------------------------
// 対応待ち
// ---------------------------------------------------------------------------
export async function setHandoffStatusAction(form: FormData): Promise<void> {
  const { repo } = await requireAdmin();
  const id = positiveInt(form.get("id"));
  const status: HandoffStatus = form.get("status") === "done" ? "done" : "open";
  const back = form.get("back") === "done" ? "done" : "open";
  if (!id) redirect(`/admin/inquiries?tab=${back}&msg=error_invalid`);
  const r = await repo.setHandoffStatus(id, status);
  audit("handoff_status", r.ok ? "ok" : resultOf(r.error));
  redirect(`/admin/inquiries?tab=${back}&msg=${r.ok ? (status === "done" ? "handled" : "reopened") : `error_${r.error}`}`);
}

// ---------------------------------------------------------------------------
// お知らせの一斉配信（STEP4 FR-04）。手順・安全の確認は src/lib/admin/broadcast.ts
// ---------------------------------------------------------------------------
/**
 * 送信先と LINE との通信を決める。
 * - プレビュー（next dev かテストで ADMIN_PREVIEW=1 のときだけ）：架空の宛先 2 件と、通信しない架空の送信。
 * - それ以外：環境変数の設定。モードが test のときだけ、BROADCAST_TEST_USER_IDS の宛先と LINE を返す。
 *   off・設定の誤りでは、宛先も通信も null（送信の手順の最初で止まる）。
 */
function broadcastDeps(ctx: AdminContext): { recipients: string[] | null; line: BroadcastLine | null; liveLine: LiveLine | null; cap: number | null } {
  // 画面と同じ判定（src/lib/admin/broadcast.ts の broadcastSetup）を使う。test と live の通信は別々（test からは全員に送れない）
  const setup = broadcastSetup(ctx.mode);
  return { recipients: setup.recipients, line: setup.line, liveLine: setup.liveLine, cap: setup.cap };
}

export async function createBroadcastAction(_prev: FormState, form: FormData): Promise<FormState> {
  const ctx = await requireAdmin();
  const { recipients, liveLine } = broadcastDeps(ctx);
  if (!recipients && !liveLine) {
    audit("broadcast_create", "invalid");
    return { errors: ["配信は停止中のため、お知らせを作れません（運用担当者にご連絡ください）。"] };
  }
  const parsed = parseBroadcastBody(form.get("body"));
  if (!parsed.ok) {
    audit("broadcast_create", "invalid");
    return { errors: [parsed.error] };
  }
  let r: Awaited<ReturnType<typeof ctx.repo.createBroadcast>>;
  if (liveLine) {
    // 全員への配信：下書きの通数は作成時の見込み（参考値）。送信の直前に、もう一度見込みと残りの通数を確かめる
    const followers = await liveLine.getFollowers();
    const required = followers.ok ? liveRequiredCount(followers.followers) : null;
    if (required === null) {
      audit("broadcast_create", "invalid");
      return { errors: ["友だちの数を確かめられないため、お知らせを作れません。時間をおいてもう一度お試しください。"] };
    }
    r = await ctx.repo.createBroadcast(parsed.body, required, LIVE_AUDIENCE_SHA256, "live");
  } else {
    r = await ctx.repo.createBroadcast(parsed.body, recipients!.length, recipientsFingerprint(recipients!));
  }
  audit("broadcast_create", r.ok ? "ok" : resultOf(r.error));
  if (!r.ok) return { errors: [ERROR_TEXT[r.error]] };
  redirect(`/admin/broadcasts/${r.data.id}?msg=broadcast_draft`);
}

export async function sendBroadcastAction(form: FormData): Promise<void> {
  const ctx = await requireAdmin();
  const id = positiveInt(form.get("id"));
  if (!id) {
    log("warn", { event: "admin.action", adminAction: "broadcast_send", adminResult: "invalid" });
    redirect("/admin/broadcasts?msg=error_invalid");
  }
  const { recipients, line, liveLine, cap } = broadcastDeps(ctx);
  const outcome = await sendBroadcast({ repo: ctx.repo, recipients, line, liveLine, cap, id, confirm: form.get("confirm") });
  // 記録するのは操作の種類と結果（固定の値）だけ。文・宛先・retry key は出さない
  log(outcome === "sent" ? "info" : "warn", { event: "admin.action", adminAction: "broadcast_send", broadcastOutcome: outcome });
  redirect(`/admin/broadcasts/${id}?msg=broadcast_${outcome}`);
}

/**
 * 送信の通信が失敗した後の状態の確認（読み取りだけ。送信・再送はしない）。
 * - draft：DB から読んで、下書き（未送信）であることを確かめられた。このときだけ、画面で再操作できる。
 * - not_draft：送信済み・送信中・結果不明・送信できずのいずれか（同じ配信は送れない）。
 * - unverified：読み取れなかった（エラー・例外・番号の誤り）。送信の禁止を続ける。
 */
export async function checkBroadcastStatusAction(id: number): Promise<"draft" | "not_draft" | "unverified"> {
  const { repo } = await requireAdmin();
  const n = positiveInt(String(id));
  if (!n) return "unverified";
  try {
    const r = await repo.getBroadcast(n);
    if (!r.ok) return "unverified";
    return r.data.status === "draft" ? "draft" : "not_draft";
  } catch {
    return "unverified";
  }
}

export async function resolveBroadcastAction(form: FormData): Promise<void> {
  const { repo } = await requireAdmin();
  const id = positiveInt(form.get("id"));
  const raw = form.get("result");
  const result = raw === "sent" ? "sent" : raw === "failed" ? "failed" : null;
  if (!id || !result) {
    audit("broadcast_resolve", "invalid");
    redirect("/admin/broadcasts?msg=error_invalid");
  }
  // 記録するだけで、再送はしない
  const r = await repo.resolveBroadcast(id, result);
  audit("broadcast_resolve", r.ok ? (r.data ? "ok" : "stale") : resultOf(r.error));
  redirect(`/admin/broadcasts/${id}?msg=${r.ok ? (r.data ? "broadcast_resolved" : "broadcast_not_resolvable") : `error_${r.error}`}`);
}
