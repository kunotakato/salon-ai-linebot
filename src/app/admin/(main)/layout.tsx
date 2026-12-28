import Link from "next/link";
import { requireAdmin } from "@/lib/admin/session";

const NAV = [
  { href: "/admin", label: "ホーム" },
  { href: "/admin/inquiries", label: "対応待ち" },
  { href: "/admin/approvals", label: "承認" },
  { href: "/admin/faq", label: "FAQ" },
  { href: "/admin/menus", label: "メニュー" },
  { href: "/admin/broadcasts", label: "配信" },
  { href: "/admin/settings", label: "設定" },
];

export default async function MainLayout({ children }: { children: React.ReactNode }) {
  // 各ページ・各操作でも確かめる（ここは表示の入口）
  await requireAdmin();
  return (
    <>
      <header className="border-b border-gray-200 bg-white">
        <div className="mx-auto w-full max-w-2xl px-3 pt-2">
          <p className="text-base font-bold text-emerald-800">LINE 自動応答 管理画面</p>
          <nav aria-label="メニュー" className="grid grid-cols-3 gap-1 py-2">
            {NAV.map((n) => (
              <Link key={n.href} href={n.href} className="flex min-h-11 items-center justify-center rounded-lg border border-gray-300 bg-gray-50 px-1 text-base font-bold text-gray-800 active:bg-gray-200">
                {n.label}
              </Link>
            ))}
          </nav>
        </div>
      </header>
      <main className="mx-auto w-full max-w-2xl px-3 py-4 break-words">{children}</main>
    </>
  );
}
