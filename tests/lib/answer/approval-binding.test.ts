/**
 * F5-A（2026-12-23）で見つかった 3 つの問題の回帰テスト（Bot 側の照合）。
 * ① 承認は種類・対象の ID・ハッシュの組で照合する（FAQ A の承認に FAQ B のハッシュ → A も B も答えない）
 * ② 無関係なメニューの関連付け → 答えない（名前が文にない・金額が一致しない）
 * ③ メニューの料金・所要時間の変更 → 関連する FAQ は古い値で答えない（承認し直しても、文が古ければ答えない）
 * データはすべて架空。
 */
import { describe, expect, it } from "vitest";
import { buildCatalogIndex, durationMinutes, loadApprovals, menuFactsConsistent, needsMenuLink, yenAmounts } from "@/lib/answer/catalog-index";
import { approvalRowsToEntries } from "@/lib/answer/catalog-loader";
import { faqContentHash, menuContentHash } from "@/lib/answer/content-hash";
import type { ApprovalRow, FaqRow, MenuRow } from "@/lib/supabase/rpc";

const faq = (id: number, category: string, question: string, answer: string): FaqRow => ({ id, category, question, answer, keywords: [], conditions: null });
const menu = (id: number, name: string, price_yen: number | null, duration_min: number | null): MenuRow => ({ id, name, price_yen, price_note: null, duration_min, conditions: null });

const HOURS = faq(1, "hours", "【架空】営業時間は？", "【架空】10時から19時です。");
const PARKING = faq(2, "parking", "【架空】駐車場は？", "【架空】近くのコインパーキングをご利用ください。");
const CUT_PRICE = faq(3, "price", "【架空】カットの料金は？", "【架空】カットは4,400円です。");
const COMBO = faq(4, "combination", "【架空】カットと【架空】カラーの時間は？", "【架空】カットと【架空】カラーで約2時間半です。");
const CUT = menu(11, "【架空】カット", 4400, 60);
const TREAT = menu(12, "【架空】トリートメント", 3300, 30);
const COLOR = menu(13, "【架空】カラー", 6600, 90);

type Row = Omit<ApprovalRow, "approved_on">;
async function answerable(faqs: FaqRow[], menus: MenuRow[], rows: Row[]) {
  const index = await buildCatalogIndex(faqs, menus, loadApprovals(approvalRowsToEntries(rows.map((r) => ({ ...r, approved_on: "2026-12-24" })))));
  return {
    faq: Object.fromEntries(index.faqs.map((f) => [f.row.id, f.answerable])),
    menu: Object.fromEntries(index.menus.map((m) => [m.row.id, m.approved])),
  };
}
const faqApproval = async (target: FaqRow, content: FaqRow, requires: MenuRow[] = []): Promise<Row> => ({
  kind: "faq", target_id: target.id, sha256: await faqContentHash(content), requires: await Promise.all(requires.map((m) => menuContentHash(m))),
});
const menuApproval = async (target: MenuRow, content: MenuRow = target): Promise<Row> => ({ kind: "menu", target_id: target.id, sha256: await menuContentHash(content), requires: null });

describe("① 承認は種類・ID・ハッシュの組で照合する", () => {
  it("正しい承認なら答える", async () => {
    const r = await answerable([HOURS, PARKING], [], [await faqApproval(HOURS, HOURS)]);
    expect(r.faq).toEqual({ 1: true, 2: false });
  });
  it("FAQ A の承認に FAQ B のハッシュ → A も B も答えない", async () => {
    const r = await answerable([HOURS, PARKING], [], [await faqApproval(HOURS, PARKING)]);
    expect(r.faq).toEqual({ 1: false, 2: false });
  });
  it("メニュー A の承認にメニュー B のハッシュ → A も B も承認済みにしない", async () => {
    const r = await answerable([], [CUT, TREAT], [await menuApproval(CUT, TREAT)]);
    expect(r.menu).toEqual({ 11: false, 12: false });
  });
  it("関連メニューの承認が別のメニューの ID に付いている → FAQ も答えない", async () => {
    const r = await answerable([CUT_PRICE], [CUT, TREAT], [await menuApproval(TREAT, CUT), await faqApproval(CUT_PRICE, CUT_PRICE, [CUT])]);
    expect(r.faq[3]).toBe(false);
  });
  it("DB の行に target_id がなければ、一覧全体を形式不正として扱う（rpc の検証）", async () => {
    const { RPC_SPECS } = await import("@/lib/supabase/rpc");
    const spec = (RPC_SPECS as Record<string, { parse: (j: unknown) => unknown }>).bot_list_approvals;
    expect(spec.parse([{ kind: "faq", sha256: "a".repeat(64), requires: [], approved_on: "2026-12-24" }])).toBeUndefined();
    expect(spec.parse([{ kind: "faq", target_id: 0, sha256: "a".repeat(64), requires: [], approved_on: "2026-12-24" }])).toBeUndefined();
  });
});

