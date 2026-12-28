/** core.mjs の型宣言（実装は core.mjs。作業用スクリプトと共有するため JavaScript で書いている） */

export type FaqContent = {
  category: string;
  question: string;
  answer: string;
  keywords: readonly unknown[];
  conditions: string | null;
};
export type MenuContent = {
  name: string;
  price_yen: number | null;
  price_note: string | null;
  duration_min: number | null;
  conditions: string | null;
};
export type Paraphrase = { raw: string; key: string };

export declare const CONTENT_HASH_VERSION: number;
export declare const MAX_QUERY_CHARS: number;
export declare const LINE_TEXT_MAX_CHARS: number;
export declare function codePointLength(text: string): number;
export declare function normalizeText(text: string): string;
export declare function parseParaphrases(keywords: readonly unknown[]): { valid: Paraphrase[]; ignored: number };
export declare function faqCanonical(row: FaqContent): string;
export declare function menuCanonical(row: MenuContent): string;
export declare function sha256Hex(text: string): Promise<string>;
export declare function faqContentHash(row: FaqContent): Promise<string>;
export declare function menuContentHash(row: MenuContent): Promise<string>;
export declare const MENU_PRICE_PATTERNS: readonly string[];
export declare const MENU_DURATION_PATTERNS: readonly string[];
export declare function menuQuestions(name: string): { price: string[]; duration: string[] };
export declare function menuPriceText(row: MenuContent): string | null;
export declare function menuDurationText(row: MenuContent): string | null;
