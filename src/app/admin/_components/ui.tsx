/** 管理画面の共通の部品（サーバー側で描画）。スマホ幅 320px で横にはみ出さないこと、押せる部分は高さ 44px 以上 */
import Link from "next/link";
import type { ReactNode } from "react";
import type { ApprovalState } from "@/lib/admin/status";

export const btn = {
  primary: "inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-emerald-700 px-4 py-2 text-base font-bold text-white active:bg-emerald-800 disabled:opacity-60",
  secondary: "inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-gray-400 bg-white px-4 py-2 text-base font-bold text-gray-800 active:bg-gray-100 disabled:opacity-60",
  danger: "inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-red-600 bg-white px-4 py-2 text-base font-bold text-red-700 active:bg-red-50 disabled:opacity-60",
};

export const inputClass = "block w-full min-h-11 rounded-lg border border-gray-400 bg-white px-3 py-2 text-base text-gray-900";

export function PageTitle({ children, back }: { children: ReactNode; back?: { href: string; label: string } }) {
  return (
    <div className="mb-4">
      {back && (
        <Link href={back.href} className="mb-1 inline-flex min-h-11 items-center text-base text-emerald-800 underline">
          ← {back.label}
        </Link>
      )}
      <h1 className="text-xl font-bold text-gray-900">{children}</h1>
    </div>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`mb-3 rounded-xl border border-gray-200 bg-white p-4 shadow-sm ${className}`}>{children}</div>;
}

const STATE_STYLE: Record<ApprovalState, { label: string; cls: string }> = {
  approved: { label: "承認済み", cls: "bg-emerald-100 text-emerald-900 border-emerald-300" },
  stale: { label: "変更あり・未承認", cls: "bg-amber-100 text-amber-900 border-amber-400" },
  unapproved: { label: "未承認", cls: "bg-gray-100 text-gray-800 border-gray-400" },
};

export function StateBadge({ state }: { state: ApprovalState }) {
  const s = STATE_STYLE[state];
  return <span className={`inline-block rounded-full border px-2 py-0.5 text-sm font-bold ${s.cls}`}>{s.label}</span>;
}

export function Tag({ children, tone = "gray" }: { children: ReactNode; tone?: "gray" | "red" | "blue" }) {
  const cls = tone === "red" ? "bg-red-100 text-red-900 border-red-300" : tone === "blue" ? "bg-sky-100 text-sky-900 border-sky-300" : "bg-gray-100 text-gray-700 border-gray-300";
  return <span className={`inline-block rounded-full border px-2 py-0.5 text-sm font-bold ${cls}`}>{children}</span>;
}

