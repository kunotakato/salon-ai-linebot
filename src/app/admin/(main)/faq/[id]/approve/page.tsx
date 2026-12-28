import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdmin } from "@/lib/admin/session";
import { loadCatalog } from "@/lib/admin/load";
import { needsMenuLink } from "@/lib/admin/approve";
import { STATE_LABELS } from "@/lib/admin/status";
import { FAQ_CATEGORY_LABELS, type FaqCategory } from "@/lib/admin/types";
import { positiveInt } from "@/lib/admin/validate";
import { normalizeText, parseParaphrases } from "@/lib/answer/core.mjs";
import { containsSensitive } from "@/lib/answer/rules";
import { approveAction, revokeAction } from "../../../../actions";
import { SubmitButton } from "../../../../_components/client";
import { Card, ErrorBox, Notice, PageTitle, StateBadge, btn } from "../../../../_components/ui";

export default async function ApproveFaq({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo } = await requireAdmin();
  const id = positiveInt((await params).id);
  if (!id) notFound();
  const sp = await searchParams;
  const catalog = await loadCatalog(repo);
  if (!catalog) return <ErrorBox>読み込めませんでした。</ErrorBox>;
  const faq = catalog.faqs.find((f) => f.id === id);
  if (!faq) notFound();
  const state = catalog.status.faq.get(id) ?? "unapproved";
  const approval = catalog.approvals.find((a) => a.kind === "faq" && a.target_id === id);
  const paraphrases = parseParaphrases(faq.keywords).valid.map((p) => p.raw);
  const approvedMenus = catalog.menus.filter((m) => catalog.status.menu.get(m.id) === "approved" && m.active);
  const required = new Set((approval?.requires ?? []).map((h) => catalog.status.approvedMenuHashes.get(h)).filter((x) => x !== undefined));
  const warnings: string[] = [];
  if (!faq.active) warnings.push("この FAQ は無効です。承認しても、有効にするまで自動回答に使いません。");
  if ([faq.question, ...paraphrases].some((q) => containsSensitive(normalizeText(q)))) warnings.push("質問に個別の判断が必要な語が含まれるため、その質問には自動で答えません。");
  if (/【(架空|テスト用)/.test(faq.answer)) warnings.push("回答に【架空】【テスト用】の表示が残っています。本番の内容か確認してください。");
  const priceFaq = needsMenuLink(faq);
  if (priceFaq && approvedMenus.length === 0) warnings.push("料金・所要時間を答える FAQ です。先に、同じ施術のメニューを承認してください（承認済みのメニューがないため、この FAQ は承認できません）。");
  return (
    <>
      <PageTitle back={{ href: `/admin/faq/${id}`, label: "編集に戻る" }}>承認の確認（FAQ）</PageTitle>
      <Notice msg={sp.msg} />
      <Card>
        <div className="mb-1"><StateBadge state={state} /></div>
        <p className="text-base">{STATE_LABELS[state]}</p>
      </Card>
      <Card>
        <p className="text-sm text-gray-600">分類：{FAQ_CATEGORY_LABELS[faq.category as FaqCategory] ?? faq.category}</p>
        <h2 className="mt-2 text-base font-bold">お客様がこう聞いたとき</h2>
        <ul className="list-disc pl-5 text-base">{[faq.question, ...paraphrases].map((q) => <li key={q}>{q}</li>)}</ul>
        <h2 className="mt-3 text-base font-bold">この文をそのまま送ります</h2>
        <p className="mt-1 whitespace-pre-wrap rounded-lg border-2 border-emerald-600 bg-emerald-50 p-3 text-base">{faq.answer}</p>
        {faq.conditions && <p className="mt-2 text-sm text-gray-700">条件・注意：{faq.conditions}</p>}
        <p className="mt-2 text-sm text-gray-600">言い換えの質問は、AI が登録済みの FAQ から選ぶ場合があります（送るのは上の文だけです）。</p>
      </Card>
      {warnings.length > 0 && (
        <Card className="border-amber-400 bg-amber-50">
          <p className="font-bold">確認してください</p>
          <ul className="list-disc pl-5 text-base">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </Card>
      )}
      <Card>
        <form action={approveAction} className="space-y-3">
          <input type="hidden" name="kind" value="faq" />
          <input type="hidden" name="id" value={faq.id} />
          {/* 表示した版。保存後に別の画面で変更されていれば、サーバーが承認を拒否する */}
          <input type="hidden" name="revision" value={faq.revision} />
          {approvedMenus.length > 0 && (
            <fieldset>
              <legend className="mb-1 text-base font-bold">回答の料金・時間と合わせるメニュー（名前が文にあり、金額・時間が一致するもの）{priceFaq ? "（1 つ以上必須）" : "（任意）"}</legend>
              {approvedMenus.map((m) => (
                <label key={m.id} className="flex min-h-11 items-center gap-3 text-base">
                  <input type="checkbox" name="require_menu" value={m.id} defaultChecked={required.has(m.id)} className="h-6 w-6 shrink-0" />
                  <span>{m.name}</span>
                </label>
              ))}
              <p className="text-sm text-gray-600">選んだメニューの料金・時間が変わると、この FAQ の自動回答も止まります。</p>
            </fieldset>
          )}
          <SubmitButton pendingText="承認しています…">この内容で承認する</SubmitButton>
        </form>
        {approval && (
          <form action={revokeAction} className="mt-3">
            <input type="hidden" name="kind" value="faq" />
            <input type="hidden" name="id" value={faq.id} />
            <SubmitButton variant="secondary" pendingText="取り消しています…">承認を取り消す（自動回答を止める）</SubmitButton>
          </form>
        )}
        <Link href={`/admin/faq/${id}`} className={`${btn.secondary} mt-3`}>承認せずに戻る</Link>
      </Card>
    </>
  );
}
