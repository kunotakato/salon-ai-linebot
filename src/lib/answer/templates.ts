/**
 * 固定の案内文（設計書 5 章。文面はユーザーの承認済み）。
 * どの文も、担当者からの連絡やオーナーへの通知を約束しない。会話の状態を前提にした案内（番号での回答など）はしない。
 */
export const STAFF_TEXT = "恐れ入りますが、こちらの内容はスタッフへのご確認をお願いいたします。";
export const UNAVAILABLE_TEXT = "ただいま自動案内をご利用いただけません。お手数ですが、時間をおいて再度お問い合わせください。";
export const GREETING_TEXT = "メッセージありがとうございます。";
/** スタンプ・画像など、テキスト以外のメッセージへの定型案内（設計書 処理設計 1「非テキストは定型案内」） */
export const NON_TEXT_TEXT = "スタンプ・画像などには自動でお答えできません。ご質問は文字でお送りください。";
export const CLARIFY_HEAD = "どちらの内容についてお知りになりたいですか？";

/** 絞り込みの文。候補は、登録どおりの FAQ の question（2〜3 件。条件は decide.ts で確認済み） */
export function clarifyText(questions: readonly string[]): string {
  return [CLARIFY_HEAD, ...questions.map((q) => `・${q}`)].join("\n");
}
