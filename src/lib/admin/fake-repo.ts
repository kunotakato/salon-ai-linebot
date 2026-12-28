/**
 * ローカルプレビュー・テスト用の管理画面のデータ（メモリ上。**すべて架空**）。
 * DB（20261224000100）の動きを写す：内容が変わると版が上がる、承認は版と一致する場合だけ、
 * 関連メニューは今の版で承認済み・有効なものだけ、管理者でなければ拒否、削除はできない。
 * 本番（NODE_ENV=production）では使わない（session.ts で切り替える）。
 */
import { randomUUID } from "node:crypto";
import { needsMenuLink } from "@/lib/answer/catalog-index";
import { PREVIEW_RECIPIENTS, recipientsFingerprint } from "./broadcast";
import type {
  AdminFaq,
  AdminMenu,
  AdminRepo,
  ApprovalRecord,
  BroadcastItem,
  ContentKind,
  FaqInput,
  HandoffItem,
  HandoffStatus,
  MenuInput,
  NotificationItem,
  RepoResult,
} from "./types";

type Approval = ApprovalRecord & { revoked: boolean };

export type FakeStore = {
  faqs: AdminFaq[];
  menus: AdminMenu[];
  approvals: Approval[];
  handoffs: HandoffItem[];
  notifications: NotificationItem[];
  /** 一斉配信（STEP4。retryKey は DB と同じく配信ごとに固定） */
  broadcasts: (BroadcastItem & { retryKey: string })[];
  nextId: number;
  /** プレビューのログイン（トークン → 期限・管理者か） */
  sessions: Map<string, { expiresAt: number; admin: boolean }>;
};

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const H = 3600_000;

/** 架空のデータ（画面に「架空」と分かる表示を付ける） */
export function createFakeStore(): FakeStore {
  const faq = (id: number, category: AdminFaq["category"] & string, question: string, answer: string, keywords: string[], conditions: string | null): AdminFaq => ({
    id, category, question, answer, keywords, conditions, active: true, sort_order: id, revision: 1, updated_at: iso(48 * H),
  });
  const menu = (id: number, name: string, price_yen: number | null, price_note: string | null, duration_min: number | null): AdminMenu => ({
    id, name, price_yen, price_note, duration_min, conditions: null, active: true, sort_order: id, revision: 1, updated_at: iso(48 * H),
  });
  return {
    faqs: [
      faq(1, "hours", "営業時間を教えてください", "【架空】営業時間は 10:00〜19:00 です。定休日は毎週火曜日です。", ["営業時間", "定休日", "Q:何時まで開いていますか"], null),
      faq(2, "parking", "駐車場はありますか", "【架空】店舗前に 2 台分の駐車場があります。", ["駐車場", "車"], null),
      faq(3, "price", "カットの料金はいくらですか", "【架空】カットは 4,400円（税込）です。", ["カット", "料金"], "学生割引などは担当者が確認します"),
      faq(4, "reservation", "予約したいです", "【架空】この LINE では予約の受付・確定はしていません。", ["予約"], "予約の確定・空き状況の回答はしない"),
    ],
    menus: [
      menu(101, "【架空】カット", 4400, "税込", 60),
      menu(102, "【架空】カラー", 6600, "税込。長さにより変動", 90),
    ],
    approvals: [],
    handoffs: [
      { id: 1, received_at: iso(0.4 * H), reason: "staff", status: "open", resolved_at: null, notified_at: null },
      { id: 2, received_at: iso(2.5 * H), reason: "staff", status: "open", resolved_at: null, notified_at: iso(2.5 * H) },
      { id: 3, received_at: iso(26 * H), reason: "unavailable", status: "done", resolved_at: iso(25 * H), notified_at: iso(26 * H) },
    ],
    notifications: [
      { attempted_at: iso(2.5 * H), open_count: 1, result: "sent", http_status: 200 },
      { attempted_at: iso(26 * H), open_count: 1, result: "unknown", http_status: null },
    ],
    broadcasts: [
      {
        id: 1, body: "【架空】年末年始の営業のお知らせです。12/31〜1/3 はお休みをいただきます。", target: "test", recipient_count: 2,
        recipients_sha256: recipientsFingerprint(PREVIEW_RECIPIENTS), status: "sent",
        quota_limit: 200, quota_used: 10, http_status: 200, resolved_manually: false,
        created_at: iso(30 * H), sending_at: iso(29.9 * H), finished_at: iso(29.9 * H), retryKey: "00000000-0000-4000-8000-000000000b01",
      },
    ],
    nextId: 1000,
    sessions: new Map(),
  };
}

const FAQ_CONTENT = ["category", "question", "answer", "keywords", "conditions"] as const;
const MENU_CONTENT = ["name", "price_yen", "price_note", "duration_min", "conditions"] as const;
const changed = <T extends object>(a: T, b: Partial<T>, keys: readonly (keyof T)[]) =>
  keys.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k] ?? null));

