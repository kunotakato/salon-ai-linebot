import Link from "next/link";

/** トップページ：最小の案内（学習用の模擬案件であることの明示と、管理画面への入口だけ） */
export default function Home() {
  return (
    <main className="flex flex-1 items-center justify-center bg-gray-50 px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-gray-200 bg-white p-6 text-center shadow-sm sm:p-8">
        <p className="text-sm font-medium tracking-wide text-emerald-700">LINE 自動応答</p>
        <h1 className="mt-2 text-2xl font-bold leading-snug text-gray-900">美容室向け LINE 自動応答システム</h1>
        <p className="mt-4 text-base leading-relaxed text-gray-600">
          よくある質問に LINE で自動返信し、答えられない問い合わせはスタッフに引き継ぎます。
        </p>
        <p className="mt-4 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">学習用の模擬案件です（架空の店舗）。</p>
        <Link
          href="/admin"
          className="mt-6 flex min-h-12 w-full items-center justify-center rounded-lg bg-emerald-600 px-4 text-base font-semibold text-white hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2"
        >
          管理画面へ
        </Link>
      </div>
    </main>
  );
}
