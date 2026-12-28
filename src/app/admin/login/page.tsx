import { redirect } from "next/navigation";
import { PREVIEW_ACCOUNTS, loadAdminConfig } from "@/lib/admin/config";
import { checkAdmin } from "@/lib/admin/session";
import { loginAction } from "../actions";
import { LoginForm } from "../_components/client";
import { Card, ErrorBox, Notice } from "../_components/ui";

const REASONS: Record<string, string> = {
  login_required: "ログインしてください。",
  expired: "ログインの有効期限が切れました。もう一度ログインしてください。",
  not_admin: "このアカウントには管理画面の権限がありません。",
  unconfigured: "管理画面の設定が完了していません（運用担当者にご連絡ください）。",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  if ((await checkAdmin()).ok) redirect("/admin");
  const reason = typeof sp.reason === "string" ? REASONS[sp.reason] : undefined;
  const preview = loadAdminConfig().mode === "preview";
  return (
    <main className="mx-auto w-full max-w-md px-4 py-8">
      <h1 className="mb-6 text-2xl font-bold">管理画面にログイン</h1>
      <Notice msg={sp.msg} />
      {reason && <ErrorBox>{reason}</ErrorBox>}
      <Card>
        <LoginForm action={loginAction} />
      </Card>
      {preview && (
        <Card className="border-amber-400 bg-amber-50 text-sm">
          <p className="font-bold">プレビュー用の架空のアカウント</p>
          <p className="break-all">管理者：{PREVIEW_ACCOUNTS.admin.email} ／ {PREVIEW_ACCOUNTS.admin.password}</p>
          <p className="break-all">権限なし：{PREVIEW_ACCOUNTS.nonAdmin.email} ／ {PREVIEW_ACCOUNTS.nonAdmin.password}</p>
        </Card>
      )}
    </main>
  );
}
