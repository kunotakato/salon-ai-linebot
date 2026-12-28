import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { HANDOFF_REASON_LABELS } from "@/lib/admin/load";
import { setHandoffStatusAction } from "../../actions";
import { SubmitButton } from "../../_components/client";
import { Card, ErrorBox, Notice, PageTitle, Tag, formatJst } from "../../_components/ui";

export default async function Inquiries({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo } = await requireAdmin();
  const sp = await searchParams;
  const tab = sp.tab === "done" ? "done" : "open";
  const list = await repo.listHandoffs(tab);
  const tabCls = (on: boolean) => `flex min-h-11 items-center justify-center rounded-lg border-2 text-base font-bold ${on ? "border-emerald-700 bg-emerald-700 text-white" : "border-gray-300 bg-white text-gray-800"}`;
  return (
    <>
      <PageTitle>問い合わせの対応状況</PageTitle>
      <Notice msg={sp.msg} />
      <div className="mb-3 grid grid-cols-2 gap-2">
        <Link href="/admin/inquiries?tab=open" className={tabCls(tab === "open")}>対応待ち</Link>
        <Link href="/admin/inquiries?tab=done" className={tabCls(tab === "done")}>対応済み</Link>
      </div>
      <Card className="bg-sky-50 text-sm">
        お問い合わせの内容は保存していません。受信の日時を目安に、LINE Official Account Manager の「チャット」で確認して返信してください。
        同じ時刻に複数の問い合わせがある場合など、どの会話か特定できないことがあります。
      </Card>
      {!list.ok && <ErrorBox>読み込めませんでした。</ErrorBox>}
      {list.ok && list.data.length === 0 && <p className="text-base">{tab === "open" ? "対応待ちはありません。" : "対応済みの記録はありません。"}</p>}
      {list.ok && list.data.map((h) => (
        <Card key={h.id} className={tab === "open" ? "border-red-300" : ""}>
          <div className="mb-1 flex flex-wrap gap-1">
            {tab === "open" ? <Tag tone="red">対応待ち</Tag> : <Tag>対応済み</Tag>}
            {h.notified_at ? <Tag tone="blue">通知済み</Tag> : <Tag>未通知</Tag>}
          </div>
          <p className="text-base font-bold">受信：{formatJst(h.received_at)}</p>
          <p className="text-base text-gray-800">{HANDOFF_REASON_LABELS[h.reason] ?? "その他"}</p>
          {h.resolved_at && <p className="text-sm text-gray-600">対応済みにした日時：{formatJst(h.resolved_at)}</p>}
          <form action={setHandoffStatusAction} className="mt-3">
            <input type="hidden" name="id" value={h.id} />
            <input type="hidden" name="back" value={tab} />
            <input type="hidden" name="status" value={tab === "open" ? "done" : "open"} />
            <SubmitButton variant={tab === "open" ? "primary" : "secondary"}>{tab === "open" ? "対応済みにする" : "対応待ちに戻す"}</SubmitButton>
          </form>
        </Card>
      ))}
    </>
  );
}
