/**
 * STEP3-③：AI に送る前後の判定（設計書 3〜5 章）。通信なし。データはすべて架空。
 */
import { beforeEach, describe, expect, it } from "vitest";
import { AI_MAX_CANDIDATES, AI_MAX_INPUT_CHARS, aiCandidates, aiGate, validateAiChoice } from "@/lib/answer/ai-gate";
import { AI_RESULTS, hasNoMatch } from "@/lib/answer/decide-ai";
import { type CatalogIndex, buildCatalogIndex, loadApprovals } from "@/lib/answer/catalog-index";
import { sanitizeLogFields } from "@/lib/logger";
import { TEST_FAQS, TEST_MENUS, approveAll, cloneFaqs } from "../../answer-fixtures";

let index: CatalogIndex;
beforeEach(async () => {
  index = await buildCatalogIndex(TEST_FAQS, TEST_MENUS, loadApprovals(await approveAll()));
});

const faqIdx = (id: number) => index.faqs.findIndex((f) => f.row.id === id);

describe("aiGate：AI に送ってよい文か", () => {
  it.each([
    "車を停める場所はありますか",
    "何時から開いていますか",
    "髪を切るといくらかかりますか",
  ])("送ってよい：%s", (text) => {
    expect(aiGate(text)).toEqual({ ok: true });
  });

  it.each([
    ["予約", "予約の空きはありますか"],
    ["空き状況", "あいてる時間はありますか"],
    ["日付", "明日は何時まで開いていますか"],
    ["キャンセル（既存の個別判断の語）", "キャンセルしたいです"],
    ["健康", "健康のために気をつけることは"],
    ["アレルギー", "アレルギーがあっても大丈夫"],
    ["妊娠", "にんしん中でも行けますか"],
    ["指名", "担当の人を選べますか"],
  ])("対象外の話題（%s）は送らない", (_label, text) => {
    expect(aiGate(text)).toEqual({ ok: false, reason: "excluded" });
  });

  it.each([
    ["電話番号（ハイフン）", "090-1234-5678 に連絡ください"],
    ["電話番号（全角・空白）", "０９０ １２３４ ５６７８"],
    ["郵便番号", "〒100-0001 の近くですか"],
    ["7 桁の数字", "会員 1234567 です"],
    ["メール", "test@example.com"],
    ["URL", "https://example.com を見ました"],
    ["名乗り", "山田と申します、駐車場は"],
    ["住所", "住所を伝えます"],
  ])("個人情報のおそれ（%s）は送らない", (_label, text) => {
    expect(aiGate(text)).toEqual({ ok: false, reason: "possible_pii" });
  });

  it("料金などの短い数字は個人情報として扱わない（6 桁まで）", () => {
    expect(aiGate("4400円のコースはありますか")).toEqual({ ok: true });
  });

  it(`${AI_MAX_INPUT_CHARS} 文字を超える文は送らない`, () => {
    expect(aiGate("あ".repeat(AI_MAX_INPUT_CHARS + 1))).toEqual({ ok: false, reason: "too_long" });
    expect(aiGate("駐車場".padEnd(AI_MAX_INPUT_CHARS, "は"))).toEqual({ ok: true });
  });
});

describe("aiCandidates：候補の絞り込み", () => {
  it("登録キーワードを含む FAQ だけが候補（取得した順）", () => {
    expect(aiCandidates("車を停める場所はありますか", index)).toEqual({ ok: true, indices: [faqIdx(5)] });
  });

  it("キーワードに当たらなければ候補なし", () => {
    expect(aiCandidates("おすすめのシャンプーは", index)).toEqual({ ok: false, reason: "no_candidates" });
  });

  it("予約の FAQ は候補にしない（登録文が対象外の話題）", () => {
    const r = aiCandidates("空いて", index); // aiGate で止まる文だが、候補の側でも除くことを確かめる
    expect(r.ok ? r.indices : []).not.toContain(faqIdx(7));
  });

  it("未承認・条件を満たさない FAQ は候補にしない", async () => {
    const faqs = cloneFaqs();
    faqs[4] = { ...faqs[4], answer: `${faqs[4].answer}（変更）` }; // 承認後に内容が変わった
    const changed = await buildCatalogIndex(faqs, TEST_MENUS, loadApprovals(await approveAll()));
    expect(aiCandidates("車を停める場所はありますか", changed)).toEqual({ ok: false, reason: "no_candidates" });
  });

  it(`候補が ${AI_MAX_CANDIDATES} 件を超える場合は送らない`, async () => {
    const faqs = cloneFaqs().map((f) => ({ ...f, keywords: [...f.keywords, "共通語"] }));
    const wide = await buildCatalogIndex(faqs, TEST_MENUS, loadApprovals(await approveAll(faqs)));
    expect(aiCandidates("共通語について", wide)).toEqual({ ok: false, reason: "too_many_candidates" });
  });

  it("1 文字のキーワード・言い換え（Q:）は使わない", async () => {
    const faqs = cloneFaqs();
    faqs[4] = { ...faqs[4], keywords: ["車", "Q:車はどこに"] };
    const idx = await buildCatalogIndex(faqs, TEST_MENUS, loadApprovals(await approveAll(faqs)));
    expect(aiCandidates("車で行きます", idx)).toEqual({ ok: false, reason: "no_candidates" });
  });
});

describe("validateAiChoice：選ばれた ID の検証", () => {
  it("候補の中の答えてよい FAQ → 合格", () => {
    expect(validateAiChoice(5, [faqIdx(5)], index)).toEqual({ ok: true, faqIndex: faqIdx(5) });
  });

  it("候補にない ID・存在しない ID → invalid_id", () => {
    expect(validateAiChoice(1, [faqIdx(5)], index)).toEqual({ ok: false, reason: "invalid_id" });
    expect(validateAiChoice(999, [faqIdx(5)], index)).toEqual({ ok: false, reason: "invalid_id" });
  });

  it("候補でも、対象外の話題の FAQ → condition_failed", () => {
    expect(validateAiChoice(7, [faqIdx(7)], index)).toEqual({ ok: false, reason: "condition_failed" });
  });
});

describe("hasNoMatch と ログの値", () => {
  it("完全一致する文（FAQ・メニュー）は AI の対象にしない", () => {
    expect(hasNoMatch(TEST_FAQS[0].question, index)).toBe(false);
    expect(hasNoMatch("カットはいくらですか", index)).toBe(false);
    expect(hasNoMatch("車を停める場所はありますか", index)).toBe(true);
  });

  it("AI_RESULTS の値はすべてログに出せる（logger の一覧と一致）", () => {
    for (const aiResult of AI_RESULTS) {
      expect(sanitizeLogFields({ event: "reply.succeeded", aiResult })).toEqual({ event: "reply.succeeded", aiResult });
    }
    expect(sanitizeLogFields({ event: "reply.succeeded", aiResult: "自由な文" as never })).toEqual({ event: "reply.succeeded", droppedFields: 1 });
  });
});
