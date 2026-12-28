/**
 * 管理画面（/admin）だけに適用する Proxy（Next.js 16。旧 middleware）。
 * - Supabase のセッション（Cookie）の更新（Server Component は Cookie を書けないため。Supabase 公式の Next.js の手順）。
 * - キャッシュ禁止・埋め込み禁止などのヘッダー。
 * 認証・権限の判断はここではしない（各ページ・各 Server Action の requireAdmin で毎回確かめる）。
 * Webhook（/api/webhook）には適用しない。
 */
import { type NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { loadAdminConfig } from "@/lib/admin/config";

function secure(res: NextResponse): NextResponse {
  res.headers.set("Cache-Control", "no-store");
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("Referrer-Policy", "same-origin");
  return res;
}

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const config = loadAdminConfig();
  if (config.mode !== "supabase") return secure(response);
  try {
    const supabase = createServerClient(config.url, config.publishableKey, {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list) => {
          for (const { name, value } of list) request.cookies.set(name, value);
          response = NextResponse.next({ request });
          for (const { name, value, options } of list) response.cookies.set(name, value, options);
        },
      },
      global: { fetch: (input, init) => fetch(input, { ...init, redirect: "error" }) },
    });
    // トークンの確認と、期限切れのときの更新（結果は使わない。判断は各ページで行う）
    await supabase.auth.getClaims();
  } catch {
    // 更新に失敗しても、各ページの確認でログイン画面に移る
  }
  return secure(response);
}

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
