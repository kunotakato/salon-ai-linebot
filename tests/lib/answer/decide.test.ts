/**
 * ②-D3：承認・照合表・判定（設計書 2-2・4-2〜4-6・8-2〜8-4）。通信しない純粋な処理のテスト。
 */
import { describe, expect, it } from "vitest";
import { APPROVED_CONTENT } from "@/lib/answer/approved-content";
import { type CatalogIndex, buildCatalogIndex, hasAnyApproval, loadApprovals } from "@/lib/answer/catalog-index";
import { faqContentHash, menuContentHash } from "@/lib/answer/content-hash";
import { decideBeforeCatalog, decideWithCatalog } from "@/lib/answer/decide";
import { CLARIFY_HEAD, GREETING_TEXT, STAFF_TEXT } from "@/lib/answer/templates";
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import { TEST_FAQS, TEST_MENUS, approveAll, cloneFaqs, cloneMenus } from "../../answer-fixtures";

const DAY = "2026-12-19";

async function indexOf(faqs: readonly FaqRow[], menus: readonly MenuRow[], entries: readonly unknown[]): Promise<CatalogIndex> {
  return buildCatalogIndex(faqs, menus, loadApprovals(entries));
}
/** 判定の全体（decideBeforeCatalog → need_catalog なら decideWithCatalog） */
function decide(text: string, index: CatalogIndex) {
  const before = decideBeforeCatalog(text);
  return before.kind === "need_catalog" ? decideWithCatalog(text, index) : before;
}
const faq = (id: number, question: string, answer: string, keywords: string[] = []): FaqRow => ({
  id, category: "test", question, answer, keywords, conditions: null,
});
const menu = (id: number, name: string, price_yen: number | null = 1000, duration_min: number | null = 30, price_note: string | null = null): MenuRow => ({
  id, name, price_yen, price_note, duration_min, conditions: null,
});
async function approve(faqs: readonly FaqRow[], menus: readonly MenuRow[] = []) {
  return [
    ...(await Promise.all(faqs.map(async (f) => ({ kind: "faq", sha256: await faqContentHash(f), approvedOn: DAY })))),
    ...(await Promise.all(menus.map(async (m) => ({ kind: "menu", sha256: await menuContentHash(m), approvedOn: DAY })))),
  ];
}

describe("承認済み一覧の読み込み（L-5）", () => {
  it("形式が不正な項目は無視して数える", () => {
    const h = "a".repeat(64);
    const a = loadApprovals([
      { kind: "faq", sha256: h, approvedOn: DAY },
      { kind: "menu", sha256: "b".repeat(64), approvedOn: DAY },
      { kind: "faq", sha256: h.toUpperCase(), approvedOn: DAY }, // 大文字
      { kind: "faq", sha256: "a".repeat(63), approvedOn: DAY },
      { kind: "other", sha256: h, approvedOn: DAY },
      { kind: "faq", sha256: h, approvedOn: "2026/12/19" },
      { kind: "menu", sha256: "d".repeat(64), approvedOn: DAY, requires: [h] }, // メニューに requires
      { kind: "faq", sha256: "c".repeat(64), approvedOn: DAY, requires: ["x"] },
      null,
      "x",
    ]);
    expect(a.faqs.size).toBe(1);
    expect(a.menus.size).toBe(1);
    expect(a.invalidCount).toBe(8);
    expect(hasAnyApproval(a)).toBe(true);
    expect(hasAnyApproval(loadApprovals([]))).toBe(false);
  });
});

