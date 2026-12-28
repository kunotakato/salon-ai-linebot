import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { FAQ_CATEGORY_LABELS, type FaqCategory } from "@/lib/admin/types";
import { Card, ErrorBox, PageTitle, StateBadge, Tag, btn } from "../../_components/ui";

export default async function FaqList() {
  const { repo } = await requireAdmin();
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  return (
    <>
      <PageTitle>FAQ（よくある質問）</PageTitle>
      <Link href="/admin/faq/new" className={`${btn.primary} mb-4`}>＋ FAQ を追加する</Link>
      {catalog.faqs.length === 0 && <p>まだ登録がありません。</p>}
      {catalog.faqs.map((f) => (
        <Card key={f.id} className={f.active ? "" : "opacity-70"}>
          <div className="mb-1 flex flex-wrap gap-1">
            <StateBadge state={catalog.status.faq.get(f.id) ?? "unapproved"} />
            {!f.active && <Tag>無効</Tag>}
            <Tag tone="blue">{FAQ_CATEGORY_LABELS[f.category as FaqCategory] ?? f.category}</Tag>
          </div>
          <p className="text-base font-bold">{f.question}</p>
          <p className="mt-1 line-clamp-2 text-sm text-gray-700">{f.answer}</p>
          <Link href={`/admin/faq/${f.id}`} className={`${btn.secondary} mt-3`}>編集・承認</Link>
        </Card>
      ))}
    </>
  );
}
