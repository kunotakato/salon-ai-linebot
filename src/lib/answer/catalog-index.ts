/**
 * 照合表（設計書 4-3）と、承認済み一覧の読み込み（設計書 2-2、15-1 L-5）。
 *
 * - FAQ の照合表：N(question) と有効な言い換えの N(後ろの部分) → FAQ。**承認の有無にかかわらず**有効な FAQ すべてを入れる
 *   （承認されていない FAQ に一致した文を、メニューで答えないため。設計書 4-2 の 6a）。
 * - メニューの照合表：N(名前 + 型の文) → メニュー。名前は登録どおり（【…】も除かない）。
 * - 承認済みかどうかは、ここで内容のハッシュを計算して書き込んでおく（判定の関数を同期の純粋な関数に保つため）。
 */
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import type { ApprovedEntry } from "./content-hash";
import {
  LINE_TEXT_MAX_CHARS,
  faqContentHash,
  menuContentHash,
  menuDurationText,
  menuPriceText,
  menuQuestions,
  normalizeText,
  parseParaphrases,
} from "./core.mjs";
import { containsSensitive } from "./rules";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/**
 * STEP3-④：メニューの料金・所要時間を述べる FAQ（関連メニューが必要な FAQ）。
 * - 分類が料金、回答に金額「…円」がある、または分類が組み合わせ・予約で回答に時間「…分」「…時間」がある。
 * - 関連メニュー（requires）が 1 件以上なければ答えない（管理画面と DB の admin_approve も同じ規則）。
 * - さらに menuFactsConsistent で、関連メニューが FAQ の文に名前で現れ、文中の金額・時間が関連メニューの今の値
 *   （またはその合計）と一致することを確かめる。一致しなければ答えない（無関係なメニューの関連付け・古い料金や時間の文を防ぐ）。
 */
const YEN_PATTERN = /[0-9０-９][0-9０-９,，]*\s*円/;
const YEN_PATTERN_G = /([0-9０-９][0-9０-９,，]*)\s*円/g;
const DURATION_PATTERN = /[0-9０-９]+\s*(?:時間|分)/;
const DURATION_PATTERN_G = /([0-9０-９]+)\s*時間\s*(?:(半)|([0-9０-９]+)\s*分)?|([0-9０-９]+)\s*分/g;
export function needsMenuLink(faq: { category: string; answer: string }): boolean {
  return (
    faq.category === "price" || YEN_PATTERN.test(faq.answer) ||
    ((faq.category === "combination" || faq.category === "reservation") && DURATION_PATTERN.test(faq.answer))
  );
}
const toInt = (digits: string) => Number(digits.normalize("NFKC").replace(/[,，]/g, ""));
/** 回答の文中の金額（円） */
export function yenAmounts(text: string): number[] {
  return [...text.matchAll(YEN_PATTERN_G)].map((m) => toInt(m[1]));
}
/** 回答の文中の時間（分）。「2時間」「2時間半」「2時間30分」「90分」 */
export function durationMinutes(text: string): number[] {
  return [...text.matchAll(DURATION_PATTERN_G)].map((m) =>
    m[1] !== undefined ? toInt(m[1]) * 60 + (m[2] ? 30 : m[3] !== undefined ? toInt(m[3]) : 0) : toInt(m[4]),
  );
}
/**
 * 読み取れない金額・時間の表記（「¥4,400」「1万円」「三千円」「1.5時間」など）。あれば自動回答しない（照合できないため）
 */