const MESSAGES: Record<string, { text: string; ok: boolean }> = {
  saved: { text: "保存しました。", ok: true },
  approved: { text: "承認しました。この内容で自動回答します。", ok: true },
  revoked: { text: "承認を取り消しました。自動では回答しません。", ok: true },
  activated: { text: "有効にしました。", ok: true },
  deactivated: { text: "無効化しました（回答の対象から外しました）。「有効にする」で元に戻せます。", ok: true },
  handled: { text: "対応済みにしました。", ok: true },
  reopened: { text: "対応待ちに戻しました。", ok: true },
  logged_out: { text: "ログアウトしました。", ok: true },
  error_stale: { text: "内容が変更されたため、承認できませんでした。最新の内容を確認してから、もう一度承認してください。", ok: false },
  error_menu_not_approved: { text: "選んだメニューが承認されていないか、内容が変わっています。先にメニューを承認してください。", ok: false },
  error_menu_required: { text: "料金・所要時間を答える FAQ は、合わせるメニューを 1 つ以上選んでから承認してください（メニューが変わったときに回答を止めるため）。", ok: false },
  error_menu_mismatch: { text: "自動回答で確かめられない料金・時間の書き方です。メニューの名前を文に入れ、金額は「4,400円」、時間は「60分」「2時間半」の形で書いてください。メニューを 1 つ選ぶ場合はその料金・時間と、2 つ以上選ぶ場合は合計（1 つだけ）と一致させ、選んでいないメニューの名前は入れないでください。", ok: false },
  error_not_found: { text: "対象が見つかりません。", ok: false },
  error_denied: { text: "この操作の権限がありません。", ok: false },
  error_invalid: { text: "操作の内容が正しくありません。もう一度お試しください。", ok: false },
  error_duplicate: { text: "同じ内容がすでにあります。", ok: false },
  error_failed: { text: "処理できませんでした。時間をおいてもう一度お試しください。", ok: false },
  // STEP4：お知らせの一斉配信
  broadcast_draft: { text: "下書きを保存しました。まだ送信していません。内容を確認してから送信してください。", ok: true },
  broadcast_sent: { text: "送信しました（LINE が受け付けました）。試験の宛先のスマホで、届いたことを確かめてください。", ok: true },
  broadcast_failed: { text: "LINE が受け付けなかったため、送信されていません。内容と設定を確認し、新しく作り直してください。", ok: false },
  broadcast_unknown: { text: "送信の結果が分かりません（届いている可能性があります）。自動では再送しません。宛先のスマホなどで届いたかを確かめ、下の「確かめた結果を記録する」で記録してください。記録するまで、新しいお知らせは送信できません。", ok: false },
  broadcast_unrecorded_sent: { text: "LINE はお知らせを受け付けました（送信されています）。ただし、その結果を記録できませんでした。もう一度は送らないでください（自動でも再送しません）。この配信は「送信中」のまま残り、時間がたっても自動では元に戻りません。送信の開始から 5 分たつと、この画面に「確かめた結果を記録する」が出ます。記録するまで、新しいお知らせは送信できません。宛先のスマホで届いたことを確かめ、「届いていた」を記録してください。", ok: false },
  broadcast_unrecorded_failed: { text: "LINE がお知らせを受け付けなかったため、送信されていません。ただし、その結果を記録できませんでした。この配信は「送信中」のまま残り、時間がたっても自動では元に戻りません。送信の開始から 5 分たつと、この画面に「確かめた結果を記録する」が出ます。記録するまで、新しいお知らせは送信できません。「届いていなかった」を記録してください。", ok: false },
  broadcast_unrecorded_unknown: { text: "送信の結果が分からず（届いている可能性があります）、その結果も記録できませんでした。自動では再送しません。この配信は「送信中」のまま残り、時間がたっても自動では元に戻りません。送信の開始から 5 分たつと、この画面に「確かめた結果を記録する」が出ます。記録するまで、新しいお知らせは送信できません。宛先のスマホで届いたかを確かめてから記録してください。", ok: false },
  broadcast_off: { text: "配信は停止中のため、送信していません。", ok: false },
  broadcast_confirm: { text: "確認の言葉が入力されていないため、送信していません。", ok: false },
  broadcast_not_draft: { text: "このお知らせは送信済み、または送信中です。もう一度は送信できません。", ok: false },
  broadcast_already_sent: { text: "このお知らせは送信済みです（LINE が受け付けました）。同じお知らせを 2 回は送りません。", ok: true },
  broadcast_busy: { text: "送信中、または結果が分からないお知らせがあるため、送信していません。時間がたっても自動では解除されません。配信の一覧からそのお知らせを開き、届いたかを確かめて記録してください（送信の開始から 5 分たつと記録できます）。", ok: false },
  broadcast_mismatch: { text: "下書きを作った後に宛先の設定が変わったため、送信していません。新しく作り直してください。", ok: false },
  broadcast_quota: { text: "今月の残りの通数が足りないため、送信していません。", ok: false },
  broadcast_quota_unknown: { text: "今月の残りの通数を確かめられないため、送信していません。時間をおいてもう一度お試しください。", ok: false },
  broadcast_audience_unknown: { text: "友だちの数（使う通数の見込み）を確かめられないため、送信していません。LINE の集計が準備できてから、もう一度お試しください。", ok: false },
  broadcast_resolved: { text: "確かめた結果を記録しました（再送はしていません）。", ok: true },
  broadcast_not_resolvable: { text: "このお知らせの結果は記録できません（すでに記録済み、または送信の直後です）。", ok: false },
  broadcast_unverified: { text: "送信の結果を、この画面で確かめられませんでした。成功・失敗のどちらとも限りません。もう一度は送信しないでください（自動でも再送しません）。時間をおいてこの画面を開き直すか、試験の宛先のスマホで届いたかを確かめてください。", ok: false },
};

/** お知らせの状態を DB から読めないとき（エラー・例外）の案内。送信の成功・失敗は断定しない */
export function BroadcastUnreadable({ msg }: { msg?: string | string[] }) {
  return (
    <>
      <Notice msg={msg} />
      <ErrorBox>
        このお知らせの状態を読み込めませんでした。送信されたかどうかは、この画面では確かめられません。もう一度は送信しないでください（自動でも再送しません）。
        時間をおいてこの画面を開き直すと、状態を確かめられます。送信の開始から 5 分たつと、そこで結果を記録できます。届いたかは、試験の宛先のスマホでも確かめられます。
      </ErrorBox>
    </>
  );
}

export function Notice({ msg }: { msg?: string | string[] }) {
  // 一斉配信の送信で DB の操作に失敗したとき（broadcast_error_*）は、共通の error_* の文を使う
  const key = typeof msg === "string" && msg.startsWith("broadcast_error_") ? msg.slice("broadcast_".length) : msg;
  const m = typeof key === "string" ? MESSAGES[key] : undefined;
  if (!m) return null;
  return (
    <div role="status" className={`mb-4 rounded-lg border-2 p-3 text-base font-bold ${m.ok ? "border-emerald-600 bg-emerald-50 text-emerald-900" : "border-red-600 bg-red-50 text-red-900"}`}>
      {m.ok ? "✓ " : "⚠ "}
      {m.text}
    </div>
  );
}

export function ErrorBox({ children }: { children: ReactNode }) {
  return <div role="alert" className="mb-4 rounded-lg border-2 border-red-600 bg-red-50 p-3 text-base text-red-900">{children}</div>;
}

const JST = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
export const formatJst = (iso: string | null) => (iso ? JST.format(new Date(iso)) : "―");

export function PreviewBanner() {
  return (
    <div className="bg-amber-300 px-3 py-1 text-center text-sm font-bold text-amber-950">
      ローカルプレビュー（架空のデータ。実際の DB・LINE には接続していません）
    </div>
  );
}