describe("② 無関係なメニューの関連付け", () => {
  it("正しいメニューなら答える", async () => {
    const r = await answerable([CUT_PRICE], [CUT, TREAT], [await menuApproval(CUT), await faqApproval(CUT_PRICE, CUT_PRICE, [CUT])]);
    expect(r.faq[3]).toBe(true);
  });
  it("無関係なメニューだけ → 答えない", async () => {
    const r = await answerable([CUT_PRICE], [CUT, TREAT], [await menuApproval(TREAT), await faqApproval(CUT_PRICE, CUT_PRICE, [TREAT])]);
    expect(r.faq[3]).toBe(false);
  });
  it("正しいメニュー＋無関係なメニュー → 答えない（無関係なメニューの名前が文にない）", async () => {
    const r = await answerable([CUT_PRICE], [CUT, TREAT], [await menuApproval(CUT), await menuApproval(TREAT), await faqApproval(CUT_PRICE, CUT_PRICE, [CUT, TREAT])]);
    expect(r.faq[3]).toBe(false);
  });
  it("名前は文にあるが金額が一致しない → 答えない", () => {
    expect(menuFactsConsistent(CUT_PRICE, [{ ...CUT, price_yen: 4950 }])).toBe(false);
  });
});

describe("③ 料金・所要時間の変更", () => {
  it("料金の変更 → FAQ もメニューも答えない。メニューだけ承認し直しても FAQ は止まったまま", async () => {
    const cut2 = { ...CUT, price_yen: 4950 };
    const approvals = [await menuApproval(CUT), await faqApproval(CUT_PRICE, CUT_PRICE, [CUT])];
    expect((await answerable([CUT_PRICE], [cut2], approvals)).faq[3]).toBe(false);
    const re = await answerable([CUT_PRICE], [cut2], [await menuApproval(cut2), approvals[1]]);
    expect(re).toEqual({ faq: { 3: false }, menu: { 11: true } });
  });
  it("料金の変更後、文を直さずに FAQ を承認し直しても答えない（文の 4,400 円がメニューの 4,950 円と一致しない）", async () => {
    const cut2 = { ...CUT, price_yen: 4950 };
    const r = await answerable([CUT_PRICE], [cut2], [await menuApproval(cut2), await faqApproval(CUT_PRICE, CUT_PRICE, [cut2])]);
    expect(r.faq[3]).toBe(false);
    const fixed = { ...CUT_PRICE, answer: "【架空】カットは4,950円です。" };
    expect((await answerable([fixed], [cut2], [await menuApproval(cut2), await faqApproval(fixed, fixed, [cut2])])).faq[3]).toBe(true);
  });
  it("所要時間：カット 60 分＋カラー 90 分＝2 時間半 → 答える。カラーを 120 分に変更 → 答えない（承認し直しても文が古ければ答えない）", async () => {
    const ok = await answerable([COMBO], [CUT, COLOR], [await menuApproval(CUT), await menuApproval(COLOR), await faqApproval(COMBO, COMBO, [CUT, COLOR])]);
    expect(ok.faq[4]).toBe(true);
    const color2 = { ...COLOR, duration_min: 120 };
    const before = [await menuApproval(CUT), await menuApproval(COLOR), await faqApproval(COMBO, COMBO, [CUT, COLOR])];
    expect((await answerable([COMBO], [CUT, color2], before)).faq[4]).toBe(false);
    const re = [await menuApproval(CUT), await menuApproval(color2), await faqApproval(COMBO, COMBO, [CUT, color2])];
    expect((await answerable([COMBO], [CUT, color2], re)).faq[4]).toBe(false);
  });
  it("所要時間を述べる組み合わせの FAQ は、関連メニューなしでは答えない", async () => {
    expect(needsMenuLink(COMBO)).toBe(true);
    expect((await answerable([COMBO], [CUT, COLOR], [await faqApproval(COMBO, COMBO)])).faq[4]).toBe(false);
  });
});

