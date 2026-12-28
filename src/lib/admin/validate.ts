/**
 * 入力の検査（DB の制約と同じ上限。保存の前に画面で知らせるため）。
 * 返すのは固定の文の一覧（入力値そのものは含めない）。
 */
import { FAQ_CATEGORIES, type FaqCategory, type FaqInput, type MenuInput } from "./types";

const str = (form: FormData, key: string) => {
  const v = form.get(key);
  return typeof v === "string" ? v.replace(/\r\n/g, "\n").trim() : "";
};
const optional = (v: string) => (v === "" ? null : v);
const intOrNull = (v: string): number | null | "bad" => {
  if (v === "") return null;
  const n = Number(v.replace(/[,，円分]/g, "").replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0)));
  return Number.isInteger(n) ? n : "bad";
};
const len = (s: string) => [...s].length;

export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function parseFaqForm(form: FormData): Parsed<FaqInput> {
  const errors: string[] = [];
  const category = str(form, "category");
  const question = str(form, "question");
  const answer = str(form, "answer");
  const conditions = optional(str(form, "conditions"));
  const keywords = str(form, "keywords").split("\n").map((k) => k.trim()).filter((k) => k !== "");
  const sortRaw = intOrNull(str(form, "sort_order"));
  if (!(FAQ_CATEGORIES as readonly string[]).includes(category)) errors.push("分類を選んでください。");
  if (len(question) < 1 || len(question) > 200) errors.push("質問は 1〜200 文字で入力してください。");
  if (len(answer) < 1 || len(answer) > 1000) errors.push("回答は 1〜1,000 文字で入力してください。");
  if (conditions !== null && len(conditions) > 500) errors.push("条件・注意は 500 文字以内で入力してください。");
  if (keywords.length > 30) errors.push("キーワード・言い換えは 30 行以内にしてください。");
  if (keywords.some((k) => len(k) > 100)) errors.push("キーワード・言い換えは 1 行 100 文字以内にしてください。");
  if (sortRaw === "bad" || (sortRaw !== null && (sortRaw < -100000 || sortRaw > 100000))) errors.push("表示順は整数で入力してください。");
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { category: category as FaqCategory, question, answer, keywords, conditions, sort_order: (sortRaw as number | null) ?? 0 },
  };
}

export function parseMenuForm(form: FormData): Parsed<MenuInput> {
  const errors: string[] = [];
  const name = str(form, "name");
  const price = intOrNull(str(form, "price_yen"));
  const priceNote = optional(str(form, "price_note"));
  const duration = intOrNull(str(form, "duration_min"));
  const conditions = optional(str(form, "conditions"));
  const sortRaw = intOrNull(str(form, "sort_order"));
  if (len(name) < 1 || len(name) > 100) errors.push("メニュー名は 1〜100 文字で入力してください。");
  if (price === "bad" || (price !== null && (price < 0 || price > 1_000_000))) errors.push("料金は 0〜1,000,000 の整数（円）で入力してください。");
  if (priceNote !== null && len(priceNote) > 200) errors.push("料金の補足は 200 文字以内で入力してください。");
  if (duration === "bad" || (duration !== null && (duration < 0 || duration > 600))) errors.push("所要時間は 0〜600 の整数（分）で入力してください。");
  if (conditions !== null && len(conditions) > 500) errors.push("条件・注意は 500 文字以内で入力してください。");
  if (sortRaw === "bad" || (sortRaw !== null && (sortRaw < -100000 || sortRaw > 100000))) errors.push("表示順は整数で入力してください。");
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      price_yen: price as number | null,
      price_note: priceNote,
      duration_min: duration as number | null,
      conditions,
      sort_order: (sortRaw as number | null) ?? 0,
    },
  };
}

/** フォームの整数の ID・版（不正なら null） */
export function positiveInt(v: FormDataEntryValue | string | null | undefined): number | null {
  if (typeof v !== "string" || !/^[1-9][0-9]{0,15}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
