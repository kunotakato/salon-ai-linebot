import { requireAdmin } from "@/lib/admin/session";
import { saveFaqAction } from "../../../actions";
import { FaqForm } from "../../../_components/client";
import { Card, PageTitle } from "../../../_components/ui";

export default async function NewFaq() {
  await requireAdmin();
  return (
    <>
      <PageTitle back={{ href: "/admin/faq", label: "FAQ の一覧" }}>FAQ を追加</PageTitle>
      <Card><FaqForm action={saveFaqAction} /></Card>
    </>
  );
}
