import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { usageSource, usageSummary } from "@/lib/admin/broadcast";
import { Card, ErrorBox, PageTitle, btn, formatJst } from "../_components/ui";

export default async function Dashboard() {
  const { repo, mode } = await requireAdmin();
  // 今月の LINE の送信数（読み取りだけ。取得できなくても他の表示は続ける）
  const usageSrc = usageSource(mode);
  const [catalog, open, notes, quota] = await Promise.all([
    loadCatalog(repo), repo.listHandoffs("open"), repo.listNotifications(), usageSrc ? usageSrc.getQuota() : Promise.resolve(null),
  ]);
  const usage = usageSummary(quota, usageSrc?.cap ?? null);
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
      <Card className={usage.state === "over" ? "border-red-400" : usage.state === "warn" ? "border-amber-400" : ""}>
        <p className="text-base text-gray-700">今月の LINE の送信数（通知・配信。返信は数えません）</p>
        {usage.state === "unknown" ? (
          <p className="text-base font-bold text-red-800">{usageSrc?.capInvalid ? "月の送信数の上限（予算）の設定が正しくありません。" : "確かめられませんでした（時間をおいて開き直してください）。"}</p>
        ) : (
          <>
            <p className="my-1 text-2xl font-bold">{usage.used} 通{usage.limit !== null && ` / ${usage.limit} 通`}</p>
            <p className="text-sm text-gray-600">
              {usage.remaining === null ? "上限なし（LINE のプランの上限もアプリの上限も未設定）" : `残り ${usage.remaining} 通`}
              {usage.cap !== null && `（LINE の上限 ${usage.lineLimit ?? "なし"}・アプリの上限（予算）${usage.cap} 通の小さい方）`}。数は LINE の概算です。
            </p>
            {usage.state === "warn" && <p className="mt-1 text-base font-bold text-amber-800">残りが少なくなっています（上限の 20% 以下）。お知らせの配信は控えてください。</p>}
            {usage.state === "over" && <p className="mt-1 text-base font-bold text-red-800">今月の上限に達しました。お知らせは送信できません。オーナーへの通知も届かない場合があります。</p>}
          </>
        )}
      </Card>
      <Card>
        <p className="text-base text-gray-700">最後のオーナー通知</p>
        <p className="text-base font-bold">{last ? `${formatJst(last.attempted_at)}（${last.result === "sent" ? "送信済み" : "送信を確認できず"}）` : "まだありません"}</p>
      </Card>
    </>
  );
}