const UNVERIFIABLE_PATTERNS = [
  /[¥￥]\s*[0-9０-９]/,
  /[0-9０-９]\s*(?:万|千|百)\s*円/,
  /[一二三四五六七八九十百千万]\s*円/,
  /[0-9０-９][.．][0-9０-９]+\s*(?:円|時間|分)/,
  /[0-9０-９]\s*(?:yen|YEN|ｙｅｎ)/,
  /[一二三四五六七八九十]\s*(?:時間|分)/,
];
export function hasUnverifiableNotation(text: string): boolean {
  return UNVERIFIABLE_PATTERNS.some((p) => p.test(text));
}
/**
 * 関連メニュー（今の値）と FAQ の文が食い違っていないか。関連を確かめられないときは false（答えない＝スタッフの案内）。
 * - 読み取れない金額・時間の表記がある → false
 * - 関連メニューが必要な FAQ で、関連メニューが 0 件 → false
 * - 関連メニューの名前が、FAQ の質問か回答に（正規化して）現れない → false（無関係なメニュー）
 * - 金額・時間がある文に、関連メニュー以外のメニューの名前がある → false（どのメニューの値か確かめられない）
 * - 関連メニューが 1 件：文の金額・時間はすべて、そのメニューの今の料金・所要時間と一致すること
 * - 関連メニューが 2 件以上：金額・時間はそれぞれ 1 つまでで、全メニューの合計と一致すること
 *   （個別の金額を並べた文は、どの金額がどのメニューか確かめられないため答えない。取り違えの防止）
 */
export function menuFactsConsistent(
  faq: { category: string; question: string; answer: string },
  linked: readonly { name: string; price_yen: number | null; duration_min: number | null }[],
  allMenuNames: readonly string[] = [],
): boolean {
  if (hasUnverifiableNotation(faq.answer)) return false;
  if (needsMenuLink(faq) && linked.length === 0) return false;
  if (linked.length === 0) return true;
  const text = normalizeText(faq.question + "\n" + faq.answer);
  const names = linked.map((m) => normalizeText(m.name));
  if (!names.every((n) => n !== "" && text.includes(n))) return false;
  const yen = yenAmounts(faq.answer);
  const durations = faq.category === "price" || faq.category === "combination" || faq.category === "reservation" ? durationMinutes(faq.answer) : [];
  if (yen.length === 0 && durations.length === 0) return true;
  let rest = text;
  for (const n of [...names].sort((a, b) => b.length - a.length)) rest = rest.split(n).join("\u0000");
  if (allMenuNames.some((raw) => { const k = normalizeText(raw); return k !== "" && !names.includes(k) && rest.includes(k); })) return false;
  if (linked.length === 1) {
    const m = linked[0];
    return yen.every((a) => a === m.price_yen) && durations.every((d) => d === m.duration_min);
  }
  const total = (vals: (number | null)[]) => (vals.every((v) => v !== null) ? (vals as number[]).reduce((a, b) => a + b, 0) : null);
  const priceTotal = total(linked.map((m) => m.price_yen));
  const durationTotal = total(linked.map((m) => m.duration_min));
  return yen.length <= 1 && yen.every((a) => a === priceTotal) && durations.length <= 1 && durations.every((d) => d === durationTotal);
}
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type Approvals = {
  /** 「対象の ID:ハッシュ」（DB の承認）または「ハッシュ」（対象の ID のないコードの一覧）→ 項目 */
  faqs: ReadonlyMap<string, ApprovedEntry>;
  menus: ReadonlyMap<string, ApprovedEntry>;
  /** 形式が不正で無視した項目の数 */
  invalidCount: number;
};

/** 項目の基本の形式（kind・sha256・approvedOn）が正しいか */
function hasValidBase(e: unknown): e is ApprovedEntry {
  const entry = e as Partial<ApprovedEntry> | null;
  return (
    typeof entry === "object" && entry !== null &&
    (entry.kind === "faq" || entry.kind === "menu") &&
    typeof entry.sha256 === "string" && SHA256_PATTERN.test(entry.sha256) &&
    typeof entry.approvedOn === "string" && DATE_PATTERN.test(entry.approvedOn) &&
    (entry.targetId === undefined || (Number.isSafeInteger(entry.targetId) && entry.targetId > 0))
  );
}

/**
 * STEP3-④（F5-A 問題①）：承認は対象の種類・ID・ハッシュの組で照合する（版は DB の bot_list_approvals が今の版と一致するものだけを返す）。
 * ハッシュには ID が入らないため、ハッシュだけで照合すると「FAQ A の承認に FAQ B のハッシュ」で未承認の B に答えてしまう。
 */
