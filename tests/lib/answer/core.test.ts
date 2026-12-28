/**
 * ②-D3：正規化・言い換え・ハッシュ・メニューの文・固定の一覧と案内文（設計書 8-1・8-2・5 章）
 */
import { describe, expect, it } from "vitest";
import {
  codePointLength,
  faqCanonical,
  faqContentHash,
  menuCanonical,
  menuContentHash,
  menuDurationText,
  menuPriceText,
  menuQuestions,
  normalizeText,
  parseParaphrases,
} from "@/lib/answer/core.mjs";
import { GREETINGS, SENSITIVE_TERMS, containsSensitive, isGreeting } from "@/lib/answer/rules";
import { CLARIFY_HEAD, GREETING_TEXT, STAFF_TEXT, UNAVAILABLE_TEXT, clarifyText } from "@/lib/answer/templates";

const N = normalizeText;

describe("正規化 N(s)（設計書 4-1）", () => {
  it.each([
    ["駐車場はありますか？", "駐車場はありますか"],
    ["駐車場は ありますか", "駐車場はありますか"],
    ["駐車場は　ありますか\n", "駐車場はありますか"],
    ["駐車場はありますか??!!。。〜~", "駐車場はありますか"],
    ["駐車​場‍は⁠あり﻿ますか", "駐車場はありますか"],
    ["ｶｯﾄの料金はいくらですか", "カットの料金はいくらですか"],
    ["かっとの料金はいくらですか", "カットの料金はいくらですか"],
  ])("表記の違い %j → 同じ", (a, b) => {
    expect(N(a)).toBe(N(b));
  });

  it("全角英数字・大文字は NFKC と小文字化で揃う。全角・半角の読点は「、」になる", () => {
    expect(N("ＷｉＦｉ")).toBe("wifi");
    expect(N("はい，駐車場")).toBe(N("はい、駐車場"));
    expect(N("はい,駐車場")).toBe(N("はい、駐車場"));
  });

  it("否定・限定・文中の ?・。・絵文字・【…】・「－」は残る（一致しない方に倒れる）", () => {
    expect(N("駐車場はありませんか")).not.toBe(N("駐車場はありますか"));
    expect(N("駐車場はありますか？カットの料金は？")).toContain("?");
    expect(N("予約したい。駐車場")).toContain("。");
    expect(N("駐車場はありますか😊")).not.toBe(N("駐車場はありますか"));
    expect(N("【新規限定】カット")).toBe("【新規限定】カット");
    expect(N("カット－カラー")).not.toBe(N("カットーカラー"));
  });

  it("ゼロ幅以外の見えない文字（ソフトハイフン・方向制御）は除かない", () => {
    expect(N("駐車­場")).not.toBe(N("駐車場"));
    expect(N("駐車‎場")).not.toBe(N("駐車場"));
  });

  it("記号・空白だけは空になる", () => {
    expect(N(" ？！。 ")).toBe("");
    expect(N("​")).toBe("");
  });

  it("文字数はコードポイントで数える（サロゲートペアは 1 文字）", () => {
    expect(codePointLength("😊".repeat(3))).toBe(3);
    expect("😊".repeat(3).length).toBe(6);
  });
});

describe("言い換え Q: の規則（設計書 2-3）", () => {
  it("Q:・Ｑ：・先頭の空白は有効。q:・Q : は言い換えではない（数えない）", () => {
    const r = parseParaphrases(["Q:車で行けますか", "Ｑ：駐車場ある？", "  Q:駐車できますか", "q:小文字", "Q :空白", "目印なし"]);
    expect(r.valid.map((p) => p.raw)).toEqual(["Q:車で行けますか", "Ｑ：駐車場ある？", "  Q:駐車できますか"]);
    expect(r.valid.map((p) => p.key)).toEqual([N("車で行けますか"), N("駐車場ある"), N("駐車できますか")]);
    expect(r.ignored).toBe(0);
  });

  it("後ろが空・正規化すると空・201 文字は無効として数える。200 文字は有効。null は無視する", () => {
    const r = parseParaphrases(["Q:", "Q:？？", `Q:${"あ".repeat(201)}`, `Q:${"あ".repeat(200)}`, null, 1]);
    expect(r.valid).toHaveLength(1);
    expect(r.ignored).toBe(3);
  });

  it("文字数は NFKC の後で数える（NFKC で 1 文字が 2 文字になる ㍻ を含む境界）", () => {
    // "㍻" は NFKC で "平成"（2 文字）になる
    expect(parseParaphrases([`Q:${"あ".repeat(199)}㍻`]).ignored).toBe(1); // 201 文字
    expect(parseParaphrases([`Q:${"あ".repeat(198)}㍻`]).valid).toHaveLength(1); // 200 文字
    expect(parseParaphrases([`Q:${"😊".repeat(200)}`]).valid).toHaveLength(1);
    expect(parseParaphrases([`Q:${"😊".repeat(201)}`]).ignored).toBe(1);
  });
});