describe("承認済み一覧の重複と出荷時の一覧（最終レビュー M-1・L-B）", () => {
  it("同じ kind・sha256 の項目が 2 件以上 → すべて不正として無視（requires なしの項目で上書きされない）", async () => {
    const priceFaq = faq(1, "カットの料金はいくらですか", "カットは 4,400円です。");
    const cut = menu(1, "カット", 4400);
    const sha = await faqContentHash(priceFaq);
    const entries = [
      { kind: "faq", sha256: sha, approvedOn: DAY, requires: [await menuContentHash({ ...cut, price_yen: 4950 })] },
      { kind: "faq", sha256: sha, approvedOn: DAY },
      ...(await approve([], [cut])),
    ];
    const approvals = loadApprovals(entries);
    expect(approvals.faqs.size).toBe(0);
    expect(approvals.invalidCount).toBe(2);
    expect(decide(priceFaq.question, await indexOf([priceFaq], [cut], entries)).kind).toBe("staff");
  });

  it("重複の扱い：kind が違う同じハッシュは両方有効、形式が不正な項目は重複に数えない、メニューどうしの重複は両方無効", () => {
    const h = "e".repeat(64);
    const byKind = loadApprovals([{ kind: "faq", sha256: h, approvedOn: DAY }, { kind: "menu", sha256: h, approvedOn: DAY }]);
    expect([byKind.faqs.size, byKind.menus.size, byKind.invalidCount]).toEqual([1, 1, 0]);
    const withBroken = loadApprovals([{ kind: "faq", sha256: h, approvedOn: DAY }, { kind: "faq", sha256: h, approvedOn: "bad" }]);
    expect([withBroken.faqs.size, withBroken.invalidCount]).toEqual([1, 1]);
    const menus = loadApprovals([{ kind: "menu", sha256: h, approvedOn: DAY }, { kind: "menu", sha256: h, approvedOn: DAY }]);
    expect([menus.menus.size, menus.invalidCount]).toEqual([0, 2]);
  });

  it("出荷時の承認済み一覧は空で、不正な項目を含まない", () => {
    expect(APPROVED_CONTENT).toHaveLength(0);
    expect(loadApprovals(APPROVED_CONTENT).invalidCount).toBe(0);
  });
});

describe("代表 FAQ 7 件（修正・承認済みのテスト用データ。設計書 8-3）", async () => {
  const index = await indexOf(TEST_FAQS, TEST_MENUS, await approveAll());

  it.each(TEST_FAQS.map((f) => [f.question, f.answer]))("%s → answer を一字一句そのまま返す", (q, a) => {
    expect(decide(q, index)).toEqual({ kind: "answer", text: a });
  });

  it.each([
    ["営業時間を教えてください。", 0],
    ["営業時間を 教えてください！", 0],
    ["祝日は　営業していますか？", 1],
    ["ｶｯﾄの料金はいくらですか", 2],
    ["駐車場はありますか??", 4],
  ])("表記の違い %s → 同じ answer", (q, i) => {
    expect(decide(q, index)).toEqual({ kind: "answer", text: TEST_FAQS[i].answer });
  });

  it("漢字とかなの変換はしない（しゅくじつ ≠ 祝日）→ staff（安全側）", () => {
    expect(decide("しゅくじつは営業していますか", index).kind).toBe("staff");
  });

  it("メニュー：9 型すべて。FAQ と重なる 2 文は FAQ を優先する（H-1）", () => {
    let answered = 0;
    for (const m of TEST_MENUS) {
      for (const [i, q] of [
        `${m.name}の料金はいくらですか`, `${m.name}の料金を教えてください`, `${m.name}はいくらですか`,
        `${m.name}の値段はいくらですか`, `${m.name}の値段を教えてください`,
        `${m.name}の所要時間はどのくらいですか`, `${m.name}は何分かかりますか`, `${m.name}の時間はどのくらいですか`,
        `${m.name}はどのくらい時間がかかりますか`,
      ].entries()) {
        const d = decide(q, index);
        expect(d.kind, q).toBe("answer");
        const fromFaq = TEST_FAQS.find((f) => f.question === q);
        if (fromFaq) {
          expect(d.text).toBe(fromFaq.answer);
          continue;
        }
        answered += 1;
        expect(d.text).toBe(
          i < 5
            ? `${m.name}：${m.price_yen?.toLocaleString("en-US")}円（${m.price_note}）`
            : `${m.name}：所要時間 ${m.duration_min}分`,
        );
      }
    }
    expect(answered).toBe(43); // 設計書 9 章：5 件 × 9 型 − FAQ と重なる 2 文
  });

  it("集計：衝突なし・全件承認・個別判断の語を含む登録文は 0", () => {
    expect(index.stats).toEqual({
      faqCount: 7, menuCount: 5, approvedFaqCount: 7, approvedMenuCount: 5,
      collisionCount: 0, paraphraseIgnoredCount: 0, blockedKeyCount: 0,
    });
  });
});