const approvalKey = (e: ApprovedEntry) => (e.targetId === undefined ? e.sha256 : `${e.targetId}:${e.sha256}`);
function findApproval(map: ReadonlyMap<string, ApprovedEntry>, id: number, hash: string): ApprovedEntry | undefined {
  return map.get(`${id}:${hash}`) ?? map.get(hash);
}

/**
 * 承認済み一覧を検証して読み込む。形式が不正な項目は無視する（安全側）。
 * 基本の形式が正しく、同じ kind・sha256 の項目が 2 件以上あれば、そのすべてを不正として無視する
 * （requires のない項目が requires のある項目を上書きし、料金の食い違い対策が外れるのを防ぐ。最終レビュー M-1）。
 */
export function loadApprovals(entries: readonly unknown[]): Approvals {
  const faqs = new Map<string, ApprovedEntry>();
  const menus = new Map<string, ApprovedEntry>();
  let invalidCount = 0;
  const seen = new Map<string, number>();
  for (const e of entries) {
    if (hasValidBase(e)) seen.set(`${e.kind}:${e.sha256}`, (seen.get(`${e.kind}:${e.sha256}`) ?? 0) + 1);
  }
  for (const e of entries) {
    if (!hasValidBase(e) || (seen.get(`${e.kind}:${e.sha256}`) ?? 0) > 1) {
      invalidCount += 1;
      continue;
    }
    const requires: unknown = e.requires;
    const okRequires =
      requires === undefined ||
      (e.kind === "faq" && Array.isArray(requires) && requires.every((r) => typeof r === "string" && SHA256_PATTERN.test(r)));
    if (!okRequires) {
      invalidCount += 1;
      continue;
    }
    if (e.kind === "faq") faqs.set(approvalKey(e), e);
    else menus.set(approvalKey(e), e);
  }
  return { faqs, menus, invalidCount };
}

/** 承認済みの FAQ・メニューが 1 件もないか（空なら一覧を取得しない。設計書 3-1） */
export function hasAnyApproval(approvals: Approvals): boolean {
  return approvals.faqs.size > 0 || approvals.menus.size > 0;
}

export type FaqEntry = {
  row: FaqRow;
  /** N(question) */
  questionKey: string;
  /** 2-2 の「答えてよい条件」をすべて満たす */
  answerable: boolean;
};
export type MenuEntry = {
  row: MenuRow;
  approved: boolean;
};
export type MenuHit = { menu: number; type: "price" | "duration" };

export type CatalogStats = {
  faqCount: number;
  menuCount: number;
  approvedFaqCount: number;
  approvedMenuCount: number;
  /** 2 件以上の FAQ（またはメニュー）に当たるキーの数（登録の誤り） */
  collisionCount: number;
  paraphraseIgnoredCount: number;
  /** 個別判断の語を含むため、決して答えない登録文の数 */
  blockedKeyCount: number;
};

export type CatalogIndex = {
  faqs: readonly FaqEntry[];
  menus: readonly MenuEntry[];
  /** キー → FAQ の番号（重複なし、取得した順） */
  faqKeys: ReadonlyMap<string, readonly number[]>;
  menuKeys: ReadonlyMap<string, readonly MenuHit[]>;
  stats: CatalogStats;
};

function addKey<T>(map: Map<string, T[]>, key: string, value: T, same: (a: T, b: T) => boolean): void {
  const list = map.get(key);
  if (!list) map.set(key, [value]);
  else if (!list.some((v) => same(v, value))) list.push(value);
}

/**
 * LINE の上限（5,000 文字）の確認。数え方（UTF-16 の単位かコードポイントか）は公式資料で未確認のため、
 * 多めに数える UTF-16 の単位（.length）で確かめる（安全側。最終レビュー L-C）
 */
const withinLineLimit = (text: string) => text.trim() !== "" && text.length <= LINE_TEXT_MAX_CHARS;

