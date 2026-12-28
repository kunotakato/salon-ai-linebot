/**
 * AI 分類を使った判定（STEP3-③）。
 *
 * 既存の判定（decide.ts：完全一致）で FAQ にもメニューにも**まったく一致しなかった**文だけが対象。
 * 個別判断・あいさつ・長すぎる文・未承認の FAQ への一致・複数一致などで staff になった文は AI に渡さない。
 *
 * 流れ：aiGate（対象外の話題・個人情報のおそれ）→ aiCandidates（キーワードで候補を絞る）→ 時間予算の確認
 *       → Claude が候補の ID を 1 つ選ぶ（または none）→ validateAiChoice → 登録済みの answer を返す。
 * どこかで条件を満たさなければ staff の案内。例外を投げない。
 */
import type { AiErrorReason, FaqClassifier } from "@/lib/ai/faq-classifier";
import { aiCandidates, aiGate, validateAiChoice } from "./ai-gate";
import type { CatalogIndex } from "./catalog-index";
import { normalizeText } from "./core.mjs";
import { STAFF_TEXT } from "./templates";

/** ログに出す AI 分類の結果（固定の値だけ。本文・候補の内容・選んだ ID は出さない） */
export const AI_RESULTS = [
  "selected",
  "none",
  "invalid_id",
  "condition_failed",
  "too_long",
  "excluded",
  "possible_pii",
  "no_candidates",
  "too_many_candidates",
  "time_budget_exhausted",
  "timeout",
  "rate_limited",
  "auth",
  "billing",
  "bad_request",
  "server",
  "network",
  "refusal",
  "invalid_output",
  "unexpected",
] as const;
export type AiResult = (typeof AI_RESULTS)[number];

export type AiDeps = {
  classify: FaqClassifier;
  /** 次の通信に使えるタイムアウト（ms）。null なら AI を呼ばない（返信と記録の時間を残すため） */
  timeoutMs: () => number | null;
  /** 単調増加の時計（所要時間の計測） */
  now: () => number;
};

export type AiDecision = {
  decision: "answer" | "staff";
  text: string;
  aiResult: AiResult;
  aiCandidateCount?: number;
  aiDurationMs?: number;
};

/** 既存の照合で、FAQ にもメニューにも 1 件も一致しなかったか（AI の対象になる唯一の場合） */
export function hasNoMatch(text: string, index: CatalogIndex): boolean {
  const key = normalizeText(text);
  return (index.faqKeys.get(key)?.length ?? 0) === 0 && (index.menuKeys.get(key)?.length ?? 0) === 0;
}

const staff = (aiResult: AiResult, extra: Partial<AiDecision> = {}): AiDecision => ({ decision: "staff", text: STAFF_TEXT, aiResult, ...extra });

export async function decideWithAi(text: string, index: CatalogIndex, ai: AiDeps): Promise<AiDecision> {
  const gate = aiGate(text);
  if (!gate.ok) return staff(gate.reason);
  const candidates = aiCandidates(text, index);
  if (!candidates.ok) return staff(candidates.reason);
  const aiCandidateCount = candidates.indices.length;
  const timeoutMs = ai.timeoutMs();
  if (timeoutMs === null) return staff("time_budget_exhausted", { aiCandidateCount });

  const started = ai.now();
  let result: Awaited<ReturnType<FaqClassifier>>;
  try {
    result = await ai.classify(
      text,
      candidates.indices.map((i) => ({ id: index.faqs[i].row.id, question: index.faqs[i].row.question })),
      timeoutMs,
    );
  } catch {
    result = { kind: "error", reason: "unexpected" };
  }
  const aiDurationMs = Math.max(0, Math.round(ai.now() - started));
  const extra = { aiCandidateCount, aiDurationMs };

  if (result.kind === "error") return staff(result.reason satisfies AiErrorReason, extra);
  if (result.kind === "none") return staff("none", extra);
  const checked = validateAiChoice(result.id, candidates.indices, index);
  if (!checked.ok) return staff(checked.reason, extra);
  return { decision: "answer", text: index.faqs[checked.faqIndex].row.answer, aiResult: "selected", ...extra };
}