/** 全員への配信専用の識別値（DB のマイグレーション・src/lib/admin/broadcast.ts の LIVE_AUDIENCE_SHA256 と同じ） */
const LIVE_SHA256 = "37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b";
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** DB と同じく、retry key は画面に返さない */
const publicBroadcast = (b: BroadcastItem & { retryKey: string }): BroadcastItem => {
  const { retryKey: _omit, ...rest } = b;
  void _omit;
  return { ...rest };
};

const ok = <T>(data: T): RepoResult<T> => ({ ok: true, data });
const fail = <T>(error: "not_found" | "stale" | "invalid" | "duplicate" | "denied"): RepoResult<T> => ({ ok: false, error });

/** isAdmin：ログイン中の利用者が管理者か（DB の private.is_admin() に相当） */
export function createFakeRepo(store: FakeStore, isAdmin: () => boolean): AdminRepo {
  const guard = <T>(fn: () => RepoResult<T>): Promise<RepoResult<T>> => Promise.resolve(isAdmin() ? fn() : fail<T>("denied"));
  const now = () => new Date().toISOString();
  /** DB と同じ：今の版で承認済み・有効なメニューの名前（なければ undefined） */
  const approvedMenuName = (hash: string) => {
    const a = store.approvals.find((x) => !x.revoked && x.kind === "menu" && x.sha256 === hash && store.menus.some((m) => m.id === x.target_id && m.active && m.revision === x.revision));
    return a ? store.menus.find((m) => m.id === a.target_id)?.name : undefined;
  };

  return {
    listFaqs: () => guard(() => ok([...store.faqs].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((f) => ({ ...f, keywords: [...f.keywords] })))),
    getFaq: (id) => guard(() => {
      const f = store.faqs.find((x) => x.id === id);
      return f ? ok({ ...f, keywords: [...f.keywords] }) : fail("not_found");
    }),
    createFaq: (input: FaqInput) => guard(() => {
      if (store.faqs.some((f) => f.category === input.category && f.question === input.question)) return fail("duplicate");
      const id = store.nextId++;
      store.faqs.push({ id, ...input, keywords: [...input.keywords], active: true, revision: 1, updated_at: now() });
      return ok({ id });
    }),
    updateFaq: (id, input, expectedRevision) => guard(() => {
      const f = store.faqs.find((x) => x.id === id);
      if (!f) return fail("not_found");
      if (f.revision !== expectedRevision) return fail("stale");
      if (store.faqs.some((x) => x.id !== id && x.category === input.category && x.question === input.question)) return fail("duplicate");
      const bump = changed(f, input, FAQ_CONTENT);
      Object.assign(f, input, { keywords: [...input.keywords], revision: bump ? f.revision + 1 : f.revision, updated_at: now() });
      return ok(undefined);
    }),
    setFaqActive: (id, active) => guard(() => {
      const f = store.faqs.find((x) => x.id === id);
      if (!f) return fail("not_found");
      Object.assign(f, { active, updated_at: now() });
      return ok(undefined);
    }),
    listMenus: () => guard(() => ok([...store.menus].sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map((m) => ({ ...m })))),
    getMenu: (id) => guard(() => {
      const m = store.menus.find((x) => x.id === id);
      return m ? ok({ ...m }) : fail("not_found");
    }),
    createMenu: (input: MenuInput) => guard(() => {
      const id = store.nextId++;
      store.menus.push({ id, ...input, active: true, revision: 1, updated_at: now() });
      return ok({ id });
    }),
    updateMenu: (id, input, expectedRevision) => guard(() => {
      const m = store.menus.find((x) => x.id === id);
      if (!m) return fail("not_found");
      if (m.revision !== expectedRevision) return fail("stale");
      const bump = changed(m, input, MENU_CONTENT);
      Object.assign(m, input, { revision: bump ? m.revision + 1 : m.revision, updated_at: now() });
      return ok(undefined);
    }),
    setMenuActive: (id, active) => guard(() => {
      const m = store.menus.find((x) => x.id === id);
      if (!m) return fail("not_found");
      Object.assign(m, { active, updated_at: now() });
      return ok(undefined);
    }),
    listApprovals: () => guard(() => ok(store.approvals.filter((a) => !a.revoked).map((a) => ({ kind: a.kind, target_id: a.target_id, revision: a.revision, sha256: a.sha256, requires: [...a.requires], approved_at: a.approved_at })))),
    approve: (kind: ContentKind, id, revision, sha256, requires) => guard(() => {
      if (!/^[0-9a-f]{64}$/.test(sha256) || requires.length > 10 || (kind === "menu" && requires.length > 0)) return fail("invalid");
      const row = kind === "faq" ? store.faqs.find((x) => x.id === id) : store.menus.find((x) => x.id === id);
      if (!row) return fail("invalid");
      if (row.revision !== revision) return fail("stale");
      // DB と同じ：関連メニューは承認済み・有効で、名前が FAQ の質問か回答にそのまま現れること
      const text = kind === "faq" ? `${(row as AdminFaq).question}\n${(row as AdminFaq).answer}` : "";
      if (!requires.every((h) => { const name = approvedMenuName(h); return name !== undefined && text.includes(name); })) return fail("invalid");
      if (kind === "faq" && requires.length === 0 && needsMenuLink(row as AdminFaq)) return fail("invalid"); // DB と同じ規則
      for (const a of store.approvals) if (a.kind === kind && a.target_id === id) a.revoked = true;
      store.approvals.push({ kind, target_id: id, revision, sha256, requires: [...requires], approved_at: now(), revoked: false });
      return ok(undefined);
    }),
    revoke: (kind, id) => guard(() => {
      for (const a of store.approvals) if (a.kind === kind && a.target_id === id) a.revoked = true;
      return ok(undefined);
    }),
    listHandoffs: (status: HandoffStatus) => guard(() =>
      ok(store.handoffs.filter((h) => h.status === status).sort((a, b) => b.received_at.localeCompare(a.received_at)).map((h) => ({ ...h }))),
    ),
    setHandoffStatus: (id, status) => guard(() => {
      const h = store.handoffs.find((x) => x.id === id);
      if (!h) return fail("not_found");
      Object.assign(h, { status, resolved_at: status === "done" ? now() : null });
      return ok(undefined);
    }),
    listNotifications: () => guard(() => ok(store.notifications.map((n) => ({ ...n })))),
    // ---- 一斉配信（DB の admin_broadcast_* と同じ規則） ----
    listBroadcasts: () => guard(() => ok([...store.broadcasts].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id).map(publicBroadcast))),
    getBroadcast: (id) => guard(() => {
      const b = store.broadcasts.find((x) => x.id === id);
      return b ? ok(publicBroadcast(b)) : fail("not_found");
    }),
    createBroadcast: (body, recipientCount, recipientsSha256, target = "test") => guard(() => {
      const n = [...body].length;
      const maxCount = target === "live" ? 1_000_000 : 5;
      if (n < 1 || n > 500 || body !== body.trim() || !Number.isInteger(recipientCount) || recipientCount < 1 || recipientCount > maxCount || !SHA256_HEX.test(recipientsSha256)) return fail("invalid");
      // 全員への配信専用の識別値は live だけ（DB の制約と同じ）
      if ((target === "live") !== (recipientsSha256 === LIVE_SHA256)) return fail("invalid");
      const id = store.nextId++;
      store.broadcasts.push({
        id, body, target, recipient_count: recipientCount, recipients_sha256: recipientsSha256, status: "draft", quota_limit: null, quota_used: null, http_status: null,
        resolved_manually: false, created_at: now(), sending_at: null, finished_at: null, retryKey: randomUUID(),
      });
      return ok({ id });
    }),
    beginBroadcast: (id, recipientCount, recipientsSha256, quota) => guard(() => {
      if (!Number.isInteger(recipientCount) || recipientCount < 1 || recipientCount > 1_000_000 || !SHA256_HEX.test(recipientsSha256) || (quota.limit !== null && quota.limit < 0) || quota.used < 0) return fail("invalid");
      const b = store.broadcasts.find((x) => x.id === id);
      if (!b) return ok({ result: "not_found" as const });
      if (b.status !== "draft") return ok({ result: "not_draft" as const });
      if (b.target === "live" && (quota.limit === null || quota.limit < 1)) return fail("invalid");
      if (store.broadcasts.some((x) => x.status === "sending" || x.status === "unknown")) return ok({ result: "busy" as const });
      // test：人数と指紋が下書きと同じ。live：指紋（全員の目印）が同じで、通数は送信時の見込み
      if (b.recipients_sha256 !== recipientsSha256 || (b.target === "test" && b.recipient_count !== recipientCount)) return ok({ result: "mismatch" as const });
      if (quota.limit !== null && quota.limit - quota.used < recipientCount) return ok({ result: "quota" as const });
      Object.assign(b, { status: "sending", sending_at: now(), recipient_count: recipientCount, quota_limit: quota.limit, quota_used: quota.limit === null ? null : quota.used });
      return ok({ result: "ok" as const, retryKey: b.retryKey, body: b.body, recipientCount: b.recipient_count });
    }),
    finishBroadcast: (id, retryKey, result, httpStatus) => guard(() => {
      const b = store.broadcasts.find((x) => x.id === id && x.retryKey === retryKey && x.status === "sending");
      if (!b) return ok(false);
      Object.assign(b, { status: result, http_status: httpStatus, finished_at: now() });
      return ok(true);
    }),
    resolveBroadcast: (id, result) => guard(() => {
      const b = store.broadcasts.find((x) => x.id === id);
      const stuck = b?.status === "sending" && b.sending_at !== null && Date.parse(b.sending_at) < Date.now() - 5 * 60_000;
      if (!b || !(b.status === "unknown" || stuck)) return ok(false);
      Object.assign(b, { status: result, resolved_manually: true, finished_at: b.finished_at ?? now() });
      return ok(true);
    }),
  };
}
