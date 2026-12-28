import type { Metadata, Viewport } from "next";
import { loadAdminConfig } from "@/lib/admin/config";
import { PreviewBanner } from "./_components/ui";

export const metadata: Metadata = {
  title: "管理画面｜LINE 自動応答",
  robots: { index: false, follow: false },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1 };
// Cookie を使うため、常にリクエストごとに描画する（キャッシュしない）
export const dynamic = "force-dynamic";

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const preview = loadAdminConfig().mode === "preview";
  return (
    <div className="min-h-screen w-full bg-gray-50 text-gray-900 [font-family:system-ui,'Hiragino_Sans','Noto_Sans_JP',sans-serif]">
      {preview && <PreviewBanner />}
      {children}
    </div>
  );
}
