import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { STATE_LABELS } from "@/lib/admin/status";
import { positiveInt } from "@/lib/admin/validate";
import { menuDurationText, menuPriceText, menuQuestions } from "@/lib/answer/core.mjs";
import { approveAction, revokeAction } from "../../../../actions";
import { SubmitButton } from "../../../../_components/client";
import { Card, ErrorBox, Notice, PageTitle, StateBadge, btn } from "../../../../_components/ui";

export default async function ApproveMenu({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo } = await requireAdmin();
  const id = positiveInt((await params).id);
  if (!id) notFound();
  const sp = await searchParams;
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  const menu = catalog.menus.find((m) => m.id === id);
  if (!menu) notFound();
  const state = catalog.status.menu.get(id) ?? "unapproved";
  const approval = catalog.approvals.find((a) => a.kind === "menu" && a.target_id === id);
  const price = menuPriceText(menu);
  const duration = menuDurationText(menu);
  const q = menuQuestions(menu.name);
  const warnings: string[] = [];
  if (!menu.active) warnings.push("このメニューは無効です。承認しても、有効にするまで自動回答に使いません。");
  if (/【(架空|テスト用)/.test(menu.name)) warnings.push("メニュー名に【架空】【テスト用】の表示が残っています。");
  return (
    <>
      <PageTitle back={{ href: `/admin/menus/${id}`, label: "編集に戻る" }}>承認の確認（メニュー）</PageTitle>
      <Notice msg={sp.msg} />
      <Card>
        <div className="mb-1"><StateBadge state={state} /></div>
        <p className="text-base">{STATE_LABELS[state]}</p>
      </Card>
      <Card>
        <h2 className="text-base font-bold">料金を聞かれたとき（例：「{q.price[0]}」）</h2>
        <p className="mt-1 whitespace-pre-wrap rounded-lg border-2 border-emerald-600 bg-emerald-50 p-3 text-base">{price ?? "（料金が未設定のため答えません）"}</p>
        <h2 className="mt-3 text-base font-bold">所要時間を聞かれたとき（例：「{q.duration[0]}」）</h2>
        <p className="mt-1 whitespace-pre-wrap rounded-lg border-2 border-emerald-600 bg-emerald-50 p-3 text-base">{duration ?? "（所要時間が未設定のため答えません）"}</p>
        {menu.conditions && <p className="mt-2 text-sm text-gray-700">条件・注意：{menu.conditions}（この文はお客様には送りません）</p>}
      </Card>
      {warnings.length > 0 && (
        <Card className="border-amber-400 bg-amber-50">
          <p className="font-bold">確認してください</p>
          <ul className="list-disc pl-5 text-base">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </Card>
      )}
      <Card>
        <form action={approveAction}>
          <input type="hidden" name="kind" value="menu" />
          <input type="hidden" name="id" value={menu.id} />
          <input type="hidden" name="revision" value={menu.revision} />
          <SubmitButton pendingText="承認しています…">この内容で承認する</SubmitButton>
        </form>
        {approval && (
          <form action={revokeAction} className="mt-3">
            <input type="hidden" name="kind" value="menu" />
            <input type="hidden" name="id" value={menu.id} />
            <SubmitButton variant="secondary" pendingText="取り消しています…">承認を取り消す（自動回答を止める）</SubmitButton>
          </form>
        )}
        <Link href={`/admin/menus/${id}`} className={`${btn.secondary} mt-3`}>承認せずに戻る</Link>
      </Card>
    </>
  );
}