describe("ハッシュ（設計書 2-2・8-2）", () => {
  const faq = {
    category: "parking",
    question: "駐車場はありますか",
    answer: "【テスト用】店舗前に 2 台分あります。",
    keywords: ["駐車場", "Ｑ：駐車場ある？", "Q:車で行けますか", "q:無効"],
    conditions: null,
  };
  const menu = { name: "カット", price_yen: 4400, price_note: "税込", duration_min: 60, conditions: null };

  it("正規形が固定の文字列になる（言い換えは登録どおりの文字列を既定の sort で並べる）", () => {
    expect(faqCanonical(faq)).toBe(
      '{"v":1,"kind":"faq","category":"parking","question":"駐車場はありますか","answer":"【テスト用】店舗前に 2 台分あります。","conditions":null,"paraphrases":["Q:車で行けますか","Ｑ：駐車場ある？"]}',
    );
    expect(menuCanonical(menu)).toBe('{"v":1,"kind":"menu","name":"カット","price_yen":4400,"price_note":"税込","duration_min":60,"conditions":null}');
  });

  it("固定値：決まった入力に対して決まったハッシュになる（期待値は本体を使わずに計算した値）", async () => {
    expect(await faqContentHash(faq)).toBe("4485978e3cd6462128d4b9a265e78b989724478a5838354a5b6bd4ea88397651");
    expect(await menuContentHash(menu)).toBe("91de1719f83edbde62cf97216e921968a6505770d08f55ccd09658f9905c8ae5");
  });

  it("id・目印のない keywords・言い換えの並び順だけが違う → 同じハッシュ", async () => {
    const base = await faqContentHash(faq);
    expect(await faqContentHash({ ...faq, id: 99, sort_order: 5 } as typeof faq)).toBe(base);
    expect(await faqContentHash({ ...faq, keywords: ["Q:車で行けますか", "別の語", "Ｑ：駐車場ある？"] })).toBe(base);
    expect(await menuContentHash({ ...menu, id: 3 } as typeof menu)).toBe(await menuContentHash(menu));
  });

  it("内容が 1 文字でも違う → 違うハッシュ", async () => {
    const base = await faqContentHash(faq);
    for (const changed of [
      { ...faq, answer: faq.answer + " " },
      { ...faq, question: "駐車場はありますか。" },
      { ...faq, category: "hours" },
      { ...faq, conditions: "" },
      { ...faq, keywords: [...faq.keywords, "Q:追加"] },
      { ...faq, keywords: ["駐車場", "Ｑ：駐車場ある?", "Q:車で行けますか"] },
    ]) {
      expect(await faqContentHash(changed)).not.toBe(base);
    }
    const m = await menuContentHash(menu);
    for (const changed of [
      { ...menu, price_yen: 4401 },
      { ...menu, price_note: null },
      { ...menu, duration_min: null },
      { ...menu, name: "カット " },
      { ...menu, conditions: "x" },
    ]) {
      expect(await menuContentHash(changed)).not.toBe(m);
    }
  });
});

describe("メニューの質問の型と回答の文（設計書 4-3）", () => {
  it("型は料金 5・時間 4 の 9 種類。名前は登録どおり（【…】も含む）", () => {
    const q = menuQuestions("【新規限定】カット");
    expect(q.price).toHaveLength(5);
    expect(q.duration).toHaveLength(4);
    expect(q.price[0]).toBe("【新規限定】カットの料金はいくらですか");
  });

  it("料金：3 桁区切り・price_note は括弧。null なら括弧なし・price_yen が null なら答えない。税込などを付けない", () => {
    const row = { name: "カット＋カラー", price_yen: 10450, price_note: "税込", duration_min: 150, conditions: null };
    expect(menuPriceText(row)).toBe("カット＋カラー：10,450円（税込）");
    expect(menuPriceText({ ...row, price_note: null })).toBe("カット＋カラー：10,450円");
    expect(menuPriceText({ ...row, price_yen: 1000000 })).toBe("カット＋カラー：1,000,000円（税込）");
    expect(menuPriceText({ ...row, price_yen: 0, price_note: null })).toBe("カット＋カラー：0円");
    expect(menuPriceText({ ...row, price_yen: null })).toBeNull();
  });

  it("時間：所要時間 n分。null なら答えない", () => {
    const row = { name: "パーマ", price_yen: 8800, price_note: null, duration_min: 120, conditions: null };
    expect(menuDurationText(row)).toBe("パーマ：所要時間 120分");
    expect(menuDurationText({ ...row, duration_min: null })).toBeNull();
  });
});

describe("個別判断の語・あいさつ（設計書 4-4・4-7）", () => {
  it("8 分類すべてがあり、語は正規化してから部分一致で照合する（漢字・ひらがな・カタカナの違いを吸収）", () => {
    expect(Object.keys(SENSITIVE_TERMS)).toHaveLength(8);
    for (const terms of Object.values(SENSITIVE_TERMS)) {
      for (const t of terms) expect(containsSensitive(N(`カットの料金${t}はいくらですか`)), t).toBe(true);
    }
    expect(containsSensitive(N("ニンシン中です"))).toBe(true);
    expect(containsSensitive(N("駐車場はありますか"))).toBe(false);
  });

  it("あいさつは完全一致だけ", () => {
    for (const g of GREETINGS) expect(isGreeting(N(`${g}！`)), g).toBe(true);
    expect(isGreeting(N("ありがとう変更"))).toBe(false);
    expect(isGreeting(N("こんにちは。駐車場はありますか"))).toBe(false);
  });
});

describe("固定の案内文（設計書 5 章）", () => {
  it("承認どおりの文面で、連絡・通知を約束しない", () => {
    expect(STAFF_TEXT).toBe("恐れ入りますが、こちらの内容はスタッフへのご確認をお願いいたします。");
    expect(UNAVAILABLE_TEXT).toBe("ただいま自動案内をご利用いただけません。お手数ですが、時間をおいて再度お問い合わせください。");
    expect(GREETING_TEXT).toBe("メッセージありがとうございます。");
    for (const t of [STAFF_TEXT, UNAVAILABLE_TEXT, GREETING_TEXT, CLARIFY_HEAD]) {
      expect(t).not.toMatch(/連絡|通知|折り返し|予約を確定/);
    }
  });

  it("絞り込みは見出し＋「・question」の行", () => {
    expect(clarifyText(["A", "B"])).toBe("どちらの内容についてお知りになりたいですか？\n・A\n・B");
  });
});
