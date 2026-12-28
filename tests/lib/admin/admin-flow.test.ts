/**
 * STEP3-④ F2・F3：管理画面の権限・ログイン・承認の手順（ローカルプレビューの架空データと、模擬の Supabase クライアント）。
 * next/headers の cookies と next/navigation の redirect は差し替える。外部通信はしない。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ---- Cookie と redirect の差し替え ----
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (arg: string | { name: string }) => void jar.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
class Redirect extends Error {
  constructor(public url: string) {
    super(`redirect:${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Redirect("404");
  },
}));
// Supabase の模擬クライアント（本番の方式のテスト用）
const sb = vi.hoisted(() => ({
  user: null as null | { id: string; last_sign_in_at: string },
  userError: null as null | { status: number },
  isAdmin: true,
  signInError: null as null | { status: number },
  signOut: vi.fn(async () => ({ error: null })),
}));
vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: sb.user }, error: sb.userError }),
      signInWithPassword: async () => ({ data: {}, error: sb.signInError }),
      signOut: sb.signOut,
    },
    rpc: async (fn: string) => (fn === "am_i_admin" ? { data: sb.isAdmin, error: null } : { data: null, error: { code: "42501" } }),
  }),
}));

import * as actions from "@/app/admin/actions";
import { approveContent } from "@/lib/admin/approve";
import { ADMIN_SESSION_MAX_MS, PREVIEW_ACCOUNTS, PREVIEW_SESSION_MS, loadAdminConfig, sessionExpired } from "@/lib/admin/config";
import { createFakeRepo, createFakeStore } from "@/lib/admin/fake-repo";
import { PREVIEW_COOKIE, checkAdmin, previewStore } from "@/lib/admin/session";
import { computeStatuses } from "@/lib/admin/status";
import { classifyPgError } from "@/lib/admin/supabase-repo";
import { parseFaqForm, parseMenuForm } from "@/lib/admin/validate";
import { buildCatalogIndex, loadApprovals } from "@/lib/answer/catalog-index";
import { approvalRowsToEntries } from "@/lib/answer/catalog-loader";
import { faqContentHash, menuContentHash } from "@/lib/answer/core.mjs";
import type { FakeStore } from "@/lib/admin/fake-repo";

const form = (o: Record<string, string | string[] | undefined>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of v === undefined ? [] : Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
  return "(no redirect)";
}
const login = (acc: { email: string; password: string }) => redirectOf(actions.loginAction({ errors: [] }, form(acc)));

/** DB の bot_list_approvals と同じ絞り込み（有効・取り消していない・今の版と一致）を、架空データに当てはめる */
async function botAnswerable(store: FakeStore) {
  const live = await createFakeRepo(store, () => true).listApprovals();
  if (!live.ok) throw new Error("x");
  const rows = live.data
    .filter((a) => (a.kind === "faq" ? store.faqs : store.menus).some((r) => r.id === a.target_id && r.active && r.revision === a.revision))
    .map((a) => ({ kind: a.kind, target_id: a.target_id, sha256: a.sha256, requires: a.kind === "faq" ? a.requires : null, approved_on: "2026-12-23" }));
  const index = await buildCatalogIndex(store.faqs.filter((f) => f.active), store.menus.filter((m) => m.active), loadApprovals(approvalRowsToEntries(rows)));
  return {
    faq: new Map(index.faqs.map((f) => [f.row.id, f.answerable])),
    menu: new Map(index.menus.map((m) => [m.row.id, m.approved])),
  };
}