describe("承認（設計書 2-2・8-2）", () => {
  it("一覧が空 → どの FAQ・メニューも answer にならない（staff）", async () => {
    const index = await indexOf(TEST_FAQS, TEST_MENUS, []);
    for (const f of TEST_FAQS) expect(decide(f.question, index)).toEqual({ kind: "staff", text: STAFF_TEXT });
    expect(decide("パーマの料金はいくらですか", index).kind).toBe("staff");
  });

  it("承認後に answer を書き換えた FAQ → staff（第 5 版の印の問題）", async () => {
    const entries = await approveAll();
    const faqs = cloneFaqs();
    faqs[4].answer += "（変更）";
    expect(decide(faqs[4].question, await indexOf(faqs, TEST_MENUS, entries)).kind).toBe("staff");
  });

  it("承認後に言い換えを追加した FAQ → staff。目印のない keywords の追加なら answer のまま", async () => {
    const entries = await approveAll();
    const withQ = cloneFaqs();
    withQ[4].keywords.push("Q:車で行けますか");
    expect(decide(withQ[4].question, await indexOf(withQ, TEST_MENUS, entries)).kind).toBe("staff");
    const withWord = cloneFaqs();
    withWord[4].keywords.push("車庫");
    expect(decide(withWord[4].question, await indexOf(withWord, TEST_MENUS, entries)).kind).toBe("answer");
  });

  it("承認済みの言い換え Q: に完全一致 → answer", async () => {
    const f = faq(1, "駐車場はありますか", "あります。", ["Ｑ：車で行けますか"]);
    const index = await indexOf([f], [], await approve([f]));
    expect(decide("車で 行けますか？", index)).toEqual({ kind: "answer", text: "あります。" });
    expect(decide("くるまで行けますか", index).kind).toBe("staff"); // 漢字とかなの変換はしない
    expect(decide("車で行けますか。駐車場は", index).kind).toBe("staff");
  });

  it("FAQ の承認をメニューに使えない（kind が違う）", async () => {
    const m = menu(1, "カット");
    const index = await indexOf([], [m], [{ kind: "faq", sha256: await menuContentHash(m), approvedOn: DAY }]);
    expect(decide("カットの料金はいくらですか", index).kind).toBe("staff");
  });

  it("answer が空白だけ・5,000 文字を超える FAQ は答えない。5,000 文字ちょうどは答える", async () => {
    const blank = faq(1, "質問A", " ");
    const long = faq(2, "質問B", "あ".repeat(5001));
    const max = faq(3, "質問C", "あ".repeat(5000));
    const index = await indexOf([blank, long, max], [], await approve([blank, long, max]));
    expect(decide("質問A", index).kind).toBe("staff");
    expect(decide("質問B", index).kind).toBe("staff");
    expect(decide("質問C", index)).toEqual({ kind: "answer", text: max.answer });
  });

  it("5,000 の上限は UTF-16 の単位で数える（絵文字 2,500 個 = 5,000 は答える、2,501 個は答えない。最終レビュー L-C）", async () => {
    const ok = faq(1, "質問D", "😊".repeat(2500));
    const ng = faq(2, "質問E", "😊".repeat(2501));
    const index = await indexOf([ok, ng], [], await approve([ok, ng]));
    expect(decide("質問D", index).kind).toBe("answer");
    expect(decide("質問E", index).kind).toBe("staff");
  });
});

