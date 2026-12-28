import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { Card, ErrorBox, PageTitle, btn, formatJst } from "../_components/ui";

export default async function Dashboard() {
  const { repo } = await requireAdmin();
  const [catalog, open, notes] = await Promise.all([loadCatalog(repo), repo.listHandoffs("open"), repo.listNotifications()]);
  if (!catalog || !open.ok || !notes.ok) return <ErrorBox>読み込めませんでした。時間をおいて、ページを開き直してください。</ErrorBox>;
  const count = (m: Map<number, string>, s: string, active: (id: number) => boolean) => [...m].filter(([id, v]) => v === s && active(id)).length;
  const faqActive = (id: number) => catalog.faqs.find((f) => f.id === id)?.active === true;
  const menuActive = (id: number) => catalog.menus.find((m) => m.id === id)?.active === true;
  const needApproval =
    count(catalog.status.faq, "stale", faqActive) + count(catalog.status.faq, "unapproved", faqActive) +
    count(catalog.status.menu, "stale", menuActive) + count(catalog.status.menu, "unapproved", menuActive);
  const approved = count(catalog.status.faq, "approved", faqActive) + count(catalog.status.menu, "approved", menuActive);
  const last = notes.data[0];
  return (
    <>
      <PageTitle>ホーム</PageTitle>
      <Card className={open.data.length > 0 ? "border-red-400" : ""}>
        <p className="text-base text-gray-700">対応待ちの問い合わせ</p>
        <p className="my-1 text-3xl font-bold text-red-700">{open.data.length} 件</p>
        <Link href="/admin/inquiries" className={btn.primary}>対応待ちを見る</Link>
      </Card>
      <Card className={needApproval > 0 ? "border-amber-400" : ""}>
        <p className="text-base text-gray-700">承認が必要な内容（有効なもの）</p>
        <p className="my-1 text-3xl font-bold text-amber-700">{needApproval} 件</p>
        <p className="mb-2 text-sm text-gray-600">承認済みで自動回答中：{approved} 件</p>
        <Link href="/admin/approvals" className={btn.secondary}>承認の一覧を見る</Link>
      </Card>
      <Card>
        <p className="text-base text-gray-700">最後のオーナー通知</p>
        <p className="text-base font-bold">{last ? `${formatJst(last.attempted_at)}（${last.result === "sent" ? "送信済み" : "送信を確認できず"}）` : "まだありません"}</p>
      </Card>
    </>
  );
}
