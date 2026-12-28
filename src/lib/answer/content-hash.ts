/**
 * 承認済み内容のハッシュと、承認済み一覧の項目の型（設計書 2-2）。
 * 計算の本体は core.mjs（作業用スクリプト scripts/content-hash.mjs と共有）。
 */
export { faqCanonical, faqContentHash, menuCanonical, menuContentHash, sha256Hex, CONTENT_HASH_VERSION } from "./core.mjs";

/** 承認済み一覧の 1 項目。顧客の情報・回答の文・秘密情報は書かない */
export type ApprovedEntry = {
  kind: "faq" | "menu";
  /** 内容のハッシュ（小文字の 16 進数 64 文字） */
  sha256: string;
  /** 承認の対象の ID（DB の承認では必ずある。ある場合は、この ID の行にだけ当てはまる。F5-A 問題①） */
  targetId?: number;
  /** 承認した日（YYYY-MM-DD） */
  approvedOn: string;
  /** FAQ だけ：回答の料金と一致している必要があるメニューのハッシュ（メニューのハッシュだけを入れる） */
  requires?: readonly string[];
};
