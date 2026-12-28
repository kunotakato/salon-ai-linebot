import Link from "next/link";
import { BROADCAST_OFF_LABELS, broadcastSetup } from "@/lib/admin/broadcast";
import { BROADCAST_STATUS_LABELS } from "@/lib/admin/load";
import { requireAdmin } from "@/lib/admin/session";
import { Card, ErrorBox, Notice, PageTitle, Tag, btn, formatJst } from "../../_components/ui";

/** お知らせの一斉配信（STEP4 FR-04）：配信の一覧（履歴） */
export default async function Broadcasts({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo, mode } = await requireAdmin();
  const sp = await searchParams;
  const setup = broadcastSetup(mode);
  const list = await repo.listBroadcasts();
  return (
    <>
      <PageTitle>お知らせの配信</PageTitle>
      <Notice msg={sp.msg} />
      <Card className={setup.audience ? "bg-sky-50" : "border-red-300 bg-red-50"}>
        {setup.audience === null ? (
          <p className="text-base font-bold text-red-900">{BROADCAST_OFF_LABELS[setup.reason]}</p>
        ) : setup.audience.target === "live" ? (
          <p className="text-base">送り先：友だち全員（月の送信数の上限 {setup.cap} 通の範囲で送ります）</p>
        ) : (
          <p className="text-base">
            送り先：試験の宛先 {setup.audience.recipients.length} 人だけ（友だち全員には送りません）
            {setup.preview && "（プレビュー：架空の宛先。実際には送信しません）"}
          </p>
        )}
      </Card>
      {setup.audience && <Link href="/admin/broadcasts/new" className={`${btn.primary} mb-4`}>＋ お知らせを作る</Link>}
      {!list.ok && <ErrorBox>読み込めませんでした。</ErrorBox>}
      {list.ok && list.data.length === 0 && <p className="text-base">まだお知らせはありません。</p>}
      {list.ok && list.data.map((b) => (
        <Link key={b.id} href={`/admin/broadcasts/${b.id}`} className="block">
          <Card className={b.status === "unknown" || b.status === "sending" ? "border-red-300" : ""}>
            <div className="mb-1 flex flex-wrap gap-1">
              <Tag tone={b.status === "sent" ? "blue" : b.status === "draft" ? "gray" : "red"}>{BROADCAST_STATUS_LABELS[b.status] ?? b.status}</Tag>
              {b.resolved_manually && <Tag>手動で記録</Tag>}
            </div>
            <p className="line-clamp-2 whitespace-pre-wrap text-base">{b.body}</p>
            <p className="mt-1 text-sm text-gray-600">作成：{formatJst(b.created_at)}・{b.target === "live" ? `友だち全員（見込み ${b.recipient_count} 通）` : `宛先 ${b.recipient_count} 人`}{b.finished_at ? `・結果：${formatJst(b.finished_at)}` : ""}</p>
          </Card>
        </Link>
      ))}
    </>
  );
}