describe("requires（料金の食い違い。設計書 2-2・8-5）", () => {
  const priceFaq = faq(1, "カットの料金はいくらですか", "カットは 4,400円です。");
  const cut = menu(1, "カット", 4400);
  async function withRequires(menus: MenuRow[], approvedMenus: MenuRow[] = [cut]) {
    const entries = [
      { kind: "faq", sha256: await faqContentHash(priceFaq), approvedOn: DAY, requires: [await menuContentHash(cut)] },
      ...(await approve([], approvedMenus)),
    ];
    return decide(priceFaq.question, await indexOf([priceFaq], menus, entries));
  }

  it("条件をすべて満たす → answer", async () => {
    expect(await withRequires([cut])).toEqual({ kind: "answer", text: priceFaq.answer });
  });
  it("メニューの料金を変更（同じ行の更新）→ staff", async () => {
    expect((await withRequires([{ ...cut, price_yen: 4950 }])).kind).toBe("staff");
  });
  it("メニューの無効化・削除（取得結果にない）→ staff", async () => {
    expect((await withRequires([])).kind).toBe("staff");
  });
  it("requires のメニューが承認されていない → staff", async () => {
    expect((await withRequires([cut], [])).kind).toBe("staff");
  });
  it("古い行を残したまま、同じ名前の新しい行を追加 → staff（M-1）", async () => {
    expect((await withRequires([cut, menu(2, "カット", 4950)])).kind).toBe("staff");
    expect((await withRequires([cut, menu(2, " かっと ", 4950)])).kind).toBe("staff"); // N(name) が同じ
  });
  it("【既知の制限】別の名前で新しい行を追加した場合は、古い行が条件を満たし続け、FAQ が答える（承認の手順で防ぐ）", async () => {
    expect((await withRequires([cut, menu(2, "カット（新料金）", 4950)])).kind).toBe("answer");
  });
});

describe("FAQ の優先と【…】（H-1・H-2）", () => {
  it("FAQ3 が未承認なら、メニューの答えに切り替えず staff", async () => {
    const sha3 = await faqContentHash(TEST_FAQS[2]);
    const index = await indexOf(TEST_FAQS, TEST_MENUS, (await approveAll()).filter((e) => e.sha256 !== sha3));
    expect(decide("カットの料金はいくらですか", index)).toEqual({ kind: "staff", text: STAFF_TEXT });
    expect(decide("カットの値段はいくらですか", index).kind).toBe("answer"); // FAQ に一致しない型はメニュー
  });

  it("【新規限定】カットだけがある場合：「カットの料金はいくらですか」→ staff、名前どおりなら answer", async () => {
    const limited = menu(1, "【新規限定】カット", 3300);
    const index = await indexOf([], [limited], await approve([], [limited]));
    expect(decide("カットの料金はいくらですか", index).kind).toBe("staff");
    expect(decide("【新規限定】カットの料金はいくらですか", index)).toEqual({ kind: "answer", text: "【新規限定】カット：3,300円" });
  });
});

