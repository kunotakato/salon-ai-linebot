import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import type { ApprovalState } from "@/lib/admin/status";
import { Card, ErrorBox, Notice, PageTitle, StateBadge, Tag } from "../../_components/ui";

type Item = { key: string; href: string; title: string; kind: string; state: ApprovalState; active: boolean };
const ORDER: Record<ApprovalState, number> = { stale: 0, unapproved: 1, approved: 2 };

export default async function Approvals({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo } = await requireAdmin();
  const sp = await searchParams;
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  const items: Item[] = [
    ...catalog.faqs.map((f) => ({ key: `f${f.id}`, href: `/admin/faq/${f.id}/approve`, title: f.question, kind: "FAQ", state: catalog.status.faq.get(f.id) ?? "unapproved", active: f.active })),
    ...catalog.menus.map((m) => ({ key: `m${m.id}`, href: `/admin/menus/${m.id}/approve`, title: m.name, kind: "メニュー", state: catalog.status.menu.get(m.id) ?? "unapproved", active: m.active })),
  ].sort((a, b) => Number(b.active) - Number(a.active) || ORDER[a.state] - ORDER[b.state]);
  return (
    <>
      <PageTitle>承認の管理</PageTitle>
      <Notice msg={sp.msg} />
      <p className="mb-3 text-base text-gray-700">承認済みの内容だけを自動で回答します。内容を変えると承認は無効になります（「変更あり」）。</p>
      {items.map((i) => (
        <Link key={i.key} href={i.href} className="block">
          <Card className={`min-h-11 ${i.active ? "" : "opacity-70"}`}>
            <div className="mb-1 flex flex-wrap gap-1"><StateBadge state={i.state} /><Tag tone="blue">{i.kind}</Tag>{!i.active && <Tag>無効</Tag>}</div>
            <p className="text-base font-bold text-gray-900">{i.title}</p>
            <p className="text-sm text-emerald-800 underline">確認・承認する →</p>
          </Card>
        </Link>
      ))}
    </>
  );
}
