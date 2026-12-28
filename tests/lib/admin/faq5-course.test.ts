/**
 * STEP4 Phase 1：講座の主要 FAQ 5 問（ヒアリングで固定。架空の店舗の情報）。
 * 管理画面と同じ承認の手順（approveContent：関連メニュー・料金・時間の照合）で承認し、
 * Bot と同じ判定（decideBeforeCatalog → decideWithCatalog）で、お客様が送る文に「承認した文と完全に同じ回答」を返すことを確かめる。
 * データはメモリ上の架空のもの（外部通信・DB なし）。5 問すべての合格が条件。
 */
import { describe, expect, it } from "vitest";
import { approveContent } from "@/lib/admin/approve";
import { type FakeStore, createFakeRepo, createFakeStore } from "@/lib/admin/fake-repo";
import type { FaqCategory } from "@/lib/admin/types";
import { buildCatalogIndex, loadApprovals } from "@/lib/answer/catalog-index";
import { approvalRowsToEntries } from "@/lib/answer/catalog-loader";
import { decideBeforeCatalog, decideWithCatalog } from "@/lib/answer/decide";

/** 固定の 5 問（計画書「主要 FAQ 5 問」と同じ文。変更する場合はユーザーの承認が必要） */
const FAQ5: { no: string; category: FaqCategory; question: string; answer: string; menus: string[] }[] = [
  { no: "①", category: "hours", question: "営業時間を教えてください", answer: "営業時間は 10:00〜19:00（最終受付 18:00）です。定休日は毎週火曜日です。", menus: [] },
  { no: "②", category: "price", question: "カットの料金はいくらですか", answer: "カットは 4,400円（税込）です。シャンプー・ブロー込みの料金です。", menus: ["カット"] },
  { no: "③", category: "reservation", question: "予約はできますか", answer: "この LINE では、予約の受付・確定はしていません。ご予約はお電話またはスタッフへのご連絡でお願いいたします。", menus: [] },
  { no: "④", category: "combination", question: "パーマとカラーは同じ日にできますか", answer: "パーマとカラーは同じ日に施術できます。所要時間の目安は約3時間半です。髪の状態によっては、同じ日にできない場合があります。", menus: ["パーマ", "カラー"] },
  { no: "⑤", category: "parking", question: "駐車場はありますか", answer: "店舗前に 2 台分の駐車場があります。満車の場合は近隣のコインパーキングをご利用ください。", menus: [] },
];
const MENUS = [
  { name: "カット", price_yen: 4400, price_note: "税込。シャンプー・ブロー込み", duration_min: 60 },
  { name: "カラー", price_yen: 6600, price_note: "税込", duration_min: 90 },
  { name: "パーマ", price_yen: 8800, price_note: "税込", duration_min: 120 },
];

/** 本番の初期状態と同じ：FAQ・メニュー・承認がない（試験用の seed は入れない） */
function emptyStore(): FakeStore {
  return { ...createFakeStore(), faqs: [], menus: [], approvals: [], handoffs: [], notifications: [], broadcasts: [] };
}

/** Bot と同じ：有効な行と、今の版に一致する承認だけで照合の索引を作る（admin-flow.test.ts の botAnswerable と同じ絞り込み） */
async function botIndex(store: FakeStore) {
  const live = await createFakeRepo(store, () => true).listApprovals();
  if (!live.ok) throw new Error("承認の読み込みの失敗");
  const rows = live.data
    .filter((a) => (a.kind === "faq" ? store.faqs : store.menus).some((r) => r.id === a.target_id && r.active && r.revision === a.revision))
    .map((a) => ({ kind: a.kind, target_id: a.target_id, sha256: a.sha256, requires: a.kind === "faq" ? a.requires : null, approved_on: "2026-12-25" }));
  return buildCatalogIndex(store.faqs.filter((f) => f.active), store.menus.filter((m) => m.active), loadApprovals(approvalRowsToEntries(rows)));
}

/** 管理画面の手順でメニュー 3 つと FAQ 5 問を登録・承認する */
async function setup() {
  const store = emptyStore();
  const repo = createFakeRepo(store, () => true);
  const menuId = new Map<string, number>();
  for (const m of MENUS) {
    const r = await repo.createMenu({ ...m, conditions: null, sort_order: 0 });
    if (!r.ok) throw new Error("メニューの登録の失敗");
    menuId.set(m.name, r.data.id);
    expect(await approveContent(repo, { kind: "menu", id: r.data.id, expectedRevision: 1, requireMenuIds: [] }), `メニュー ${m.name} の承認`).toEqual({ ok: true });
  }
  const faqId = new Map<string, number>();
  for (const f of FAQ5) {
    const r = await repo.createFaq({ category: f.category, question: f.question, answer: f.answer, keywords: [], conditions: null, sort_order: 0 });
    if (!r.ok) throw new Error("FAQ の登録の失敗");
    faqId.set(f.no, r.data.id);
  }
  return { store, repo, menuId, faqId };
}

describe("主要 FAQ 5 問（講座の納品条件 2）", () => {
  it("5 問とも、決めた関連メニューで承認でき、お客様の文に承認した文とまったく同じ回答を返す", async () => {
    const { store, repo, menuId, faqId } = await setup();
    for (const f of FAQ5) {
      const r = await approveContent(repo, { kind: "faq", id: faqId.get(f.no)!, expectedRevision: 1, requireMenuIds: f.menus.map((n) => menuId.get(n)!) });
      expect(r, `${f.no} の承認`).toEqual({ ok: true });
    }
    const index = await botIndex(store);
    const results = FAQ5.map((f) => {
      const before = decideBeforeCatalog(f.question);
      const decision = before.kind === "need_catalog" ? decideWithCatalog(f.question, index) : before;
      return { no: f.no, kind: decision.kind, exact: decision.text === f.answer };
    });
    expect(results).toEqual(FAQ5.map((f) => ({ no: f.no, kind: "answer", exact: true })));
  });

  it("料金・時間の FAQ（② ④）は関連メニューなしでは承認できない（メニューの変更で回答を止めるため）", async () => {
    const { repo, faqId } = await setup();
    for (const no of ["②", "④"]) {
      const r = await approveContent(repo, { kind: "faq", id: faqId.get(no)!, expectedRevision: 1, requireMenuIds: [] });
      expect(r.ok, `${no}`).toBe(false);
    }
  });

  it("④ は 2 つのメニューの合計（120＋90＝210 分＝約3時間半）と一致する場合だけ承認できる", async () => {
    const { repo, menuId, faqId } = await setup();
    // 片方だけ（パーマ 120 分）では一致しない
    expect((await approveContent(repo, { kind: "faq", id: faqId.get("④")!, expectedRevision: 1, requireMenuIds: [menuId.get("パーマ")!] })).ok).toBe(false);
    expect(await approveContent(repo, { kind: "faq", id: faqId.get("④")!, expectedRevision: 1, requireMenuIds: [menuId.get("パーマ")!, menuId.get("カラー")!] })).toEqual({ ok: true });
  });

  it("承認前は 5 問とも自動回答しない（スタッフの案内）", async () => {
    const { store } = await setup();
    const index = await botIndex(store);
    for (const f of FAQ5) {
      const before = decideBeforeCatalog(f.question);
      const d = before.kind === "need_catalog" ? decideWithCatalog(f.question, index) : before;
      expect(d.kind, f.no).toBe("staff");
    }
  });
});
