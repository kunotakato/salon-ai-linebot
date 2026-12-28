/**
 * 返信文の判定（設計書 4-2。この手順だけで判定する）。どちらも通信しない同期の純粋な関数。
 *
 *   decideBeforeCatalog(text)          … 1〜4（文字数・空・個別判断・あいさつ）。決まらなければ "need_catalog"
 *   （呼び出し側が一覧を取得する。失敗なら unavailable）
 *   decideWithCatalog(text, index)     … 6〜7（FAQ の照合 → FAQ に一致しない場合だけメニューの照合）
 *
 * 守ること：部分一致で答えない（部分一致は個別判断の語だけ）。FAQ に一致したらメニューに切り替えない。
 * 承認されていない内容は送らない。迷ったら staff。
 */
import { type CatalogIndex, menuAnswerText } from "./catalog-index";
import { MAX_QUERY_CHARS, codePointLength, normalizeText } from "./core.mjs";
import { containsSensitive, isGreeting } from "./rules";
import { GREETING_TEXT, STAFF_TEXT, clarifyText } from "./templates";

export type DecisionKind = "answer" | "clarify" | "staff" | "greeting";
export type Decision = { kind: DecisionKind; text: string };

const staff = (): Decision => ({ kind: "staff", text: STAFF_TEXT });

/** 一覧が要らない判定（設計書 4-2 の 1〜4） */
export function decideBeforeCatalog(text: string): Decision | { kind: "need_catalog" } {
  if (codePointLength(text) > MAX_QUERY_CHARS) return staff();
  const n = normalizeText(text);
  if (n === "") return staff();
  if (containsSensitive(n)) return staff();
  if (isGreeting(n)) return { kind: "greeting", text: GREETING_TEXT };
  return { kind: "need_catalog" };
}

/** 一覧を使う判定（設計書 4-2 の 6〜7）。decideBeforeCatalog が need_catalog を返した文にだけ使う */
export function decideWithCatalog(text: string, index: CatalogIndex): Decision {
  const key = normalizeText(text);

  // 6. FAQ（承認の有無にかかわらず照合する）
  const faqHits = index.faqKeys.get(key) ?? [];
  if (faqHits.length === 1) {
    const faq = index.faqs[faqHits[0]];
    return faq.answerable ? { kind: "answer", text: faq.row.answer } : staff(); // メニューには切り替えない
  }
  if (faqHits.length >= 2) return clarifyOrStaff(faqHits, index);

  // 7. メニュー（FAQ に一致しない場合だけ）
  const menuHits = index.menuKeys.get(key) ?? [];
  if (menuHits.length !== 1) return staff();
  const answer = menuAnswerText(index.menus[menuHits[0].menu], menuHits[0].type);
  return answer === null ? staff() : { kind: "answer", text: answer };
}

/**
 * 絞り込み（設計書 4-5）。候補を単独で再送すれば必ず答えになる場合だけ。それ以外の衝突は staff。
 * 候補の並びは、DB の関数が返した順（sort_order, id）のまま（設計書 15-1 L-2）。
 */
function clarifyOrStaff(hits: readonly number[], index: CatalogIndex): Decision {
  if (hits.length < 2 || hits.length > 3) return staff();
  for (const i of hits) {
    const faq = index.faqs[i];
    if (!faq.answerable) return staff(); // 2-2 の答えてよい条件（requires を含む）を満たさない
    const q = faq.questionKey;
    if (q === "" || isGreeting(q) || containsSensitive(q)) return staff();
    const own = index.faqKeys.get(q);
    if (!own || own.length !== 1 || own[0] !== i) return staff(); // 送り直しても衝突する
    if (codePointLength(faq.row.question) > MAX_QUERY_CHARS) return staff();
  }
  return { kind: "clarify", text: clarifyText(hits.map((i) => index.faqs[i].row.question)) };
}
