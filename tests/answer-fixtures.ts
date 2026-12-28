/**
 * ②-D3 のテスト用データ（**すべて架空**。実在の店舗・料金ではない）。
 * seed.sql と同じ構成（FAQ 7 件・メニュー 5 件）を、設計書 2-4 の確認方針に沿って直した版。
 * - 連絡の約束、予約の確定、不要な日時の依頼を含まない。
 * - メニュー名に【架空】を付けない（設計書 H-2：【…】は名前の一部として照合するため、テスト用データの側で扱う）。
 * - 料金が変わりうるメニューは、price_note で「この料金より高くなる場合がある」ことを明示する（②-D4 Q4）。
 * - supabase/seed.sql と同じ内容にする（tests/seed-consistency.test.ts で確かめる）。
 */
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import { type ApprovedEntry, faqContentHash, menuContentHash } from "@/lib/answer/content-hash";

export const TEST_FAQS: readonly FaqRow[] = [
  {
    id: 1, category: "hours", question: "営業時間を教えてください",
    answer: "【テスト用】営業時間は 10:00〜19:00（最終受付 18:00）です。定休日は毎週火曜日です。",
    keywords: ["営業時間", "何時", "開店", "閉店", "定休日", "休み"], conditions: null,
  },
  {
    id: 2, category: "hours", question: "祝日は営業していますか",
    answer: "【テスト用】祝日も通常どおり営業しています（火曜日が祝日の場合は休業です）。",
    keywords: ["祝日", "祭日", "連休"], conditions: null,
  },
  {
    id: 3, category: "price", question: "カットの料金はいくらですか",
    answer: "【テスト用】カットは 4,400円（税込）です。シャンプー・ブロー込みの料金です。学生割引などの個別の料金は、スタッフへご確認ください。",
    keywords: ["カット", "料金", "値段", "いくら"], conditions: "学生割引などの個別条件は担当者が確認します",
  },
  {
    id: 4, category: "price", question: "カラーの料金はいくらですか",
    answer: "【テスト用】カラーは 6,600円〜（税込）です。髪の長さ・量により変わります。",
    keywords: ["カラー", "染める", "白髪染め", "料金"], conditions: "長さ・量で変動",
  },
  {
    id: 5, category: "parking", question: "駐車場はありますか",
    answer: "【テスト用】店舗前に 2 台分の駐車場があります。満車の場合は近隣のコインパーキングをご利用ください（料金補助はありません）。",
    keywords: ["駐車場", "車", "パーキング", "停め"], conditions: null,
  },
  {
    id: 6, category: "combination", question: "カットとカラーは同じ日にできますか",
    answer: "【テスト用】カットとカラーは同じ日に施術できます。所要時間の目安は約 2 時間半です。髪の状態によっては、同じ日にできない場合があります。",
    keywords: ["同じ日", "同時", "カットとカラー", "一緒"], conditions: "髪の状態による個別判断は担当者が行う",
  },
  {
    id: 7, category: "reservation", question: "予約したいです",
    answer: "【テスト用】この LINE では、予約の受付・確定はしていません。",
    keywords: ["予約", "予約したい", "空き", "空いて"], conditions: "予約の確定・空き状況の回答はしない",
  },
];

export const TEST_MENUS: readonly MenuRow[] = [
  { id: 1, name: "カット", price_yen: 4400, price_note: "税込。シャンプー・ブロー込み", duration_min: 60, conditions: null },
  { id: 2, name: "カラー", price_yen: 6600, price_note: "税込。髪の長さ・量により、この料金より高くなる場合があります", duration_min: 90, conditions: "長さ・量で変動" },
  { id: 3, name: "カット＋カラー", price_yen: 10450, price_note: "税込。髪の長さ・量により、この料金より高くなる場合があります", duration_min: 150, conditions: "長さ・量で変動" },
  { id: 4, name: "パーマ", price_yen: 8800, price_note: "税込。髪の長さ・量により、この料金より高くなる場合があります。髪の状態により施術できない場合があります", duration_min: 120, conditions: "髪の状態により不可の場合あり" },
  { id: 5, name: "トリートメント", price_yen: 3300, price_note: "税込", duration_min: 30, conditions: null },
];

export const cloneFaqs = (): FaqRow[] => TEST_FAQS.map((f) => ({ ...f, keywords: [...f.keywords] }));
export const cloneMenus = (): MenuRow[] => TEST_MENUS.map((m) => ({ ...m }));

/**
 * テスト用データをすべて承認した一覧を作る（料金・所要時間の FAQ は、同じ施術のメニューを requires に入れる。設計書 2-2）。
 */
export async function approveAll(faqs: readonly FaqRow[] = TEST_FAQS, menus: readonly MenuRow[] = TEST_MENUS): Promise<ApprovedEntry[]> {
  const menuHash = new Map<string, string>();
  for (const m of menus) menuHash.set(m.name, await menuContentHash(m));
  const entries: ApprovedEntry[] = [];
  for (const f of faqs) {
    const requires =
      f.question === "カットの料金はいくらですか" && menuHash.has("カット")
        ? [menuHash.get("カット") as string]
        : f.question === "カラーの料金はいくらですか" && menuHash.has("カラー")
          ? [menuHash.get("カラー") as string]
          : f.question === "カットとカラーは同じ日にできますか" && menuHash.has("カット") && menuHash.has("カラー")
            ? [menuHash.get("カット") as string, menuHash.get("カラー") as string] // 所要時間を述べるため（F5-A 問題③）
            : undefined;
    entries.push({ kind: "faq", targetId: f.id, sha256: await faqContentHash(f), approvedOn: "2026-12-19", ...(requires ? { requires } : {}) });
  }
  for (const m of menus) entries.push({ kind: "menu", targetId: m.id, sha256: menuHash.get(m.name) as string, approvedOn: "2026-12-19" });
  return entries;
}
