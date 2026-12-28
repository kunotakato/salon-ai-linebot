/**
 * AI 分類（STEP3-③）の前後で行う、通信しない判定。
 *
 * - aiGate：AI に送ってよい文か。予約・空き状況など自動回答の対象外の話題と、個人情報を含むおそれのある文は送らない。
 * - aiCandidates：AI に見せる FAQ の候補。答えてよい（承認済み・条件を満たす）FAQ のうち、登録したキーワードが文に含まれるものだけ。
 * - validateAiChoice：AI が選んだ ID を検証する。候補の中の 1 件で、今も答えてよい場合だけ合格。
 *
 * 安全側の原則：迷ったら AI に送らない・答えない（staff）。AI の確信度は使わない。
 */
import type { CatalogIndex } from "./catalog-index";
import { codePointLength, normalizeText } from "./core.mjs";
import { containsSensitive } from "./rules";

/** AI に送る文の上限（コードポイント） */
export const AI_MAX_INPUT_CHARS = 100;
/** AI に見せる候補の上限。これを超える場合は送らない（キーワードが広すぎる） */
export const AI_MAX_CANDIDATES = 5;
/** キーワードの最短の長さ（1 文字の語は偶然の一致が多いため使わない） */
const MIN_KEYWORD_CHARS = 2;

/**
 * AI に送らない話題（部分一致）。既存の個別判断の語（rules.ts）に加えて、予約・空き状況・担当の指名など。
 * ここに当たる文は、AI を使わずに従来どおり staff の案内を返す。
 */
export const AI_EXCLUDED_TERMS: readonly string[] = [
  "予約", "よやく", "空き", "空いて", "あいて", "空席", "満席", "混雑", "混んで", "こんで", "指名", "担当",
  "今日", "明日", "あした", "あさって", "明後日", "今週", "来週", "週末", "何日", "何曜",
  "健康", "症状", "医師", "医者", "お医者",
];
const AI_EXCLUDED_KEYS: readonly string[] = AI_EXCLUDED_TERMS.map(normalizeText).filter((t) => t !== "");

/** 個人情報を含むおそれのある語（部分一致。氏名そのものは検出できない：設計書 4-3 の限界） */
const PII_TERMS: readonly string[] = [
  "住所", "電話番号", "でんわばんごう", "携帯", "生年月日", "誕生日", "名前は", "なまえは", "と申します", "ともうします",
  "メールアドレス", "アドレス", "口座", "カード番号", "会員番号", "lineid",
];
const PII_KEYS: readonly string[] = PII_TERMS.map(normalizeText).filter((t) => t !== "");

export type AiGateResult = { ok: true } | { ok: false; reason: "too_long" | "excluded" | "possible_pii" };

/** 数字の間の区切り（ハイフン類・空白・括弧・点）を除いたうえで、7 桁以上の数字の並び（電話番号・郵便番号・会員番号など） */
function hasLongDigitRun(nfkc: string): boolean {
  const joined = nfkc.replace(/(?<=\d)[\s\-‐‑‒–—―ー−().]+(?=\d)/g, "");
  return /\d{7,}/.test(joined);
}

/** AI に送ってよい文か。text は受信したままの文（正規化前） */
export function aiGate(text: string): AiGateResult {
  if (codePointLength(text) > AI_MAX_INPUT_CHARS) return { ok: false, reason: "too_long" };
  const n = normalizeText(text);
  if (containsSensitive(n) || AI_EXCLUDED_KEYS.some((t) => n.includes(t))) return { ok: false, reason: "excluded" };
  const nfkc = text.normalize("NFKC");
  if (
    hasLongDigitRun(nfkc) ||
    nfkc.includes("@") ||
    /https?:|www\.|〒/i.test(nfkc) ||
    PII_KEYS.some((t) => n.includes(t))
  ) {
    return { ok: false, reason: "possible_pii" };
  }
  return { ok: true };
}

/** FAQ の登録キーワード（"Q:" の言い換えを除く）を正規化したもの */
function faqKeywordKeys(keywords: readonly unknown[]): string[] {
  const keys: string[] = [];
  for (const k of keywords) {
    if (typeof k !== "string") continue;
    const t = k.normalize("NFKC").trim();
    if (t.startsWith("Q:")) continue;
    const key = normalizeText(t);
    if (codePointLength(key) >= MIN_KEYWORD_CHARS) keys.push(key);
  }
  return keys;
}

/** FAQ が AI の候補になってよいか（答えてよく、登録文自体が対象外の話題でない） */
function eligibleFaq(index: CatalogIndex, i: number): boolean {
  const faq = index.faqs[i];
  if (!faq.answerable || faq.questionKey === "") return false;
  if (containsSensitive(faq.questionKey) || AI_EXCLUDED_KEYS.some((t) => faq.questionKey.includes(t))) return false;
  return true;
}

export type AiCandidateResult =
  | { ok: true; indices: number[] }
  | { ok: false; reason: "no_candidates" | "too_many_candidates" };

/** AI に見せる候補（FAQ の番号。取得した順） */
export function aiCandidates(text: string, index: CatalogIndex): AiCandidateResult {
  const n = normalizeText(text);
  const indices: number[] = [];
  for (let i = 0; i < index.faqs.length; i += 1) {
    if (!eligibleFaq(index, i)) continue;
    if (faqKeywordKeys(index.faqs[i].row.keywords).some((k) => n.includes(k))) indices.push(i);
  }
  if (indices.length === 0) return { ok: false, reason: "no_candidates" };
  if (indices.length > AI_MAX_CANDIDATES) return { ok: false, reason: "too_many_candidates" };
  return { ok: true, indices };
}

/** AI が選んだ FAQ の ID（DB の id）を検証する。合格なら FAQ の番号を返す */
export function validateAiChoice(
  chosenId: number,
  candidates: readonly number[],
  index: CatalogIndex,
): { ok: true; faqIndex: number } | { ok: false; reason: "invalid_id" | "condition_failed" } {
  const matches = candidates.filter((i) => index.faqs[i].row.id === chosenId);
  if (matches.length !== 1) return { ok: false, reason: "invalid_id" };
  const i = matches[0];
  if (!eligibleFaq(index, i)) return { ok: false, reason: "condition_failed" };
  // 同じ id の FAQ が一覧に 2 件以上ある（登録の誤り）場合も答えない
  if (index.faqs.filter((f) => f.row.id === chosenId).length !== 1) return { ok: false, reason: "invalid_id" };
  return { ok: true, faqIndex: i };
}
