import { notFound, unstable_rethrow } from "next/navigation";
import {
  BROADCAST_OFF_LABELS, BROADCAST_STUCK_MS, CONFIRM_WORD, CONFIRM_WORD_LIVE, LIVE_AUDIENCE_SHA256,
  broadcastNoticeKey, broadcastResolvable, broadcastSetup, effectiveLimit, liveRequiredCount, recipientsFingerprint,
} from "@/lib/admin/broadcast";
import { BROADCAST_STATUS_LABELS } from "@/lib/admin/load";
import { requireAdmin } from "@/lib/admin/session";
import { positiveInt } from "@/lib/admin/validate";
import { checkBroadcastStatusAction, resolveBroadcastAction, sendBroadcastAction } from "../../../actions";
import { ConfirmSendForm, SubmitButton } from "../../../_components/client";
import { BroadcastUnreadable, Card, ErrorBox, Notice, PageTitle, Tag, formatJst } from "../../../_components/ui";

/**
 * このページの Server Action（送信）の実行時間の上限（秒）。Vercel Hobby の上限 300 秒の範囲。
 * 送信の最長の目安：残りの通数 5 秒＋LINE への送信 10 秒＋DB の操作（通常 1 秒未満を数回）。
 * 時間切れで打ち切られた場合は「送信中」のまま残り、5 分後に手動で結果を記録する（自動の再送・解除はしない）。
 */
export const maxDuration = 60;

