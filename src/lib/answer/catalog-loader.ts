/**
 * Webhook ごとの一覧取得の共有（設計書 3-2）。
 *
 * - Webhook ごとに 1 つ作る。最初に get() が呼ばれたときに FAQ とメニューの一覧を並行して取得し、照合表を作る。
 *   2 回目以降は同じ Promise を返す（並行して呼ばれても、最初の呼び出しで同期的に作るので取得は 1 回だけ）。
 * - タイムアウトは開始の時点で決める（後から待ち始めた処理も、その期限を超えて待たない）。時間が足りなければ開始しない。
 * - get() は例外を投げない。どちらか一方でも失敗すれば ok: false。同じ Webhook の中では取得し直さない。
 * - 承認済み一覧（STEP3-④）：既定は DB（bot_list_approvals）から、FAQ・メニューと並行して毎回取得する。
 *   取得・検証に失敗したら一覧の取得全体を失敗とする（自動回答しない＝安全側）。
 *   approvedEntries を渡した場合だけ、その固定の一覧を使う（テスト用。本番の route は渡さない）。
 */
import { log } from "@/lib/logger";
import type { ApprovalRow, RpcError } from "@/lib/supabase/rpc";
import type { RpcCaller } from "@/lib/webhook/process-reply-event";
import { BUDGET, type TimeBudget } from "@/lib/webhook/time-budget";
import { type Approvals, type CatalogIndex, buildCatalogIndex, hasAnyApproval, loadApprovals } from "./catalog-index";

export type CatalogFailReason =
  | "timeout"
  | "network"
  | "http"
  | "unexpected_response"
  | "rpc_error"
  | "time_budget_exhausted"
  | "index_error";

export type CatalogResult = { ok: true; index: CatalogIndex } | { ok: false; reason: CatalogFailReason };

export type CatalogSource = {
  /** 承認済みの FAQ・メニューが 1 件以上あるか（なければ一覧を取得しない） */
  hasApproved(): boolean;
  get(): Promise<CatalogResult>;
};

/** RpcError.kind → 失敗の理由（設計書 3-2 の表） */
export function catalogFailReason(error: RpcError): CatalogFailReason {
  switch (error.kind) {
    case "timeout":
      return "timeout";
    case "network":
      return "network";
    case "server":
      return "http";
    case "unexpected_response":
      return "unexpected_response";
    default:
      return "rpc_error"; // auth・not_allowed・config・invalid_input
  }
}

/** DB の承認の行 → 承認済み一覧の項目（形式の検証は loadApprovals が行う） */
export function approvalRowsToEntries(rows: readonly ApprovalRow[]): unknown[] {
  return rows.map((r) => ({
    kind: r.kind,
    targetId: r.target_id,
    sha256: r.sha256,
    approvedOn: r.approved_on,
    ...(r.kind === "faq" ? { requires: r.requires ?? [] } : {}),
  }));
}

export function createCatalogLoader(deps: { rpc: RpcCaller; budget: TimeBudget; approvedEntries?: readonly unknown[] }): CatalogSource {
  const fixed: Approvals | undefined = deps.approvedEntries ? loadApprovals(deps.approvedEntries) : undefined;
  let lastApprovals: Approvals | undefined = fixed;
  let pending: Promise<CatalogResult> | undefined;

  const load = async (timeoutMs: number): Promise<CatalogResult> => {
    const [faqs, menus, approvalRows] = await Promise.all([
      deps.rpc("bot_list_active_faqs", {}, timeoutMs),
      deps.rpc("bot_list_active_menus", {}, timeoutMs),
      fixed ? Promise.resolve(undefined) : deps.rpc("bot_list_approvals", {}, timeoutMs),
    ]);
    if (!faqs.ok) return { ok: false, reason: catalogFailReason(faqs.error) };
    if (!menus.ok) return { ok: false, reason: catalogFailReason(menus.error) };
    if (approvalRows && !approvalRows.ok) return { ok: false, reason: catalogFailReason(approvalRows.error) };
    try {
      const approvals = fixed ?? loadApprovals(approvalRowsToEntries(approvalRows?.ok ? approvalRows.data : []));
      lastApprovals = approvals;
      return { ok: true, index: await buildCatalogIndex(faqs.data, menus.data, approvals) };
    } catch {
      return { ok: false, reason: "index_error" };
    }
  };

  /**
   * Webhook ごとの集計の 1 行（イベントごとの ID・内容は出さない。設計書 7 章）。
   * durationMs：一覧の取得と照合表の作成にかかった時間（ミリ秒の整数だけ。②-D4 の計測。開始しなかった場合は 0）
   */
  const report = (result: CatalogResult, startedAtMs: number): CatalogResult => {
    const stats = result.ok ? result.index.stats : undefined;
    log(result.ok ? "info" : "warn", {
      event: "catalog.loaded",
      catalogResult: result.ok ? "ok" : result.reason,
      durationMs: Math.max(0, Math.round(deps.budget.elapsed() - startedAtMs)),
      invalidApprovalCount: lastApprovals?.invalidCount,
      ...(stats ?? {}),
    });
    return result;
  };

  return {
    // DB の場合は取得するまで分からないため true（取得した結果、承認が 0 件なら何にも答えない）
    hasApproved: () => (fixed ? hasAnyApproval(fixed) : true),
    get: () => {
      if (pending) return pending;
      const startedAtMs = deps.budget.elapsed();
      const timeoutMs = deps.budget.timeoutFor(BUDGET.catalogCap, BUDGET.afterCatalogReserve);
      pending =
        timeoutMs === null
          ? Promise.resolve(report({ ok: false, reason: "time_budget_exhausted" }, startedAtMs))
          : load(timeoutMs)
              .catch((): CatalogResult => ({ ok: false, reason: "index_error" }))
              .then((result) => report(result, startedAtMs));
      return pending;
    },
  };
}
