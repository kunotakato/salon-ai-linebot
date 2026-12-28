import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // tsconfig の "@/*" → "./src/*" と同じ対応（追加の依存なしで設定）
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // "server-only" は Next.js 同梱の印（クライアントから読み込むとビルドエラー）。
      // テスト（Node.js）ではサーバー側として扱い、Next.js 同梱の空のモジュールに置き換える（追加の依存なし）
      "server-only": fileURLToPath(new URL("./node_modules/next/dist/compiled/server-only/empty.js", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    // テストごとにモック・グローバル・環境変数を元に戻す
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
  },
});
