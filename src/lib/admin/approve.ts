/**
 * 承認の手順（STEP3-④ F2）。
 * 1. 対象の行を**サーバー側で DB から読み直す**（画面・ブラウザから送られた内容やハッシュは使わない）。
 * 2. 確認画面で表示した版（expectedRevision）と今の版が一致することを確かめる（違えば「内容が変わった」で中止）。
 * 3. 読み直した行からハッシュを計算する。FAQ の関連メニューは、今の内容で承認済み・有効なものだけを受け付け、
 *    そのハッシュを requires にする。
 * 4. DB の admin_approve を呼ぶ。DB 側でも、行ロックの下で版の一致・関連メニューの承認・管理者であることを確かめる。
 * 承認の後に内容が変わると版が上がり、Bot は自動回答しない（承認し直すまで）。
 */
import { menuFactsConsistent, needsMenuLink } from "@/lib/answer/catalog-index";
import { faqContentHash, menuContentHash } from "@/lib/answer/core.mjs";
import { computeStatuses } from "./status";
import type { AdminRepo, ContentKind, RepoError } from "./types";

export type ApproveResult = { ok: true } | { ok: false; error: RepoError | "menu_not_approved" | "menu_required" | "menu_mismatch" };

export { needsMenuLink };

export async function approveContent(
  repo: AdminRepo,
  req: { kind: ContentKind; id: number; expectedRevision: number; requireMenuIds: number[] },
): Promise<ApproveResult> {
  if (req.kind === "menu") {
    if (req.requireMenuIds.length > 0) return { ok: false, error: "invalid" };
    const row = await repo.getMenu(req.id);
    if (!row.ok) return row;
    if (row.data.revision !== req.expectedRevision) return { ok: false, error: "stale" };
    return repo.approve("menu", row.data.id, row.data.revision, await menuContentHash(row.data), []);
  }

  if (req.requireMenuIds.length > 10 || new Set(req.requireMenuIds).size !== req.requireMenuIds.length) return { ok: false, error: "invalid" };
  const row = await repo.getFaq(req.id);
  if (!row.ok) return row;
  if (row.data.revision !== req.expectedRevision) return { ok: false, error: "stale" };
  // 料金・所要時間の FAQ は、メニューの変更で回答が止まるよう、関連メニューを 1 件以上選ぶ（選ばないと古い値を答え続けるため）
  if (needsMenuLink(row.data) && req.requireMenuIds.length === 0) return { ok: false, error: "menu_required" };

  let requires: string[] = [];
  // 読み取れない金額・時間の表記がある FAQ は、承認しても Bot が答えないため、ここで知らせる
  if (req.requireMenuIds.length === 0 && !menuFactsConsistent(row.data, [])) return { ok: false, error: "menu_mismatch" };
  if (req.requireMenuIds.length > 0) {
    const [menus, approvals] = await Promise.all([repo.listMenus(), repo.listApprovals()]);
    if (!menus.ok) return menus;
    if (!approvals.ok) return approvals;
    const statuses = await computeStatuses([], menus.data, approvals.data);
    requires = [];
    for (const id of req.requireMenuIds) {
      const hash = statuses.menuHash.get(id);
      if (!hash || statuses.approvedMenuHashes.get(hash) !== id) return { ok: false, error: "menu_not_approved" };
      requires.push(hash);
    }
    // 関連メニューの名前が FAQ の文にあり、文の金額・時間が今のメニューの値と一致すること（Bot も回答のたびに同じ確認をする）
    const linked = req.requireMenuIds.map((id) => menus.data.find((m) => m.id === id)!);
    const activeNames = menus.data.filter((m) => m.active).map((m) => m.name);
    if (!menuFactsConsistent(row.data, linked, activeNames)) return { ok: false, error: "menu_mismatch" };
  }
  return repo.approve("faq", row.data.id, row.data.revision, await faqContentHash(row.data), requires);
}
