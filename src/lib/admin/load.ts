/** 一覧の読み込み（FAQ・メニュー・承認と、その状態）。どれかが失敗したら null（画面に「読み込めません」と出す） */
import { type StatusMaps, computeStatuses } from "./status";
import type { AdminFaq, AdminMenu, AdminRepo, ApprovalRecord } from "./types";

export type Catalog = { faqs: AdminFaq[]; menus: AdminMenu[]; approvals: ApprovalRecord[]; status: StatusMaps };

export async function loadCatalog(repo: AdminRepo): Promise<Catalog | null> {
  const [faqs, menus, approvals] = await Promise.all([repo.listFaqs(), repo.listMenus(), repo.listApprovals()]);
  if (!faqs.ok || !menus.ok || !approvals.ok) return null;
  return { faqs: faqs.data, menus: menus.data, approvals: approvals.data, status: await computeStatuses(faqs.data, menus.data, approvals.data) };
}

export const HANDOFF_REASON_LABELS: Record<string, string> = {
  staff: "自動回答の対象外（スタッフの対応が必要）",
  unavailable: "一時的な不具合で、自動回答できなかった",
  reply_failed: "返信の送信に失敗した",
  not_replied: "時間内に返信できなかった",
};
export const NOTIFY_RESULT_LABELS: Record<string, string> = {
  sent: "送信済み",
  rejected: "送信できず（LINE が受け付けなかった）",
  unknown: "結果不明（届いていない可能性あり）",
  not_sent: "送信せず（時間切れ）",
  pending: "結果未記録",
};
export const BROADCAST_STATUS_LABELS: Record<string, string> = {
  draft: "下書き（未送信）",
  sending: "送信中（結果未記録）",
  sent: "送信済み",
  failed: "送信できず",
  unknown: "結果不明",
};