beforeEach(() => {
  jar.clear();
  vi.stubEnv("ADMIN_PREVIEW", "1");
  (globalThis as { __salonAdminPreview?: unknown }).__salonAdminPreview = undefined;
  sb.user = null;
  sb.userError = null;
  sb.isAdmin = true;
  sb.signInError = null;
  sb.signOut.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("管理者以外のアクセス拒否", () => {
  it("未ログインでは、すべての操作がログイン画面へ戻され、データは変わらない", async () => {
    const before = JSON.stringify(previewStore().faqs);
    const calls: [string, Promise<unknown>][] = [
      ["save", actions.saveFaqAction({ errors: [] }, form({ category: "hours", question: "Q", answer: "A" }))],
      ["menu", actions.saveMenuAction({ errors: [] }, form({ name: "x" }))],
      ["approve", actions.approveAction(form({ kind: "faq", id: "1", revision: "1" }))],
      ["revoke", actions.revokeAction(form({ kind: "faq", id: "1" }))],
      ["active", actions.setActiveAction(form({ kind: "faq", id: "1", active: "false" }))],
      ["handoff", actions.setHandoffStatusAction(form({ id: "1", status: "done" }))],
    ];
    for (const [, p] of calls) expect(await redirectOf(p)).toBe("/admin/login?reason=login_required");
    expect(JSON.stringify(previewStore().faqs)).toBe(before);
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("管理者でないアカウントはログインできない", async () => {
    const r = await actions.loginAction({ errors: [] }, form(PREVIEW_ACCOUNTS.nonAdmin));
    expect(r.errors[0]).toContain("権限がありません");
    expect(jar.size).toBe(0);
  });

  it("誤ったパスワードはログインできない（どちらが違うかは示さない）", async () => {
    const r = await actions.loginAction({ errors: [] }, form({ email: PREVIEW_ACCOUNTS.admin.email, password: "wrong" }));
    expect(r.errors).toEqual(["メールアドレスまたはパスワードが違います。"]);
  });

  it("データ層でも、管理者でなければ承認を含むすべての操作を拒否する", async () => {
    const repo = createFakeRepo(createFakeStore(), () => false);
    expect(await repo.listFaqs()).toEqual({ ok: false, error: "denied" });
    expect(await repo.approve("faq", 1, 1, "a".repeat(64), [])).toEqual({ ok: false, error: "denied" });
    expect(await approveContent(repo, { kind: "faq", id: 1, expectedRevision: 1, requireMenuIds: [] })).toEqual({ ok: false, error: "denied" });
  });
});

describe("ログイン・ログアウト・セッションの期限（プレビュー）", () => {
  it("ログイン → 操作できる → ログアウト → 操作できない", async () => {
    expect(await login(PREVIEW_ACCOUNTS.admin)).toBe("/admin");
    expect(jar.has(PREVIEW_COOKIE)).toBe(true);
    expect((await checkAdmin()).ok).toBe(true);
    expect(await redirectOf(actions.logoutAction())).toBe("/admin/login?msg=logged_out");
    expect(jar.has(PREVIEW_COOKIE)).toBe(false);
    expect(previewStore().sessions.size).toBe(0);
    expect(await redirectOf(actions.revokeAction(form({ kind: "faq", id: "1" })))).toBe("/admin/login?reason=login_required");
  });

  it("ログアウト前の Cookie を後から使っても無効（サーバー側でセッションを消す）", async () => {
    await login(PREVIEW_ACCOUNTS.admin);
    const old = jar.get(PREVIEW_COOKIE)!;
    await redirectOf(actions.logoutAction());
    jar.set(PREVIEW_COOKIE, old);
    expect(await checkAdmin()).toEqual({ ok: false, reason: "login_required" });
  });

  it("期限（30 分）を過ぎると expired でログイン画面へ", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await login(PREVIEW_ACCOUNTS.admin);
    vi.setSystemTime(Date.now() + PREVIEW_SESSION_MS + 1);
    expect(await redirectOf(actions.revokeAction(form({ kind: "faq", id: "1" })))).toBe("/admin/login?reason=expired");
  });

  it("偽の Cookie は無効", async () => {
    jar.set(PREVIEW_COOKIE, "00000000-0000-4000-8000-000000000000");
    expect(await checkAdmin()).toEqual({ ok: false, reason: "login_required" });
  });
});

describe("ログイン・セッション（Supabase の方式。模擬のクライアント）", () => {
  beforeEach(() => {
    vi.stubEnv("ADMIN_PREVIEW", "");
    vi.stubEnv("SUPABASE_URL", "https://testonlyfakeprojectx.supabase.co");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_TESTONLYdummy00000000");
  });

  it("セッションなし・検証の失敗 → login_required", async () => {
    expect(await checkAdmin()).toEqual({ ok: false, reason: "login_required" });
    sb.user = { id: "u", last_sign_in_at: new Date().toISOString() };
    sb.userError = { status: 401 };
    expect(await checkAdmin()).toEqual({ ok: false, reason: "login_required" });
  });

  it("管理者でない → not_admin（画面ではサインアウトしてログイン画面へ）", async () => {
    sb.user = { id: "u", last_sign_in_at: new Date().toISOString() };
    sb.isAdmin = false;
    expect(await checkAdmin()).toEqual({ ok: false, reason: "not_admin" });
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "1", revision: "1" })))).toBe("/admin/login?reason=not_admin");
    expect(sb.signOut).toHaveBeenCalled();
  });

  it("ログインから 12 時間を過ぎた → expired", async () => {
    sb.user = { id: "u", last_sign_in_at: new Date(Date.now() - ADMIN_SESSION_MAX_MS - 1000).toISOString() };
    expect(await checkAdmin()).toEqual({ ok: false, reason: "expired" });
    sb.user = { id: "u", last_sign_in_at: new Date().toISOString() };
    expect((await checkAdmin()).ok).toBe(true);
  });

  it("ログイン：誤り → invalid、管理者でない → サインアウトして拒否", async () => {
    sb.signInError = { status: 400 };
    expect((await actions.loginAction({ errors: [] }, form({ email: "a@example.test", password: "x" }))).errors[0]).toContain("違います");
    sb.signInError = null;
    sb.isAdmin = false;
    expect((await actions.loginAction({ errors: [] }, form({ email: "a@example.test", password: "x" }))).errors[0]).toContain("権限");
    expect(sb.signOut).toHaveBeenCalledTimes(1);
  });
});