describe("文中の金額・時間の読み取り", () => {
  it("金額", () => {
    expect(yenAmounts("カット 4,400円、カラー６，６００ 円、合計11000円")).toEqual([4400, 6600, 11000]);
  });
  it("時間", () => {
    expect(durationMinutes("約2時間半、2 時間 30 分、90分、１時間")).toEqual([150, 150, 90, 60]);
  });
  it("関連メニューが必要な FAQ の判定", () => {
    expect(needsMenuLink(HOURS)).toBe(false);
    expect(needsMenuLink({ category: "parking", answer: "徒歩3分です。" })).toBe(false); // 駐車場・営業時間の「分」は対象外
    expect(needsMenuLink({ category: "parking", answer: "1 時間 300 円です。" })).toBe(true); // 金額は分類を問わない
    expect(needsMenuLink({ category: "reservation", answer: "カラーは約90分かかります。" })).toBe(true);
  });
});

describe("F5-B 前の確認：金額・時間の取り違えと、読み取れない表記", () => {
  const ALL = [CUT.name, TREAT.name, COLOR.name, "【架空】カット＋カラー"];
  const price = (answer: string) => faq(9, "price", "【架空】料金は？", answer);
  it("2 つのメニューの金額を入れ替えた文 → 答えない（個々の金額はどちらかのメニューと一致していても）", () => {
    expect(menuFactsConsistent(price("【架空】カットは6,600円、【架空】カラーは4,400円です。"), [CUT, COLOR], ALL)).toBe(false);
  });
  it("2 つ以上のメニューで個別の金額を並べた文 → 正しくても答えない（対応を確かめられない）", () => {
    expect(menuFactsConsistent(price("【架空】カットは4,400円、【架空】カラーは6,600円です。"), [CUT, COLOR], ALL)).toBe(false);
  });
  it("2 つ以上のメニュー：合計 1 つだけなら答える。合計が違えば答えない", () => {
    expect(menuFactsConsistent(price("【架空】カットと【架空】カラーで11,000円です。"), [CUT, COLOR], ALL)).toBe(true);
    expect(menuFactsConsistent(price("【架空】カットと【架空】カラーで10,000円です。"), [CUT, COLOR], ALL)).toBe(false);
  });
  it("1 つのメニュー：別のメニューの料金や合計と一致するだけでは答えない", () => {
    expect(menuFactsConsistent(price("【架空】カットは3,300円です。"), [CUT], ALL)).toBe(false);
    expect(menuFactsConsistent(price("【架空】カットは7,700円です。"), [CUT, TREAT], ALL)).toBe(false); // トリートメントの名前が文にない
  });
  it("金額のある文に、関連付けていないメニューの名前がある → 答えない", () => {
    expect(menuFactsConsistent(price("【架空】カットは4,400円です。【架空】トリートメントもおすすめです。"), [CUT], ALL)).toBe(false);
  });
  it("長い名前のメニュー（カット＋カラー）は、短い名前（カット・カラー）を含んでいても答える", () => {
    const combo = menu(14, "【架空】カット＋カラー", 10450, 150);
    expect(menuFactsConsistent(price("【架空】カット＋カラーは10,450円です。"), [combo], ALL)).toBe(true);
  });
  it("読み取れない表記 → 関連メニューの有無にかかわらず答えない", () => {
    for (const answer of ["【架空】カットは¥4,400です。", "【架空】カットは1万円です。", "【架空】カットは四千四百円です。", "【架空】約1.5時間です。", "【架空】4400yen"]) {
      expect(menuFactsConsistent(price(answer), [CUT], ALL), answer).toBe(false);
    }
    expect(menuFactsConsistent(faq(9, "hours", "【架空】営業は？", "【架空】最長で三時間です。"), [], ALL)).toBe(false);
  });
});
