/**
 * STEP4 FR-04：お知らせの確認の画面（/admin/broadcasts/[id]）で、DB を読めないときの案内と、URL の知らせの照合。
 * 画面のコンポーネントを呼び、返った要素を react-dom/server で HTML にして確かめる。DB・LINE には接続しない（repo は模擬）。
 * 確かめること：
 * - getBroadcast がエラーを返した場合も、例外を投げた場合も、成功・失敗を断定しない案内を出す
 * - not_found は 404（notFound）、未ログインはログイン画面への移動（redirect）を妨げない
 * - DB を読めても、状態と合わない成功の知らせは出さない
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BroadcastItem } from "@/lib/admin/types";

class NextControl extends Error {
  constructor(public url: string) {
    super(`next:${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new NextControl(url);
  },
  notFound: () => {
    throw new NextControl("404");
  },
  // Next.js と同じく、Next.js の制御のエラーだけを投げ直す
  unstable_rethrow: (e: unknown) => {
    if (e instanceof NextControl) throw e;
  },
  useRouter: () => ({ refresh: () => {} }),
}));

const ctl = vi.hoisted(() => ({
  login: true,
  getBroadcast: (async () => ({ ok: false, error: "failed" })) as (id: number) => Promise<unknown>,
}));
vi.mock("@/lib/admin/session", () => ({
  requireAdmin: async () => {
    if (!ctl.login) throw new NextControl("/admin/login?reason=login_required");
    return { mode: "preview", repo: { getBroadcast: (id: number) => ctl.getBroadcast(id) } };
  },
}));

const { default: BroadcastDetail } = await import("@/app/admin/(main)/broadcasts/[id]/page");

async function render(msg?: string, id = "7"): Promise<string> {
  const el = await BroadcastDetail({ params: Promise.resolve({ id }), searchParams: Promise.resolve(msg ? { msg } : {}) });
  return renderToStaticMarkup(el);
}

const GUIDE = "このお知らせの状態を読み込めませんでした。";
const UNVERIFIED = "送信の結果を、この画面で確かめられませんでした。";
// 送信の成功・失敗・受付・拒否を断定する文（DB を読めないときに出してはいけない）
const ASSERTIVE = ["送信しました", "LINE が受け付けました", "LINE はお知らせを受け付けました", "受け付けなかった", "送信されていません", "送信済みです", "記録しました"];
const MSGS = ["broadcast_sent", "broadcast_already_sent", "broadcast_resolved", "broadcast_failed", "broadcast_unknown", "broadcast_unrecorded_sent", "broadcast_unrecorded_failed", "broadcast_unrecorded_unknown", "broadcast_error_failed", undefined];

function item(over: Partial<BroadcastItem>): BroadcastItem {
  return {
    id: 7,
    body: "架空のお知らせ",
    target: "test",
    recipient_count: 2,
    recipients_sha256: "0".repeat(64),
    status: "draft",
    quota_limit: null,
    quota_used: null,
    http_status: null,
    resolved_manually: false,
    created_at: "2026-12-26T00:00:00.000Z",
    sending_at: null,
    finished_at: null,
    ...over,
  };
}

beforeEach(() => {
  ctl.login = true;
});

describe("確認の画面：DB を読めないとき", () => {
  const cases: [string, () => Promise<unknown>][] = [
    ["エラーを返す", async () => ({ ok: false, error: "failed" })],
    ["エラーを返す（denied）", async () => ({ ok: false, error: "denied" })],
    ["例外を投げる", async () => {
      throw new Error("db down");
    }],
  ];
  for (const [name, impl] of cases) {
    for (const msg of MSGS) {
      it(`${name}・msg=${msg ?? "なし"}：案内を出し、成功・失敗を断定しない`, async () => {
        ctl.getBroadcast = impl;
        const html = await render(msg);
        expect(html).toContain(GUIDE);
        expect(html).toContain("もう一度は送信しないでください（自動でも再送しません）");
        if (msg) expect(html).toContain(UNVERIFIED);
        for (const s of ASSERTIVE) expect(html).not.toContain(s);
        // 送信のフォームは出さない
        expect(html).not.toContain("この内容で送信する");
      });
    }
  }

  it("not_found：404（notFound）にする", async () => {
    ctl.getBroadcast = async () => ({ ok: false, error: "not_found" });
    await expect(render("broadcast_sent")).rejects.toMatchObject({ url: "404" });
  });

  it("番号が正しくない：DB を読まずに 404", async () => {
    const spy = vi.fn(async () => ({ ok: false, error: "failed" }));
    ctl.getBroadcast = spy;
    await expect(render("broadcast_sent", "abc")).rejects.toMatchObject({ url: "404" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("未ログイン：ログイン画面への移動を妨げない（DB は読まない）", async () => {
    ctl.login = false;
    const spy = vi.fn(async () => ({ ok: false, error: "failed" }));
    ctl.getBroadcast = spy;
    await expect(render("broadcast_sent")).rejects.toMatchObject({ url: "/admin/login?reason=login_required" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("読み取りの中で Next.js の制御（redirect）が起きた：案内に変えず、そのまま投げ直す", async () => {
    ctl.getBroadcast = async () => {
      throw new NextControl("/admin/login?reason=expired");
    };
    await expect(render("broadcast_sent")).rejects.toMatchObject({ url: "/admin/login?reason=expired" });
  });
});

describe("確認の画面：DB を読めたとき（URL の知らせを状態と照合）", () => {
  it("下書きなのに msg=broadcast_sent：成功を出さず「確かめられない」", async () => {
    ctl.getBroadcast = async () => ({ ok: true, data: item({ status: "draft" }) });
    const html = await render("broadcast_sent");
    expect(html).toContain(UNVERIFIED);
    expect(html).not.toContain("送信しました");
  });

  it("送信済みで msg=broadcast_sent：成功を出す", async () => {
    ctl.getBroadcast = async () => ({ ok: true, data: item({ status: "sent", sending_at: "2026-12-26T00:00:01.000Z", finished_at: "2026-12-26T00:00:02.000Z" }) });
    const html = await render("broadcast_sent");
    expect(html).toContain("送信しました（LINE が受け付けました）");
    expect(html).not.toContain(UNVERIFIED);
    expect(html).not.toContain("この内容で送信する");
  });

  it("送信済みなのに msg=broadcast_failed：送信失敗を出さない", async () => {
    ctl.getBroadcast = async () => ({ ok: true, data: item({ status: "sent", sending_at: "2026-12-26T00:00:01.000Z", finished_at: "2026-12-26T00:00:02.000Z" }) });
    const html = await render("broadcast_failed");
    expect(html).toContain(UNVERIFIED);
    expect(html).not.toContain("受け付けなかった");
  });

  it("送信中で msg=broadcast_unrecorded_sent：受付を断定しない知らせにする", async () => {
    ctl.getBroadcast = async () => ({ ok: true, data: item({ status: "sending", sending_at: new Date().toISOString() }) });
    const html = await render("broadcast_unrecorded_sent");
    expect(html).toContain("送信の結果が分からず");
    expect(html).not.toContain("LINE はお知らせを受け付けました");
  });
});