describe("承認の手順と迂回の防止", () => {
  beforeEach(async () => {
    await login(PREVIEW_ACCOUNTS.admin);
  });

  it("保存して承認へ → 確認画面へ移るだけで、承認はしない。承認は確認画面の操作で行う", async () => {
    const url = await redirectOf(actions.saveFaqAction({ errors: [] }, form({ category: "hours", question: "架空の質問です", answer: "【架空】回答", intent: "review" })));
    const id = Number(url.match(/^\/admin\/faq\/(\d+)\/approve\?msg=saved$/)![1]);
    expect(previewStore().approvals).toHaveLength(0);
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: String(id), revision: "1" })))).toBe(`/admin/faq/${id}/approve?msg=approved`);
    const row = previewStore().faqs.find((f) => f.id === id)!;
    // ハッシュはサーバーが DB から読み直した行で計算したもの
    expect(previewStore().approvals[0]).toMatchObject({ kind: "faq", target_id: id, revision: 1, sha256: await faqContentHash(row) });
  });

  it("フォームにハッシュを入れても使わない（受け付ける項目は ID・版・関連メニューだけ）", async () => {
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "1", sha256: "0".repeat(64) })));
    expect(previewStore().approvals[0].sha256).toBe(await faqContentHash(previewStore().faqs.find((f) => f.id === 2)!));
  });

  it("確認画面を開いた後に内容が変わった（古い版）→ 承認しない", async () => {
    await redirectOf(actions.saveFaqAction({ errors: [] }, form({ id: "2", revision: "1", category: "parking", question: "駐車場はありますか", answer: "【架空】変更後" })));
    expect(previewStore().faqs.find((f) => f.id === 2)!.revision).toBe(2);
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "1" })))).toBe("/admin/faq/2/approve?msg=error_stale");
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("承認と編集の競合：読み直しの後、承認の直前に編集された → DB 側の版の確認で拒否", async () => {
    const store = previewStore();
    const base = createFakeRepo(store, () => true);
    const racing = {
      ...base,
      approve: async (...args: Parameters<typeof base.approve>) => {
        store.faqs.find((f) => f.id === 2)!.answer = "【架空】割り込みの編集";
        store.faqs.find((f) => f.id === 2)!.revision += 1; // DB のトリガーと同じく版が上がる
        return base.approve(...args);
      },
    };
    expect(await approveContent(racing, { kind: "faq", id: 2, expectedRevision: 1, requireMenuIds: [] })).toEqual({ ok: false, error: "stale" });
    expect(store.approvals).toHaveLength(0);
  });

  it("編集すると承認は無効（変更あり）。Bot も答えない。承認し直すと答える", async () => {
    const store = previewStore();
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "1" })));
    expect((await botAnswerable(store)).faq.get(2)).toBe(true);
    await redirectOf(actions.saveFaqAction({ errors: [] }, form({ id: "2", revision: "1", category: "parking", question: "駐車場はありますか", answer: "【架空】変更後" })));
    const repo = createFakeRepo(store, () => true);
    const [faqs, menus, approvals] = await Promise.all([repo.listFaqs(), repo.listMenus(), repo.listApprovals()]);
    if (!faqs.ok || !menus.ok || !approvals.ok) throw new Error("読み込み失敗");
    const s = await computeStatuses(faqs.data, menus.data, approvals.data);
    expect(s.faq.get(2)).toBe("stale");
    expect((await botAnswerable(store)).faq.get(2)).toBe(false);
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "2" })));
    expect((await botAnswerable(store)).faq.get(2)).toBe(true);
  });

  it("並び順・有効無効だけの変更では版は上がらない（承認は保たれる）", async () => {
    const store = previewStore();
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "1", revision: "1" })));
    const f = store.faqs.find((x) => x.id === 1)!;
    await redirectOf(actions.saveFaqAction({ errors: [] }, form({ id: "1", revision: "1", category: f.category, question: f.question, answer: f.answer, keywords: f.keywords.join("\n"), sort_order: "99" })));
    expect(store.faqs.find((x) => x.id === 1)!.revision).toBe(1);
    expect((await botAnswerable(store)).faq.get(1)).toBe(true);
    await redirectOf(actions.setActiveAction(form({ kind: "faq", id: "1", active: "false" })));
    expect((await botAnswerable(store)).faq.get(1)).toBeUndefined(); // 無効は一覧に出ない
  });

  it("料金の変更 → メニューと、関連づけた料金の FAQ の旧回答が止まる", async () => {
    const store = previewStore();
    await redirectOf(actions.approveAction(form({ kind: "menu", id: "101", revision: "1" })));
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "3", revision: "1", require_menu: "101" })));
    let bot = await botAnswerable(store);
    expect([bot.menu.get(101), bot.faq.get(3)]).toEqual([true, true]);
    await redirectOf(actions.saveMenuAction({ errors: [] }, form({ id: "101", revision: "1", name: "【架空】カット", price_yen: "5,000", price_note: "税込", duration_min: "60" })));
    bot = await botAnswerable(store);
    expect([bot.menu.get(101), bot.faq.get(3)]).toEqual([false, false]);
    // メニューを承認し直しても、FAQ は古いメニューの料金に結び付いたまま → FAQ も承認し直す必要がある
    await redirectOf(actions.approveAction(form({ kind: "menu", id: "101", revision: "2" })));
    bot = await botAnswerable(store);
    expect([bot.menu.get(101), bot.faq.get(3)]).toEqual([true, false]);
  });

  it("承認していないメニューは関連づけられない", async () => {
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "3", revision: "1", require_menu: "101" })))).toBe("/admin/faq/3/approve?msg=error_menu_not_approved");
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("承認の取り消し → 自動回答しない", async () => {
    const store = previewStore();
    await redirectOf(actions.approveAction(form({ kind: "faq", id: "1", revision: "1" })));
    expect(await redirectOf(actions.revokeAction(form({ kind: "faq", id: "1" })))).toBe("/admin/faq/1/approve?msg=revoked");
    expect((await botAnswerable(store)).faq.get(1)).toBe(false);
  });

  it("不正な入力（ID・版・メニュー ID の形式）は拒否", async () => {
    for (const f of [{ kind: "faq", id: "x", revision: "1" }, { kind: "faq", id: "1", revision: "0" }, { kind: "faq", id: "1", revision: "1", require_menu: "abc" }]) {
      expect(await redirectOf(actions.approveAction(form(f)))).toBe("/admin/approvals?msg=error_invalid");
    }
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("対応待ち → 対応済み → 対応待ちに戻す", async () => {
    expect(await redirectOf(actions.setHandoffStatusAction(form({ id: "1", status: "done", back: "open" })))).toBe("/admin/inquiries?tab=open&msg=handled");
    expect(previewStore().handoffs.find((h) => h.id === 1)!.status).toBe("done");
    await redirectOf(actions.setHandoffStatusAction(form({ id: "1", status: "open", back: "done" })));
    expect(previewStore().handoffs.find((h) => h.id === 1)!.status).toBe("open");
  });

  it("入力の誤りは保存せず、固定の文で知らせる", async () => {
    const r = await actions.saveFaqAction({ errors: [] }, form({ category: "bad", question: "", answer: "x".repeat(1001) }));
    expect(r.errors).toEqual(["分類を選んでください。", "質問は 1〜200 文字で入力してください。", "回答は 1〜1,000 文字で入力してください。"]);
  });
});

