/**
 * ②-D3 の共通部分（本体と、承認の作業用スクリプト scripts/content-hash.mjs で共有する。設計書 2-2・2-3・4-1・4-3）。
 * 通信しない・DB や秘密ファイルを読まない・外部の依存を使わない純粋な処理だけを置く。
 * 型は core.d.mts で宣言する（TypeScript から読むため）。
 */

/** ハッシュの正規形のバージョン（正規形・回答の文の組み立て・正規化を変えたら上げ、承認し直す。設計書 15-1 L-6） */
export const CONTENT_HASH_VERSION = 1;

/** 受信した文・言い換えの文字数の上限（コードポイント） */
export const MAX_QUERY_CHARS = 200;
/** LINE のテキストメッセージの上限（文字） */
export const LINE_TEXT_MAX_CHARS = 5000;

// 除くのはゼロ幅の文字だけ（ソフトハイフン・方向制御・異体字セレクタは除かない。設計書 4-1）
const ZERO_WIDTH = /[​-‍⁠﻿]/g;
const HIRAGANA = /[ぁ-ゖ]/g;
const WHITESPACE = /\s+/gu;
const TRAILING_MARKS = /[?!。.〜~]+$/u;

/** 文字数（コードポイント）。JavaScript の .length（UTF-16 の単位）は使わない */
export function codePointLength(text) {
  return Array.from(text).length;
}

/**
 * 正規化 N(s)。表記の違いだけを吸収する（設計書 4-1）。
 * 語の削除・言い換え・文中の句読点の削除・【…】の除去はしない。
 */
export function normalizeText(text) {
  let t = text.normalize("NFKC").replace(ZERO_WIDTH, "").toLowerCase();
  t = t.replace(HIRAGANA, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  t = t.replace(WHITESPACE, "");
  t = t.replace(/,/g, "、");
  t = t.replace(TRAILING_MARKS, "");
  return t;
}

/**
 * keywords から、承認済みの言い換え（先頭が "Q:"）を取り出す（設計書 2-3）。
 * - null など文字列でない要素は無視する（本番では rpc.ts が一覧全体を拒否するため、ここに来るのはテストだけ）。
 * - NFKC → 先頭の空白を除く → 先頭が大文字の "Q:" と完全に一致するものだけ。
 * - 後ろの部分（NFKC の後）が 1〜200 文字で、正規化しても空にならないものだけを有効とする。
 * @returns valid：有効な言い換え（raw は DB の要素そのまま、key は照合のキー）、ignored：目印はあるが無効な要素の数
 */
export function parseParaphrases(keywords) {
  const valid = [];
  let ignored = 0;
  for (const element of keywords) {
    if (typeof element !== "string") continue;
    const t = element.normalize("NFKC").replace(/^\s+/u, "");
    if (!t.startsWith("Q:")) continue;
    const rest = t.slice(2);
    const length = codePointLength(rest);
    const key = normalizeText(rest);
    if (length < 1 || length > MAX_QUERY_CHARS || key === "") {
      ignored += 1;
      continue;
    }
    valid.push({ raw: element, key });
  }
  return { valid, ignored };
}

const orNull = (v) => (v === undefined ? null : v);

/** FAQ のハッシュの正規形（項目の順は固定。設計書 2-2） */
export function faqCanonical(row) {
  const paraphrases = parseParaphrases(row.keywords).valid.map((p) => p.raw).sort();
  return JSON.stringify({
    v: CONTENT_HASH_VERSION,
    kind: "faq",
    category: row.category,
    question: row.question,
    answer: row.answer,
    conditions: orNull(row.conditions),
    paraphrases,
  });
}

/** メニューのハッシュの正規形（項目の順は固定。設計書 2-2） */
export function menuCanonical(row) {
  return JSON.stringify({
    v: CONTENT_HASH_VERSION,
    kind: "menu",
    name: row.name,
    price_yen: orNull(row.price_yen),
    price_note: orNull(row.price_note),
    duration_min: orNull(row.duration_min),
    conditions: orNull(row.conditions),
  });
}

/** SHA-256（小文字の 16 進数 64 文字）。Web 標準の crypto.subtle を使う（Node.js・Cloudflare Workers の両方にある） */
export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const faqContentHash = (row) => sha256Hex(faqCanonical(row));
export const menuContentHash = (row) => sha256Hex(menuCanonical(row));

/** メニューの質問の型（承認済みの料金・時間の質問の型。設計書 4-3）。{name} に登録どおりの名前を入れる */
export const MENU_PRICE_PATTERNS = [
  "{name}の料金はいくらですか",
  "{name}の料金を教えてください",
  "{name}はいくらですか",
  "{name}の値段はいくらですか",
  "{name}の値段を教えてください",
];
export const MENU_DURATION_PATTERNS = [
  "{name}の所要時間はどのくらいですか",
  "{name}は何分かかりますか",
  "{name}の時間はどのくらいですか",
  "{name}はどのくらい時間がかかりますか",
];

/** 名前を型に当てはめた質問の文（照合のキーは、この文全体に normalizeText をかけたもの） */
export function menuQuestions(name) {
  const fill = (p) => p.split("{name}").join(name);
  return {
    price: MENU_PRICE_PATTERNS.map(fill),
    duration: MENU_DURATION_PATTERNS.map(fill),
  };
}

const groupDigits = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** 料金の回答の文。price_yen が null なら null（答えない）。「税込」などはコードから付けない */
export function menuPriceText(row) {
  if (row.price_yen === null || row.price_yen === undefined) return null;
  const note = typeof row.price_note === "string" && row.price_note.trim() !== "" ? `（${row.price_note}）` : "";
  return `${row.name}：${groupDigits(row.price_yen)}円${note}`;
}

/** 所要時間の回答の文。duration_min が null なら null（答えない） */
export function menuDurationText(row) {
  if (row.duration_min === null || row.duration_min === undefined) return null;
  return `${row.name}：所要時間 ${row.duration_min}分`;
}
