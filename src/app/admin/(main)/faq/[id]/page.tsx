import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { STATE_LABELS } from "@/lib/admin/status";
import { positiveInt } from "@/lib/admin/validate";
import { saveFaqAction, setActiveAction } from "../../../actions";
import { FaqForm, SubmitButton } from "../../../_components/client";
import { Card, ErrorBox, Notice, PageTitle, StateBadge, Tag, btn } from "../../../_components/ui";

export default async function EditFaq({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo } = await requireAdmin();
  const id = positiveInt((await params).id);
  if (!id) notFound();
  const sp = await searchParams;
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  const faq = catalog.faqs.find((f) => f.id === id);
  if (!faq) notFound();
  const state = catalog.status.faq.get(id) ?? "unapproved";
  return (
    <>
      <PageTitle back={{ href: "/admin/faq", label: "FAQ の一覧" }}>FAQ の編集</PageTitle>
      <Notice msg={sp.msg} />
      <Card>
        <div className="mb-2 flex flex-wrap gap-1"><StateBadge state={state} />{!faq.active && <Tag>無効</Tag>}</div>
        <p className="mb-3 text-base">{STATE_LABELS[state]}</p>
        <Link href={`/admin/faq/${id}/approve`} className={btn.primary}>{state === "approved" ? "承認の内容を確認する" : "内容を確認して承認する"}</Link>
      </Card>
      <Card><FaqForm key={faq.revision} action={saveFaqAction} faq={faq} /></Card>
      <Card>
        <p className="mb-2 text-base">{faq.active ? "この FAQ を回答の対象から外します。データは消さないため、「有効にする」でいつでも元に戻せます（完全な削除の機能はありません）。" : "この FAQ は無効（回答の対象外）です。「有効にする」で元に戻せます。承認済みであれば、自動回答に使います。"}</p>
        <form action={setActiveAction}>
          <input type="hidden" name="kind" value="faq" />
          <input type="hidden" name="id" value={id} />
          <input type="hidden" name="active" value={faq.active ? "false" : "true"} />
          <SubmitButton variant="secondary">{faq.active ? "無効化（回答対象から外す）" : "有効にする（元に戻す）"}</SubmitButton>
        </form>
      </Card>
    </>
  );
}
