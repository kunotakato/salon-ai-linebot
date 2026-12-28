/**
 * 承認の状態（管理画面の表示用）。Bot と同じハッシュ（core.mjs）で、今の内容と承認を照合する。
 * - approved：今の版・今の内容のハッシュで承認済み（FAQ は関連メニューも今の内容で承認済み）
 * - stale：承認はあるが、その後に内容（または関連メニューの料金など）が変わった＝承認し直すまで自動回答しない
 * - unapproved：承認していない（取り消した場合を含む）
 * 自動回答するかどうかの最終の判断は Bot 側（DB の版の絞り込み＋ハッシュの照合）。ここは表示のため。
 */
import { faqContentHash, menuContentHash } from "@/lib/answer/core.mjs";
import type { AdminFaq, AdminMenu, ApprovalRecord } from "./types";

export type ApprovalState = "approved" | "stale" | "unapproved";

export type StatusMaps = {
  faq: Map<number, ApprovalState>;
  menu: Map<number, ApprovalState>;
  /** 今の内容で承認済み・有効なメニューのハッシュ → メニューの ID（FAQ の関連メニューの選択に使う） */
  approvedMenuHashes: Map<string, number>;
  menuHash: Map<number, string>;
};

export async function computeStatuses(faqs: readonly AdminFaq[], menus: readonly AdminMenu[], approvals: readonly ApprovalRecord[]): Promise<StatusMaps> {
  const byKey = new Map(approvals.map((a) => [`${a.kind}:${a.target_id}`, a]));
  const menu = new Map<number, ApprovalState>();
  const menuHash = new Map<number, string>();
  const approvedMenuHashes = new Map<string, number>();
  for (const m of menus) {
    const hash = await menuContentHash(m);
    menuHash.set(m.id, hash);
    const a = byKey.get(`menu:${m.id}`);
    const state: ApprovalState = !a ? "unapproved" : a.revision === m.revision && a.sha256 === hash ? "approved" : "stale";
    menu.set(m.id, state);
    if (state === "approved" && m.active) approvedMenuHashes.set(hash, m.id);
  }
  const faq = new Map<number, ApprovalState>();
  for (const f of faqs) {
    const a = byKey.get(`faq:${f.id}`);
    if (!a) {
      faq.set(f.id, "unapproved");
      continue;
    }
    const ok = a.revision === f.revision && a.sha256 === (await faqContentHash(f)) && a.requires.every((h) => approvedMenuHashes.has(h));
    faq.set(f.id, ok ? "approved" : "stale");
  }
  return { faq, menu, approvedMenuHashes, menuHash };
}

export const STATE_LABELS: Record<ApprovalState, string> = {
  approved: "承認済み（自動で回答）",
  stale: "変更あり・未承認（回答停止中）",
  unapproved: "未承認（自動では回答しない）",
};
