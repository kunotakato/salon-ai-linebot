import { requireAdmin } from "@/lib/admin/session";
import { saveMenuAction } from "../../../actions";
import { MenuForm } from "../../../_components/client";
import { Card, PageTitle } from "../../../_components/ui";

export default async function NewMenu() {
  await requireAdmin();
  return (
    <>
      <PageTitle back={{ href: "/admin/menus", label: "メニューの一覧" }}>メニューを追加</PageTitle>
      <Card><MenuForm action={saveMenuAction} /></Card>
    </>
  );
}