describe("部品", () => {
  it("プレビューは本番（NODE_ENV=production）では有効にならない", () => {
    expect(loadAdminConfig({ NODE_ENV: "production", ADMIN_PREVIEW: "1" }).mode).toBe("unconfigured");
    expect(loadAdminConfig({ NODE_ENV: "development", ADMIN_PREVIEW: "1" }).mode).toBe("preview");
  });

  it("publishable key だけを受け付ける（secret key・不正な URL は使わない）", () => {
    const url = "https://testonlyfakeprojectx.supabase.co";
    expect(loadAdminConfig({ SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: "sb_secret_TESTONLYdummy00000000" })).toEqual({ mode: "unconfigured", reason: "invalid_publishable_key" });
    expect(loadAdminConfig({ SUPABASE_URL: "http://example.test", SUPABASE_PUBLISHABLE_KEY: "sb_publishable_TESTONLYdummy00000000" })).toEqual({ mode: "unconfigured", reason: "invalid_url" });
    expect(loadAdminConfig({ SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_TESTONLYdummy00000000" }).mode).toBe("supabase");
  });

  it("sessionExpired", () => {
    const now = Date.parse("2026-12-23T12:00:00Z");
    expect(sessionExpired("2026-12-23T01:00:00Z", now)).toBe(false);
    expect(sessionExpired("2026-12-22T23:59:00Z", now)).toBe(true);
    expect(sessionExpired(null, now)).toBe(true);
    expect(sessionExpired("2026-12-24T00:00:00Z", now)).toBe(true); // 未来の時刻
  });

  it("DB のエラーの分類（本文は使わない）", () => {
    expect(["42501", "40001", "22023", "23505", "PGRST116", "XX000", undefined].map((code) => classifyPgError({ code }))).toEqual(["denied", "stale", "invalid", "duplicate", "not_found", "failed", "failed"]);
  });

  it("入力の変換：全角数字・カンマ・空欄", () => {
    const m = parseMenuForm(form({ name: "架空", price_yen: "１２,０００", duration_min: "", sort_order: "" }));
    expect(m).toEqual({ ok: true, value: { name: "架空", price_yen: 12000, price_note: null, duration_min: null, conditions: null, sort_order: 0 } });
    expect(parseMenuForm(form({ name: "架空", price_yen: "-1", duration_min: "601" }))).toEqual({ ok: false, errors: expect.arrayContaining([expect.stringContaining("料金"), expect.stringContaining("所要時間")]) });
    const f = parseFaqForm(form({ category: "hours", question: " 質問 ", answer: "回答", keywords: "a\n\n Q:b \n" }));
    expect(f).toMatchObject({ ok: true, value: { question: "質問", keywords: ["a", "Q:b"] } });
  });
});

describe("レビュー対応（STEP3-④）", () => {
  beforeEach(async () => {
    await login(PREVIEW_ACCOUNTS.admin);
  });

  it("② 料金の FAQ は関連メニューなしでは承認できない（分類が料金、または回答に金額）", async () => {
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "3", revision: "1" })))).toBe("/admin/faq/3/approve?msg=error_menu_required");
    // 分類が料金以外でも、回答に金額があれば同じ
    await redirectOf(actions.saveFaqAction({ errors: [] }, form({ id: "2", revision: "1", category: "parking", question: "駐車場はありますか", answer: "【架空】駐車場は 1 時間 300 円です。" })));
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "2" })))).toBe("/admin/faq/2/approve?msg=error_menu_required");
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("② DB の承認が関連メニューなしでも、Bot は料金の FAQ に答えない（多重の防御）", async () => {
    const store = previewStore();
    const repo = createFakeRepo(store, () => true);
    const row = store.faqs.find((f) => f.id === 3)!;
    // DB（と模擬）は拒否する。仮に関連メニューなしの承認が入っても（旧データ等）、Bot 側で答えない
    expect(await repo.approve("faq", 3, 1, await faqContentHash(row), [])).toEqual({ ok: false, error: "invalid" });
    store.approvals.push({ kind: "faq", target_id: 3, revision: 1, sha256: await faqContentHash(row), requires: [], approved_at: new Date().toISOString(), revoked: false });
    expect((await botAnswerable(store)).faq.get(3)).toBe(false);
  });

  it("① 直接の RPC 相当：今の内容と違うハッシュで承認しても、Bot は答えない", async () => {
    const store = previewStore();
    const repo = createFakeRepo(store, () => true);
    expect(await repo.approve("faq", 1, 1, "0".repeat(64), [])).toEqual({ ok: true, data: undefined });
    expect((await botAnswerable(store)).faq.get(1)).toBe(false);
    // 古い版での承認は DB 側で拒否
    store.faqs.find((f) => f.id === 1)!.revision = 2;
    expect(await repo.approve("faq", 1, 1, await faqContentHash(store.faqs.find((f) => f.id === 1)!), [])).toEqual({ ok: false, error: "stale" });
  });

  it("F5-A ② 無関係なメニュー（名前が文にない・金額が違う）を関連付けた承認は拒否し、Bot も答えない", async () => {
    // カラーを先に承認し、カットの料金の FAQ（4,400 円）にカラーを関連付ける
    expect(await redirectOf(actions.approveAction(form({ kind: "menu", id: "102", revision: "1" })))).toBe("/admin/menus/102/approve?msg=approved");
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "3", revision: "1", require_menu: "102" })))).toBe("/admin/faq/3/approve?msg=error_menu_mismatch");
    expect(previewStore().approvals.filter((a) => a.kind === "faq")).toHaveLength(0);
    // 管理画面を通さず DB の関数を直接呼んでも拒否（名前が文にない）。表に直接入っても Bot は答えない
    const store = previewStore();
    const repo = createFakeRepo(store, () => true);
    const colorHash = await menuContentHash(store.menus.find((m) => m.id === 102)!);
    const faqHash = await faqContentHash(store.faqs.find((f) => f.id === 3)!);
    expect(await repo.approve("faq", 3, 1, faqHash, [colorHash])).toEqual({ ok: false, error: "invalid" });
    store.approvals.push({ kind: "faq", target_id: 3, revision: 1, sha256: faqHash, requires: [colorHash], approved_at: new Date().toISOString(), revoked: false });
    expect((await botAnswerable(store)).faq.get(3)).toBe(false);
  });

  it("F5-B 前：読み取れない金額の表記（¥）は、関連メニューがなくても承認しない", async () => {
    await redirectOf(actions.saveFaqAction({ errors: [] }, form({ id: "2", revision: "1", category: "parking", question: "駐車場はありますか", answer: "【架空】駐車場は ¥300 です。" })));
    expect(await redirectOf(actions.approveAction(form({ kind: "faq", id: "2", revision: "2" })))).toBe("/admin/faq/2/approve?msg=error_menu_mismatch");
    expect(previewStore().approvals).toHaveLength(0);
  });

  it("⑤ プレビューは development・test 以外では有効にならない", () => {
    for (const NODE_ENV of ["production", undefined, "staging", ""]) expect(loadAdminConfig({ NODE_ENV, ADMIN_PREVIEW: "1" }).mode).not.toBe("preview");
  });
});
