#!/usr/bin/env node
/**
 * 承認の作業用：FAQ かメニューの 1 行の内容のハッシュと、顧客に送られる文面を表示する（②-D3 設計書 2-2・2-4）。
 *
 * 使い方：echo '{"kind":"faq","row":{...}}' | node scripts/content-hash.mjs
 *   row は bot_list_active_faqs / bot_list_active_menus が返す 1 行と同じ項目（id は省略可）。
 *
 * - 通信しない。DB・秘密ファイル・環境変数を読まない。標準入力だけを読み、標準出力に書く。
 * - 計算は本体と同じコード（src/lib/answer/core.mjs）を使う。
 */
import { pathToFileURL } from "node:url";
import {
  faqContentHash,
  menuContentHash,
  menuDurationText,
  menuPriceText,
  menuQuestions,
  parseParaphrases,
} from "../src/lib/answer/core.mjs";

const FAQ_KEYS = ["category", "question", "answer", "keywords", "conditions"];
const MENU_KEYS = ["name", "price_yen", "price_note", "duration_min", "conditions"];

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNullableString = (v) => v === null || typeof v === "string";
const isNullableInt = (v) => v === null || Number.isSafeInteger(v);

function checkKeys(row, required) {
  const allowed = new Set([...required, "id"]);
  const missing = required.filter((k) => !(k in row));
  const extra = Object.keys(row).filter((k) => !allowed.has(k));
  if (missing.length > 0) throw new Error(`項目が足りません：${missing.join(", ")}`);
  if (extra.length > 0) throw new Error(`余分な項目があります：${extra.join(", ")}`);
}

/**
 * 入力を検証し、ハッシュと確認用の情報を返す（テストから呼ぶため export する）。
 * @param {unknown} input { kind: "faq" | "menu", row: {...} }
 */
export async function describeContent(input) {
  if (!isObject(input) || !isObject(input.row)) throw new Error('入力は {"kind": "faq" | "menu", "row": {...}} の形にしてください');
  const { kind, row } = input;
  if (kind === "faq") {
    checkKeys(row, FAQ_KEYS);
    if (typeof row.category !== "string" || typeof row.question !== "string" || typeof row.answer !== "string") {
      throw new Error("category・question・answer は文字列にしてください");
    }
    if (!Array.isArray(row.keywords) || !row.keywords.every((k) => typeof k === "string")) {
      throw new Error("keywords は文字列の配列にしてください（null の要素があると、本番では一覧全体の取得が失敗します）");
    }
    if (!isNullableString(row.conditions)) throw new Error("conditions は文字列か null にしてください");
    const paraphrases = parseParaphrases(row.keywords);
    return {
      kind,
      sha256: await faqContentHash(row),
      question: row.question,
      paraphrases: paraphrases.valid.map((p) => p.raw),
      ignoredParaphrases: paraphrases.ignored,
      replyTexts: [row.answer],
      conditions: row.conditions,
    };
  }
  if (kind === "menu") {
    checkKeys(row, MENU_KEYS);
    if (typeof row.name !== "string" || !isNullableInt(row.price_yen) || !isNullableString(row.price_note)) {
      throw new Error("name は文字列、price_yen は整数か null、price_note は文字列か null にしてください");
    }
    if (!isNullableInt(row.duration_min) || !isNullableString(row.conditions)) {
      throw new Error("duration_min は整数か null、conditions は文字列か null にしてください");
    }
    const questions = menuQuestions(row.name);
    return {
      kind,
      sha256: await menuContentHash(row),
      questions: [...questions.price, ...questions.duration],
      replyTexts: [menuPriceText(row), menuDurationText(row)].filter((t) => t !== null),
      conditions: row.conditions,
    };
  }
  throw new Error('kind は "faq" か "menu" にしてください');
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const info = await describeContent(JSON.parse(await readStdin()));
  const lines = [`sha256: ${info.sha256}`, `kind: ${info.kind}`];
  if (info.kind === "faq") {
    lines.push(`照合する質問の文: ${info.question}`);
    for (const p of info.paraphrases) lines.push(`照合する言い換え: ${p}`);
    lines.push(`無効として無視した言い換え: ${info.ignoredParaphrases} 件`);
  } else {
    for (const q of info.questions) lines.push(`照合する質問の文: ${q}`);
  }
  for (const t of info.replyTexts) lines.push(`顧客に送られる文面: ${t}`);
  lines.push(`conditions（顧客には表示しない。回答に反映されているかを確認する）: ${info.conditions ?? "なし"}`);
  console.log(lines.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`エラー: ${e instanceof Error ? e.message : "入力を処理できませんでした"}`);
    process.exitCode = 1;
  });
}
