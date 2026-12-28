/**
 * ②-D3：承認の作業用スクリプト scripts/content-hash.mjs（設計書 2-2・15-1 L-4）。
 * - 本体（照合表が使うハッシュ）と、同じ入力の集合で同じハッシュを出すこと。
 * - 入力の項目を検証し、顧客に送られる文面・照合する質問の文を表示すること。
 * - 実際にコマンドとして動かす（標準入力 → 標準出力。通信・DB・秘密ファイルは使わない）。
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildCatalogIndex, loadApprovals, needsMenuLink } from "@/lib/answer/catalog-index";
import { faqContentHash, menuContentHash } from "@/lib/answer/content-hash";
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import { describeContent } from "../../scripts/content-hash.mjs";
import { TEST_FAQS, TEST_MENUS } from "../answer-fixtures";

const SCRIPT = fileURLToPath(new URL("../../scripts/content-hash.mjs", import.meta.url));

/** 言い換えの規則の境界を含む FAQ の集合（全角の Ｑ：、先頭の空白、NFKC で長さが変わる文字、無効な言い換え、並べ替え） */
const FAQ_CASES: FaqRow[] = [
  ...TEST_FAQS,
  {
    id: 101, category: "parking", question: "駐車場はありますか", answer: "a",
    keywords: ["Ｑ：駐車場ある？", "  Q:車で行けますか", "Q:", "Q:？？", "q:小文字", "目印なし", `Q:${"あ".repeat(198)}㍻`, `Q:${"あ".repeat(199)}㍻`],
    conditions: null,
  },
  { id: 102, category: "x", question: "q", answer: "b", keywords: ["Q:ん", "Q:あ", "Q:ア", "Q:😊", "Q:Ａ"], conditions: "条件" },
  { id: 103, category: "x", question: "q", answer: "b\n改行　全角空白", keywords: [], conditions: "" },
];
const MENU_CASES: MenuRow[] = [
  ...TEST_MENUS,
  { id: 201, name: "【新規限定】カット", price_yen: null, price_note: null, duration_min: null, conditions: null },
  { id: 202, name: " ", price_yen: 0, price_note: "", duration_min: 0, conditions: "" },
];

const strip = <T extends { id: number }>(row: T) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "id"));

function runScript(stdin: string) {
  return spawnSync(process.execPath, [SCRIPT], { input: stdin, encoding: "utf8", timeout: 10_000, env: {} as NodeJS.ProcessEnv }); // 環境変数を渡さない
}

describe("作業用スクリプトと本体の一致", () => {
  it("同じ入力の集合で、スクリプトと本体のハッシュが一致し、本体の照合表でも承認済みになる", async () => {
    for (const row of FAQ_CASES) {
      const info = await describeContent({ kind: "faq", row: strip(row) });
      expect(info.sha256).toBe(await faqContentHash(row));
      const approvals = loadApprovals([{ kind: "faq", sha256: info.sha256, approvedOn: "2026-12-19" }]);
      const index = await buildCatalogIndex([row], [], approvals);
      // 【期待値の変更 STEP3-④】料金を述べる FAQ は、関連メニュー（requires）のない承認では答えない
      expect(index.faqs[0].answerable, row.question).toBe(row.answer.trim() !== "" && !needsMenuLink(row));
    }
    for (const row of MENU_CASES) {
      const info = await describeContent({ kind: "menu", row });
      expect(info.sha256).toBe(await menuContentHash(row));
      const index = await buildCatalogIndex([], [row], loadApprovals([{ kind: "menu", sha256: info.sha256, approvedOn: "2026-12-19" }]));
      expect(index.menus[0].approved).toBe(true);
    }
  });

  it("有効な言い換え・メニューの 9 型の質問・送られる文面を返す", async () => {
    const faq = await describeContent({ kind: "faq", row: strip(FAQ_CASES[7]) });
    expect(faq.paraphrases).toEqual(["Ｑ：駐車場ある？", "  Q:車で行けますか", `Q:${"あ".repeat(198)}㍻`]);
    expect(faq.ignoredParaphrases).toBe(3);
    expect(faq.replyTexts).toEqual(["a"]);
    const menu = await describeContent({ kind: "menu", row: TEST_MENUS[0] });
    expect(menu.questions).toHaveLength(9);
    expect(menu.replyTexts).toEqual(["カット：4,400円（税込。シャンプー・ブロー込み）", "カット：所要時間 60分"]);
  });
});

describe("入力の検証", () => {
  it.each([
    [{ kind: "faq", row: { category: "x", question: "q", answer: "a", keywords: [] } }, /足りません/],
    [{ kind: "faq", row: { category: "x", question: "q", answer: "a", keywords: [], conditions: null, extra: 1 } }, /余分/],
    [{ kind: "faq", row: { category: "x", question: "q", answer: "a", keywords: [null], conditions: null } }, /keywords/],
    [{ kind: "menu", row: { name: "x", price_yen: 1.5, price_note: null, duration_min: null, conditions: null } }, /price_yen/],
    [{ kind: "other", row: {} }, /kind/],
    [[], /形/],
  ])("不正な入力 → エラー", async (input, message) => {
    await expect(describeContent(input)).rejects.toThrow(message);
  });
});

describe("コマンドとして実行", () => {
  it("標準入力の 1 行を読み、ハッシュ・照合する文・送られる文面を表示する", async () => {
    const row = strip(TEST_FAQS[4]);
    const r = runScript(JSON.stringify({ kind: "faq", row }));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`sha256: ${await faqContentHash(TEST_FAQS[4])}`);
    expect(r.stdout).toContain(`照合する質問の文: ${row.question}`);
    expect(r.stdout).toContain(`顧客に送られる文面: ${row.answer}`);
  });

  it("不正な入力 → 終了コード 1 とエラーの説明", () => {
    const r = runScript("{");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("エラー");
  });
});