describe("衝突と絞り込み（設計書 4-5・L-1・L-2）", () => {
  const a = faq(1, "シャンプーの料金はいくらですか", "Aの回答", ["Q:シャンプーはありますか"]);
  const b = faq(2, "シャンプーだけできますか", "Bの回答", ["Q:シャンプーはありますか"]);
  const c = faq(3, "シャンプーの種類は選べますか", "Cの回答", ["Q:シャンプーはありますか"]);

  it("条件をすべて満たす衝突 → clarify（DB の並び順）。候補の question を送り直すと answer", async () => {
    const faqs = [b, a, c];
    const index = await indexOf(faqs, [], await approve(faqs));
    const d = decide("シャンプーはありますか", index);
    expect(d).toEqual({
      kind: "clarify",
      text: `${CLARIFY_HEAD}\n・シャンプーだけできますか\n・シャンプーの料金はいくらですか\n・シャンプーの種類は選べますか`,
    });
    for (const f of faqs) expect(decide(f.question, index)).toEqual({ kind: "answer", text: f.answer });
    expect(index.stats.collisionCount).toBe(1);
  });

  it("候補に未承認を含む → staff", async () => {
    const index = await indexOf([a, b], [], await approve([a]));
    expect(decide("シャンプーはありますか", index).kind).toBe("staff");
  });

  it("候補の requires を満たさない → staff（L-1：2-2 の答えてよい条件のすべて）", async () => {
    const cut = menu(1, "カット");
    const entries = [
      { kind: "faq", sha256: await faqContentHash(a), approvedOn: DAY, requires: [await menuContentHash(cut)] },
      ...(await approve([b])),
    ];
    const index = await indexOf([a, b], [], entries); // カットのメニューを取得していない
    expect(decide("シャンプーはありますか", index).kind).toBe("staff");
  });

  it("送り直しても衝突する（question が別の FAQ の言い換えと同じ）→ staff", async () => {
    const b2 = faq(2, "シャンプーだけできますか", "Bの回答", ["Q:シャンプーはありますか", "Q:シャンプーの料金はいくらですか"]);
    const index = await indexOf([a, b2], [], await approve([a, b2]));
    expect(decide("シャンプーはありますか", index).kind).toBe("staff");
    expect(decide(a.question, index).kind).toBe("staff");
  });

  it("4 件以上 → staff", async () => {
    const d = faq(4, "シャンプーの時間は", "Dの回答", ["Q:シャンプーはありますか"]);
    const faqs = [a, b, c, d];
    expect(decide("シャンプーはありますか", await indexOf(faqs, [], await approve(faqs))).kind).toBe("staff");
  });

  it("候補の question があいさつ・個別判断の語を含む・空になる → staff", async () => {
    for (const q of ["こんにちは", "シャンプーでかぶれますか", "？？"]) {
      const x = faq(9, q, "Xの回答", ["Q:シャンプーはありますか"]);
      const index = await indexOf([a, x], [], await approve([a, x]));
      expect(decide("シャンプーはありますか", index).kind, q).toBe("staff");
    }
  });

  it("候補の question が 200 文字を超える → staff", async () => {
    const x = faq(9, "あ".repeat(201), "Xの回答", ["Q:シャンプーはありますか"]);
    const index = await indexOf([a, x], [], await approve([a, x]));
    expect(decide("シャンプーはありますか", index).kind).toBe("staff");
  });

  it("同じ FAQ に何度当たっても 1 件と数える", async () => {
    const x = faq(1, "駐車場はありますか", "あります。", ["Q:駐車場はありますか", "Ｑ：駐車場はありますか？"]);
    const index = await indexOf([x], [], await approve([x]));
    expect(decide(x.question, index)).toEqual({ kind: "answer", text: "あります。" });
    expect(index.stats.collisionCount).toBe(0);
  });

  it("メニューどうしの衝突（正規化で同じ名前）→ staff", async () => {
    const m1 = menu(1, "カット");
    const m2 = menu(2, "かっと");
    const index = await indexOf([], [m1, m2], await approve([], [m1, m2]));
    expect(decide("カットの料金はいくらですか", index).kind).toBe("staff");
    expect(index.stats.collisionCount).toBe(9);
  });
});

describe("メニューの値（設計書 4-3）", () => {
  it("price_yen・duration_min が null → staff。price_note が null → 括弧なし", async () => {
    const m = menu(1, "ヘッドスパ", null, null);
    const n = menu(2, "眉カット", 1100, 15, null);
    const index = await indexOf([], [m, n], await approve([], [m, n]));
    expect(decide("ヘッドスパの料金はいくらですか", index).kind).toBe("staff");
    expect(decide("ヘッドスパは何分かかりますか", index).kind).toBe("staff");
    expect(decide("眉カットはいくらですか", index)).toEqual({ kind: "answer", text: "眉カット：1,100円" });
  });

  it("空白だけの名前は照合表に入れない", async () => {
    const m = menu(1, " ");
    const index = await indexOf([], [m], await approve([], [m]));
    expect(index.menuKeys.size).toBe(0);
    expect(decide("の料金はいくらですか", index).kind).toBe("staff");
  });

  it("一覧が 0 件 → staff（失敗ではない）", async () => {
    const index = await indexOf([], [], await approveAll());
    expect(decide("駐車場はありますか", index)).toEqual({ kind: "staff", text: STAFF_TEXT });
  });
});