/** 取得した一覧（DB の並び順のまま）から照合表を作る */
export async function buildCatalogIndex(faqRows: readonly FaqRow[], menuRows: readonly MenuRow[], approvals: Approvals): Promise<CatalogIndex> {
  // メニュー：ハッシュと、同じ名前の有効なメニューの数（requires の判定に使う。設計書 2-2）
  const menuHashes = await Promise.all(menuRows.map((m) => menuContentHash(m)));
  const nameCount = new Map<string, number>();
  for (const m of menuRows) {
    const key = normalizeText(m.name);
    nameCount.set(key, (nameCount.get(key) ?? 0) + 1);
  }
  const menuApproved = (i: number) => findApproval(approvals.menus, menuRows[i].id, menuHashes[i]) !== undefined;
  /** requires の 1 件 → 今の有効なメニュー（承認済み・同じ名前が 1 件だけ）。満たさなければ undefined */
  const requiredMenu = (hash: string): MenuRow | undefined => {
    const i = menuHashes.indexOf(hash);
    if (i < 0) return undefined; // 今回取得した有効なメニューにない（料金・時間の変更・無効化・削除）
    if (!menuApproved(i)) return undefined;
    return nameCount.get(normalizeText(menuRows[i].name)) === 1 ? menuRows[i] : undefined; // 同じ名前の有効な行が 2 件以上なら満たさない
  };

  let paraphraseIgnoredCount = 0;
  let blockedKeyCount = 0;
  const faqKeys = new Map<string, number[]>();
  const faqs: FaqEntry[] = [];
  for (let i = 0; i < faqRows.length; i += 1) {
    const row = faqRows[i];
    const questionKey = normalizeText(row.question);
    const paraphrases = parseParaphrases(row.keywords);
    paraphraseIgnoredCount += paraphrases.ignored;
    const keys = [questionKey, ...paraphrases.valid.map((p) => p.key)].filter((k) => k !== "");
    for (const key of keys) {
      if (containsSensitive(key)) blockedKeyCount += 1;
      addKey(faqKeys, key, i, (a, b) => a === b);
    }
    const entry = findApproval(approvals.faqs, row.id, await faqContentHash(row));
    const linked = (entry?.requires ?? []).map(requiredMenu);
    const answerable =
      entry !== undefined &&
      linked.every((m) => m !== undefined) &&
      menuFactsConsistent(row, linked as MenuRow[], menuRows.map((m) => m.name)) &&
      withinLineLimit(row.answer);
    faqs.push({ row, questionKey, answerable });
  }

  const menuKeys = new Map<string, MenuHit[]>();
  const menus: MenuEntry[] = [];
  for (let i = 0; i < menuRows.length; i += 1) {
    const row = menuRows[i];
    menus.push({ row, approved: menuApproved(i) });
    if (normalizeText(row.name) === "") continue; // 空になる名前は照合表に入れない（設計書 4-3）
    const questions = menuQuestions(row.name);
    for (const [type, list] of [["price", questions.price], ["duration", questions.duration]] as const) {
      for (const q of list) {
        const key = normalizeText(q);
        if (containsSensitive(key)) blockedKeyCount += 1;
        addKey(menuKeys, key, { menu: i, type }, (a, b) => a.menu === b.menu && a.type === b.type);
      }
    }
  }

  let collisionCount = 0;
  for (const list of faqKeys.values()) if (list.length > 1) collisionCount += 1;
  for (const list of menuKeys.values()) if (list.length > 1) collisionCount += 1;

  return {
    faqs,
    menus,
    faqKeys,
    menuKeys,
    stats: {
      faqCount: faqRows.length,
      menuCount: menuRows.length,
      approvedFaqCount: faqs.filter((f) => f.answerable).length,
      approvedMenuCount: menus.filter((m) => m.approved).length,
      collisionCount,
      paraphraseIgnoredCount,
      blockedKeyCount,
    },
  };
}

/** メニューの回答の文（承認済みで、必要な値があり、LINE の上限内のときだけ） */
export function menuAnswerText(entry: MenuEntry, type: MenuHit["type"]): string | null {
  if (!entry.approved) return null;
  const text = type === "price" ? menuPriceText(entry.row) : menuDurationText(entry.row);
  return text !== null && withinLineLimit(text) ? text : null;
}
