import { requireAdmin } from "@/lib/admin/session";
import { NOTIFY_RESULT_LABELS } from "@/lib/admin/load";
import { ownerIdState } from "@/lib/notify/config";
import { logoutAction } from "../../actions";
import { SubmitButton } from "../../_components/client";
import { Card, PageTitle, formatJst } from "../../_components/ui";

export default async function Settings() {
  const { repo, mode } = await requireAdmin();
  const notes = await repo.listNotifications();
  const owner = mode === "preview" ? "ok" : ownerIdState();
  return (
    <>
      <PageTitle>設定</PageTitle>
      <Card>
        <h2 className="text-base font-bold">オーナーへの LINE 通知</h2>
        <p className="mt-1 text-base">
          通知先：{owner === "ok" ? "設定済み" : "未設定（通知しません。対応待ちの記録は残ります）"}
          {mode === "preview" && "（プレビューの架空の表示）"}
        </p>
        <p className="mt-1 text-sm text-gray-700">
          自動で回答できなかった問い合わせがあると、1 時間に 1 回まで、決まった文でお知らせします（お客様の内容は含めません）。
          通知されなかった分も「対応待ち」に残ります。通知先の変更は運用担当者が行います。
        </p>
        <h3 className="mt-3 text-base font-bold">最近の通知</h3>
        {!notes.ok && <p>読み込めませんでした。</p>}
        {notes.ok && notes.data.length === 0 && <p>まだありません。</p>}
        {notes.ok && (
          <ul className="mt-1 space-y-1 text-base">
            {notes.data.slice(0, 5).map((n) => (
              <li key={n.attempted_at}>{formatJst(n.attempted_at)}：{NOTIFY_RESULT_LABELS[n.result] ?? n.result}（未対応 {n.open_count} 件）</li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <h2 className="text-base font-bold">ログイン</h2>
        <p className="mb-3 mt-1 text-sm text-gray-700">共用の端末では、使い終わったら必ずログアウトしてください。ログインから 12 時間たつと、もう一度ログインが必要です。</p>
        <form action={logoutAction}>
          <SubmitButton variant="secondary" pendingText="ログアウトしています…">ログアウト</SubmitButton>
        </form>
      </Card>
    </>
  );
}