describe("一覧が要らない判定（decideBeforeCatalog）", () => {
  it("200 文字ちょうどは照合へ、201 文字は staff（コードポイントで数える）", () => {
    expect(decideBeforeCatalog("あ".repeat(200)).kind).toBe("need_catalog");
    expect(decideBeforeCatalog("あ".repeat(201)).kind).toBe("staff");
    expect(decideBeforeCatalog("😊".repeat(200)).kind).toBe("need_catalog");
    expect(decideBeforeCatalog("😊".repeat(201)).kind).toBe("staff");
  });

  it("空・記号だけ → staff。あいさつ → greeting", () => {
    expect(decideBeforeCatalog("？！").kind).toBe("staff");
    expect(decideBeforeCatalog("")).toEqual({ kind: "staff", text: STAFF_TEXT });
    expect(decideBeforeCatalog("ありがとうございます！")).toEqual({ kind: "greeting", text: GREETING_TEXT });
  });

  it("登録された文と完全に一致しても、個別判断の語を含めば staff（一覧を使わない）", async () => {
    const f = faq(1, "パッチテストはできますか", "できます。");
    const index = await indexOf([f], [], await approve([f]));
    expect(decideBeforeCatalog(f.question).kind).toBe("staff");
    expect(index.stats.blockedKeyCount).toBe(1);
  });
});

describe("回帰：以前の版で誤回答になった例（すべて answer にならない。設計書 8-4）", async () => {
  const index = await indexOf(TEST_FAQS, TEST_MENUS, await approveAll());
  it.each([
    "トリートメントはいくら？", "パーマの値段は？", "カラーの値段はいくら", "カットとカラーの料金は？",
    "ストレートパーマの料金", "デジタルパーマいくら", "インナーカラー", "前髪カット", "メンズカット",
    "ストレートの料金", "予約を取り消したい", "予約を変更したい", "予約したい。あと駐車場は？",
    "カットの料金とWi-Fiありますか", "ありがとう変更", "よろしく料金", "こどものカットの料金はいくらですか",
    "くすりを飲んでいますが、カットの料金は？", "にんしん中ですがカラーの料金は", "はい、駐車場はありますか",
    "カットの料金、いくらですか", "アレルギーがあるので予約したい", "予約じゃなくて料金を知りたい",
    "駐車場はいらない、料金だけ", "こんにちは。駐車場はありますか", "予約をキャンセルしたいです",
    "ロングのカラーの料金はいくらですか",
  ])("%s → answer にならない", (q) => {
    expect(decide(q, index).kind).not.toBe("answer");
  });

  it("【新規限定】カットだけがあり FAQ3 がないとき、「カットの料金はいくらですか」→ staff", async () => {
    const faqs = TEST_FAQS.filter((f) => f.id !== 3);
    const menus = [menu(9, "【新規限定】カット", 2200)];
    const idx = await indexOf(faqs, menus, await approveAll(faqs, menus));
    expect(decide("カットの料金はいくらですか", idx).kind).toBe("staff");
  });
});

describe("推測しないこと", () => {
  it("answer 以外の返信文は、固定の文言と登録された値だけでできている", async () => {
    const menus = cloneMenus();
    const index = await indexOf(TEST_FAQS, menus, await approveAll(TEST_FAQS, menus));
    for (const q of ["パーマの料金はいくらですか", "トリートメントは何分かかりますか"]) {
      const d = decide(q, index);
      const m = menus.find((x) => q.startsWith(x.name)) as MenuRow;
      expect(d.text.startsWith(`${m.name}：`)).toBe(true);
      expect(d.text).not.toMatch(/税別|目安|約/);
    }
  });
});
