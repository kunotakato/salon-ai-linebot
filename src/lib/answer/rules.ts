/**
 * 判定に使う固定の一覧（設計書 4-4・4-7）。
 * - 個別判断の語：部分一致（答えない方にしか倒れないため、部分一致を使ってよいのはここだけ）。
 * - あいさつの定型表現：完全一致。
 * 語は、文と同じ正規化（normalizeText）をかけてから照合する（ひらがな・カタカナの違いを吸収する）。
 */
import { normalizeText } from "./core.mjs";

/** 個別判断の語（漢字とひらがなの両方の表記を登録する）。分類名はログに出さない（設計書 7 章） */
export const SENSITIVE_TERMS: Readonly<Record<string, readonly string[]>> = {
  allergy: [
    "アレルギー", "アトピー", "かぶれ", "かゆみ", "かゆい", "痒", "湿疹", "しっしん", "発疹", "ぶつぶつ", "赤み",
    "ひりひり", "しみる", "痛い", "いたい", "痛み", "いたみ", "パッチテスト",
  ],
  body: [
    "妊娠", "にんしん", "妊婦", "授乳", "じゅにゅう", "産後", "持病", "病気", "びょうき", "薬", "くすり", "通院",
    "手術", "しゅじゅつ", "治療", "皮膚", "ひふ", "頭皮", "敏感肌", "抜け毛", "薄毛", "体調", "けが", "怪我",
  ],
  history: ["前回", "ぜんかい", "以前", "他店", "ほかの店", "黒染め", "ヘナ", "履歴", "したばかり"],
  trouble: [
    "失敗", "やり直し", "やりなおし", "直して", "なおして", "色落ち", "傷んだ", "いたんだ", "傷み", "ダメージ",
    "切れ毛", "イメージと違", "思っていたのと",
  ],
  individualPrice: [
    "割引", "わりびき", "学割", "クーポン", "見積", "見積もり", "みつもり", "追加料金", "値引", "安く", "やすく",
    "合計", "総額", "予算", "ロング", "長さ", "毛量", "メンズ",
  ],
  complaint: ["苦情", "クレーム", "不満", "返金", "失礼", "謝罪", "ひどい"],
  specialTreatment: ["ブリーチ", "縮毛矯正", "エクステ", "子ども", "子供", "こども", "キッズ", "出張", "持ち込み", "着付け"],
  reservationChange: [
    "キャンセル", "取消", "取り消", "とりけし", "解約", "変更", "へんこう", "変えたい", "かえたい", "延期", "日程", "日にち",
    "遅刻", "ちこく", "遅れ", "おくれ",
  ],
};

const SENSITIVE_KEYS: readonly string[] = Array.from(
  new Set(Object.values(SENSITIVE_TERMS).flat().map(normalizeText).filter((t) => t !== "")),
);

/** 正規化済みの文が、個別判断の語を含むか */
export function containsSensitive(normalized: string): boolean {
  return SENSITIVE_KEYS.some((term) => normalized.includes(term));
}

/** あいさつの定型表現（完全一致） */
export const GREETINGS: readonly string[] = [
  "こんにちは", "こんばんは", "おはようございます", "おはよう", "はじめまして", "ありがとう", "ありがとうございます",
  "ありがとうございました", "よろしくお願いします", "よろしくお願いいたします", "お世話になります", "お世話になっております",
];

const GREETING_KEYS: ReadonlySet<string> = new Set(GREETINGS.map(normalizeText));

/** 正規化済みの文が、あいさつの定型表現と一致するか */
export function isGreeting(normalized: string): boolean {
  return GREETING_KEYS.has(normalized);
}
