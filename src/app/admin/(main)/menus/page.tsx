import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { menuDurationText, menuPriceText } from "@/lib/answer/core.mjs";
import { Card, ErrorBox, PageTitle, StateBadge, Tag, btn } from "../../_components/ui";

export default async function MenuList() {
  const { repo } = await requireAdmin();
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  return (
    <>
      <PageTitle>メニュー・料金・所要時間</PageTitle>
      <Link href="/admin/menus/new" className={`${btn.primary} mb-4`}>＋ メニューを追加する</Link>
      {catalog.menus.map((m) => (
        <Card key={m.id} className={m.active ? "" : "opacity-70"}>
          <div className="mb-1 flex flex-wrap gap-1">
            <StateBadge state={catalog.status.menu.get(m.id) ?? "unapproved"} />
            {!m.active && <Tag>無効</Tag>}
          </div>
          <p className="text-base font-bold">{m.name}</p>
          <p className="text-sm text-gray-700">{menuPriceText(m) ?? "料金：未設定（答えない）"}</p>
          <p className="text-sm text-gray-700">{menuDurationText(m) ?? "所要時間：未設定（答えない）"}</p>
          <Link href={`/admin/menus/${m.id}`} className={`${btn.secondary} mt-3`}>編集・承認</Link>
        </Card>
      ))}
    </>
  );
}
