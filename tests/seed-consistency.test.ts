/**
 * ②-D4 D4-0：supabase/seed.sql とテスト用データ（tests/answer-fixtures.ts）が同じ内容であること。
 * ファイルを読むだけ（DB には接続しない）。seed は架空のデータ。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { faqContentHash, menuContentHash } from "@/lib/answer/content-hash";
import { menuPriceText } from "@/lib/answer/core.mjs";
import { STAFF_TEXT } from "@/lib/answer/templates";
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import { TEST_FAQS, TEST_MENUS } from "./answer-fixtures";

const SEED = readFileSync(fileURLToPath(new URL("../supabase/seed.sql", import.meta.url)), "utf8");

/**
 * SQL の文字列リテラル（'' のエスケープは seed では使っていない）または null。
 * 前提：seed の文字列に「;」と「''」を使わない（使うと解析が失敗する。行数の確認で必ず失敗するので、誤って合格はしない）
 */
const STR = String.raw`'([^']*)'`;
const NULLABLE_STR = String.raw`(?:null|'([^']*)')`;
const NULLABLE_INT = String.raw`(null|\d+)`;

function section(start: string): string {
  const from = SEED.indexOf(start);
  expect(from, `${start} が見つからない`).toBeGreaterThanOrEqual(0);
  const to = SEED.indexOf(";", from);
  return SEED.slice(from, to);
}

type SeedFaq = Omit<FaqRow, "id"> & { sort_order: number };
type SeedMenu = Omit<MenuRow, "id"> & { sort_order: number };

function parseFaqs(): SeedFaq[] {
  const body = section("insert into public.faq (category, question, answer, keywords, conditions, sort_order) values");
  const re = new RegExp(String.raw`\(\s*${STR},\s*${STR},\s*${STR},\s*array\[([^\]]*)\],\s*${NULLABLE_STR},\s*(\d+)\)`, "g");
  return [...body.matchAll(re)].map((m) => ({
    category: m[1],
    question: m[2],
    answer: m[3],
    keywords: [...m[4].matchAll(/'([^']*)'/g)].map((k) => k[1]),
    conditions: m[5] ?? null,
    sort_order: Number(m[6]),
  }));
}

function parseMenus(): SeedMenu[] {
  const body = section("insert into public.menus (name, price_yen, price_note, duration_min, conditions, sort_order) values");
  const re = new RegExp(String.raw`\(\s*${STR},\s*${NULLABLE_INT},\s*${NULLABLE_STR},\s*${NULLABLE_INT},\s*${NULLABLE_STR},\s*(\d+)\)`, "g");
  const int = (v: string) => (v === "null" ? null : Number(v));
  return [...body.matchAll(re)].map((m) => ({
    name: m[1],
    price_yen: int(m[2]),
    price_note: m[3] ?? null,
    duration_min: int(m[4]),
    conditions: m[5] ?? null,
    sort_order: Number(m[6]),
  }));
}

const strip = <T extends { id: number }>(row: T) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "id"));
const withoutOrder = <T extends { sort_order: number }>(row: T) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== "sort_order"));