/** お知らせの確認と送信（プレビュー・宛先の人数・今月の残りの通数・確認の言葉）と、送信の結果 */
export default async function BroadcastDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { repo, mode } = await requireAdmin();
  const id = positiveInt((await params).id);
  if (!id) notFound();
  const sp = await searchParams;
  // DB の読み取りだけを try で囲む（requireAdmin のログイン画面への移動・notFound は外に置く）。
  // 例外は、エラーを返した場合と同じ扱い（成功・失敗を断定しない案内）。Next.js の制御（redirect・notFound）は妨げない
  let item: Awaited<ReturnType<typeof repo.getBroadcast>> | null;
  try {
    item = await repo.getBroadcast(id);
  } catch (e) {
    unstable_rethrow(e);
    item = null;
  }
  if (item?.ok === false && item.error === "not_found") notFound();
  if (!item?.ok) {
    return (
      <>
        <PageTitle back={{ href: "/admin/broadcasts", label: "配信の一覧" }}>お知らせの結果</PageTitle>
        <BroadcastUnreadable msg={broadcastNoticeKey(sp.msg, null)} />
      </>
    );
  }
  const b = item.data;
  const setup = broadcastSetup(mode);
  const draft = b.status === "draft";
  // 下書きのときだけ、送り先の一致と今月の残りの通数を確かめる（送信のときにも、もう一度確かめる）
  const live = b.target === "live";
  const sameRecipients = live
    ? setup.audience?.target === "live" && b.recipients_sha256 === LIVE_AUDIENCE_SHA256
    : setup.audience?.target === "test" && b.target === "test" && setup.audience.recipients.length === b.recipient_count && recipientsFingerprint(setup.audience.recipients) === b.recipients_sha256;
  const quotaLine = setup.line ?? setup.liveLine;
  const quota = draft && quotaLine && sameRecipients ? await quotaLine.getQuota() : null;
  // 全員への配信：使う通数は、友だち追加の累計＋余裕の見込み（参考値）。確かめられなければ送信できない
  const followers = draft && live && setup.liveLine && sameRecipients ? await setup.liveLine.getFollowers() : null;
  const needed = live ? (followers?.ok ? liveRequiredCount(followers.followers) : null) : b.recipient_count;
  const limit = quota?.ok ? effectiveLimit(quota.limit, setup.cap) : null;
  const remaining = quota?.ok ? (limit === null ? null : limit - quota.used) : undefined;
  const quotaOk = quota?.ok === true && needed !== null && (live ? remaining !== null && remaining !== undefined && remaining >= needed : remaining === null || (remaining !== undefined && remaining >= needed));
  const resolvable = broadcastResolvable(b);
  // URL の知らせを DB の状態と照らし合わせる（成功の知らせは、状態と合うときだけ。src/lib/admin/broadcast.ts）
  const msg = broadcastNoticeKey(sp.msg, b);
  const resolvableAt = b.status === "sending" && b.sending_at ? formatJst(new Date(Date.parse(b.sending_at) + BROADCAST_STUCK_MS).toISOString()) : null;
  return (
    <>
      <PageTitle back={{ href: "/admin/broadcasts", label: "配信の一覧" }}>{draft ? "お知らせの確認と送信" : "お知らせの結果"}</PageTitle>
      <Notice msg={msg} />
      <Card>
        <div className="mb-2 flex flex-wrap gap-1">
          <Tag tone={b.status === "sent" ? "blue" : draft ? "gray" : "red"}>{BROADCAST_STATUS_LABELS[b.status] ?? b.status}</Tag>
          {b.resolved_manually && <Tag>手動で記録</Tag>}
        </div>
        <h2 className="mb-1 text-base font-bold">届く文（このとおりに送られます）</h2>
        <div className="rounded-2xl bg-lime-100 p-3 text-base whitespace-pre-wrap text-gray-900">{b.body}</div>
        <p className="mt-2 text-sm text-gray-600">作成：{formatJst(b.created_at)}・{live ? `友だち全員（作成時の通数の見込み ${b.recipient_count} 通）` : `宛先 ${b.recipient_count} 人（試験の宛先だけ）`}</p>
        {b.sending_at && <p className="text-sm text-gray-600">送信の開始：{formatJst(b.sending_at)}</p>}
        {b.finished_at && <p className="text-sm text-gray-600">結果の記録：{formatJst(b.finished_at)}</p>}
        {b.quota_limit !== null && b.quota_used !== null && <p className="text-sm text-gray-600">送信の前の通数：{b.quota_used} / {b.quota_limit} 通</p>}
      </Card>

      {draft && (
        <Card>
          <h2 className="mb-2 text-base font-bold">送信の前の確認</h2>
          {setup.audience === null ? (
            <ErrorBox>{BROADCAST_OFF_LABELS[setup.reason]}送信できません。</ErrorBox>
          ) : !sameRecipients ? (
            <ErrorBox>下書きを作った後に送り先の設定が変わったため、送信できません。新しく作り直してください。</ErrorBox>
          ) : !quota?.ok ? (
            <ErrorBox>今月の残りの通数を確かめられないため、送信できません。時間をおいて開き直してください。</ErrorBox>
          ) : needed === null ? (
            <ErrorBox>友だちの数（使う通数の見込み）を確かめられないため、送信できません。LINE の集計が準備できてから開き直してください。</ErrorBox>
          ) : (
            <>
              <ul className="mb-3 space-y-1 text-base">
                {live ? (
                  <li className="font-bold">宛先：友だち全員（ブロックしている人には届きません）</li>
                ) : (
                  <li>宛先：試験の宛先 {b.recipient_count} 人{setup.preview && "（プレビュー：架空。実際には送信しません）"}</li>
                )}
                <li>使う通数：{live ? `最大 約 ${needed} 通（前日までの友だち追加の累計＋余裕。参考値）` : `${needed} 通`}</li>
                <li>今月の残り：{remaining === null || remaining === undefined ? "上限なし" : `${remaining} 通（上限 ${limit} 通・使用 ${quota.used} 通。概算）`}</li>
                {setup.cap !== null && <li className="text-sm text-gray-700">上限には、LINE のプランの上限と、月の送信数の上限（予算 {setup.cap} 通）の小さい方を使います。</li>}
              </ul>
              {quotaOk ? (
                <ConfirmSendForm action={sendBroadcastAction} checkStatus={checkBroadcastStatusAction} id={b.id} word={live ? CONFIRM_WORD_LIVE : CONFIRM_WORD} />
              ) : (
                <ErrorBox>今月の残りの通数が足りないため、送信できません。</ErrorBox>
              )}
              <p className="mt-3 text-sm text-gray-700">送信は 1 回だけです。結果が分からないときも、自動では再送しません。そのときは、届いたかを確かめて記録するまで、新しいお知らせは送信できません。</p>
            </>
          )}
        </Card>
      )}

      {b.status === "sending" && !resolvable && (
        <Card className="border-red-300">
          <h2 className="mb-1 text-base font-bold">送信の結果がまだ記録されていません</h2>
          <p className="text-sm text-gray-700">
            時間がたっても自動では元に戻らず、自動での再送もしません。{resolvableAt ? `${resolvableAt} 以降（送信の開始から 5 分後）に` : "送信の開始から 5 分たつと、"}この画面を開き直すと、確かめた結果を記録できます。記録するまで、新しいお知らせは送信できません。
          </p>
        </Card>
      )}

      {resolvable && (
        <Card className="border-red-300">
          <h2 className="mb-1 text-base font-bold">確かめた結果を記録する</h2>
          <p className="mb-3 text-sm text-gray-700">
            届いたかどうかを、試験の宛先のスマホ、または LINE Official Account Manager で確かめてから記録してください。記録するだけで、再送はしません。
            記録するまで、新しいお知らせは送信できません（時間がたっても自動では解除されません）。
          </p>
          <form action={resolveBroadcastAction} className="space-y-3">
            <input type="hidden" name="id" value={b.id} />
            <SubmitButton name="result" value="sent" variant="secondary">届いていた（送信済みとして記録）</SubmitButton>
            <SubmitButton name="result" value="failed" variant="secondary">届いていなかった（送信できずとして記録）</SubmitButton>
          </form>
        </Card>
      )}
    </>
  );
}