describe("seed.sql とテスト用データの一致（②-D4 D4-0）", () => {
  const faqs = parseFaqs();
  const menus = parseMenus();

  it("件数（FAQ 7・メニュー 5）と、すべての行を読み取れたこと（読み落としがない）", () => {
    expect(faqs).toHaveLength(7);
    expect(menus).toHaveLength(5);
    // 行の開始 "(\n   '" や "('" の数と一致することで、正規表現の取りこぼしを防ぐ
    expect((section("insert into public.faq").match(/^\s+\('/gm) ?? []).length).toBe(7);
    expect((section("insert into public.menus").match(/^\s+\('/gm) ?? []).length).toBe(5);
  });

  it("FAQ の内容と並び順（sort_order の昇順）がテスト用データと一致する", () => {
    expect(faqs.map((f) => f.sort_order)).toEqual([...faqs.map((f) => f.sort_order)].sort((a, b) => a - b));
    expect(faqs.map(withoutOrder)).toEqual(TEST_FAQS.map(strip));
  });

  it("メニューの内容と並び順がテスト用データと一致する", () => {
    expect(menus.map((m) => m.sort_order)).toEqual([...menus.map((m) => m.sort_order)].sort((a, b) => a - b));
    expect(menus.map(withoutOrder)).toEqual(TEST_MENUS.map(strip));
  });

  it("内容のハッシュがテスト用データと同じ（承認の手順でハッシュを事前に確認できる）", async () => {
    for (const [i, f] of faqs.entries()) expect(await faqContentHash(f)).toBe(await faqContentHash(TEST_FAQS[i]));
    for (const [i, m] of menus.entries()) expect(await menuContentHash(m)).toBe(await menuContentHash(TEST_MENUS[i]));
  });

  it("DB の制約の範囲内（question 1〜200・answer 1〜1000・keywords 30 件以下・name 1〜100・price_note 200 以下）", () => {
    for (const f of faqs) {
      expect([...f.question].length).toBeGreaterThanOrEqual(1);
      expect([...f.question].length).toBeLessThanOrEqual(200);
      expect([...f.answer].length).toBeLessThanOrEqual(1000);
      expect(f.keywords.length).toBeLessThanOrEqual(30);
      expect([...f.answer].length).toBeGreaterThanOrEqual(1);
      expect([...(f.conditions ?? "")].length).toBeLessThanOrEqual(500);
      expect(["hours", "price", "parking", "combination", "reservation"]).toContain(f.category);
    }
    for (const m of menus) {
      expect([...m.name].length).toBeGreaterThanOrEqual(1);
      expect([...m.name].length).toBeLessThanOrEqual(100);
      expect([...(m.price_note ?? "")].length).toBeLessThanOrEqual(200);
      expect([...(m.conditions ?? "")].length).toBeLessThanOrEqual(500);
      if (m.price_yen !== null) expect(m.price_yen >= 0 && m.price_yen <= 1_000_000).toBe(true);
      if (m.duration_min !== null) expect(m.duration_min >= 0 && m.duration_min <= 600).toBe(true);
    }
    // 一意制約：faq (category, question)、menus (name)
    expect(new Set(faqs.map((f) => `${f.category}\u0000${f.question}`)).size).toBe(faqs.length);
    expect(new Set(menus.map((m) => m.name)).size).toBe(menus.length);
  });
});

describe("seed の文面の確認（②-D3 設計書 2-4・②-D4 Q1〜Q4）", () => {
  const faqs = parseFaqs();
  const menus = parseMenus();

  it("【架空…】の目印を含まない。回答は【テスト用】で始まる（Q2）", () => {
    expect(SEED).not.toContain("【架空");
    for (const f of faqs) expect(f.answer.startsWith("【テスト用】")).toBe(true);
    for (const m of menus) expect(m.name).not.toMatch(/[【】]/);
  });

  it("連絡の約束・予約の確定・日時の依頼を含まない（Q1：予約は案 A）", () => {
    for (const text of [...faqs.map((f) => f.answer), ...menus.map((m) => m.price_note ?? "")]) {
      expect(text).not.toMatch(/ご連絡|連絡します|折り返し|担当者から|お送りください|ご希望の日時|予約を確定します|空いて/);
    }
    expect(faqs.find((f) => f.category === "reservation")?.answer).toBe("【テスト用】この LINE では、予約の受付・確定はしていません。");
  });

  it("Q: の言い換えを登録しない（Q3）", () => {
    for (const f of faqs) for (const k of f.keywords) expect(k.normalize("NFKC").trimStart().startsWith("Q:")).toBe(false);
  });

  it("料金が変わりうるメニューは、変わることを price_note で明示する（Q4。誤解を招く料金表記を自動返信の対象にしない）", () => {
    // 対象は名前で明示する（conditions の書き方に頼らない。0 件で空振りしないよう件数も確かめる）
    const VARIABLE_PRICE = ["カラー", "カット＋カラー", "パーマ"];
    const targets = menus.filter((m) => VARIABLE_PRICE.includes(m.name));
    expect(targets).toHaveLength(VARIABLE_PRICE.length);
    for (const m of targets) {
      expect(m.price_note, m.name).toContain("この料金より高くなる場合があります");
      // 顧客に送られる文にも、その説明が含まれる
      expect(menuPriceText(m)).toContain("この料金より高くなる場合があります");
    }
    // conditions のあるメニューは、すべて price_note に説明がある
    for (const m of menus.filter((x) => x.conditions !== null)) expect(m.price_note ?? "", m.name).not.toBe("");
  });

  it("FAQ の conditions の制限が回答に反映されている（②-D3 設計書 2-4 の 2。最終レビュー M-1）", () => {
    const answerOf = (q: string) => faqs.find((f) => f.question === q)?.answer ?? "";
    expect(answerOf("カットの料金はいくらですか")).toContain("スタッフへご確認ください");
    expect(answerOf("カラーの料金はいくらですか")).toContain("髪の長さ・量により変わります");
    expect(answerOf("カットとカラーは同じ日にできますか")).toContain("同じ日にできない場合があります");
    expect(answerOf("予約したいです")).toContain("予約の受付・確定はしていません");
  });

  it("固定の案内文と同じ文を回答にしない（区別できなくなるため）", () => {
    for (const f of faqs) expect(f.answer).not.toBe(STAFF_TEXT);
  });
});
