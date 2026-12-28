/**
 * STEP4 FR-04：お知らせの一斉配信の安全性（設定・LINE の通信・送信の手順・Server Action）。
 * LINE はすべて模擬（fetch の差し替え・架空の通信）。実際の LINE・DB には接続しない。
 * 確かめること：実送信の条件、誤送信の防止（停止中・確認の言葉・宛先の変更・通数）、二重送信の防止、
 * 結果不明で自動再送しないこと、管理者以外の拒否、ログに文・宛先を出さないこと。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---- Cookie と redirect の差し替え（admin-flow.test.ts と同じ） ----
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    getAll: () => [...jar].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (arg: string | { name: string }) => void jar.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
class Redirect extends Error {
  constructor(public url: string) {
    super(`redirect:${url}`);
  }
}
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirect(url);
  },
  notFound: () => {
    throw new Redirect("404");
  },
}));
const sb = vi.hoisted(() => ({ rpcCalls: [] as string[], isAdmin: true }));
vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "u", last_sign_in_at: new Date().toISOString() } }, error: null }),
      signInWithPassword: async () => ({ data: {}, error: null }),
      signOut: async () => ({ error: null }),
    },
    rpc: async (fn: string) => {
      sb.rpcCalls.push(fn);
      return fn === "am_i_admin" ? { data: sb.isAdmin, error: null } : { data: null, error: { code: "42501" } };
    },
  }),
}));

import * as actions from "@/app/admin/actions";
import {
  type BroadcastLine,
  CONFIRM_WORD,
  CONFIRM_WORD_LIVE,
  LIVE_AUDIENCE_SHA256,
  type LiveLine,
  effectiveLimit,
  liveRequiredCount,
  usageSummary,
  PREVIEW_RECIPIENTS,
  broadcastNoticeKey,
  broadcastSetup,
  loadBroadcastConfig,
  parseBroadcastBody,
  recipientsFingerprint,
  sendBroadcast,
} from "@/lib/admin/broadcast";
import { PREVIEW_ACCOUNTS } from "@/lib/admin/config";
import type { BroadcastItem } from "@/lib/admin/types";
import { type FakeStore, createFakeRepo, createFakeStore } from "@/lib/admin/fake-repo";
import { previewStore } from "@/lib/admin/session";
import { broadcastAllText, getFollowerCount, getMessageQuota, jstDate, multicastText } from "@/lib/line/broadcast";
import { log } from "@/lib/logger";
import { capturedLogs, markSensitive } from "../../helpers";

// 架空の宛先（形式だけ正しい。実在しない）
const ID = (n: number) => "U" + n.toString(16).padStart(32, "0");
const A = ID(0xa1);
const B = ID(0xb2);
const C = ID(0xc3);
const TOKEN = "TESTONLY-dummy-broadcast-token-0000";
const PROD = { VERCEL_ENV: "production", VERCEL: "1", NODE_ENV: "production", VERCEL_REGION: "hnd1", BROADCAST_MODE: "test", BROADCAST_TEST_USER_IDS: `${A},${B}`, LINE_CHANNEL_ACCESS_TOKEN: TOKEN };

const form = (o: Record<string, string | undefined>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) f.append(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof Redirect) return e.url;
    throw e;
  }
  return "(no redirect)";
}

/** 模擬の LINE：呼び出しを記録する */
function fakeLine(opts: { quota?: Awaited<ReturnType<BroadcastLine["getQuota"]>>; result?: "sent" | "rejected" | "unknown"; status?: number } = {}) {
  const sends: { to: string[]; text: string; retryKey: string }[] = [];
  let quotaCalls = 0;
  const line: BroadcastLine = {
    getQuota: async () => {
      quotaCalls++;
      return opts.quota ?? { ok: true, limit: 200, used: 10 };
    },
    multicast: async (to, text, retryKey) => {
      sends.push({ to: [...to], text, retryKey });
      return { result: opts.result ?? "sent", status: opts.status ?? (opts.result === "unknown" ? undefined : opts.result === "rejected" ? 400 : 200) };
    },
  };
  return { line, sends, quotaCalls: () => quotaCalls };
}

async function draft(store: FakeStore, recipients: string[], body = "【架空】年末の営業のお知らせです。") {
  const r = await createFakeRepo(store, () => true).createBroadcast(body, recipients.length, recipientsFingerprint(recipients));
  if (!r.ok) throw new Error("draft");
  return r.data.id;
}
const statusOf = (store: FakeStore, id: number) => store.broadcasts.find((b) => b.id === id)?.status;

beforeEach(() => {
  jar.clear();
  sb.rpcCalls.length = 0;
  sb.isAdmin = true;
  (globalThis as { __salonAdminPreview?: unknown }).__salonAdminPreview = undefined;
  vi.stubEnv("ADMIN_PREVIEW", "1");
  for (const k of ["VERCEL_ENV", "VERCEL", "VERCEL_REGION", "BROADCAST_MODE", "BROADCAST_TEST_USER_IDS", "LINE_CHANNEL_ACCESS_TOKEN", "LINE_MONTHLY_MESSAGE_CAP"]) vi.stubEnv(k, undefined as unknown as string);
});

// ===========================================================================
describe("実送信の条件（loadBroadcastConfig・broadcastSetup）", () => {
  it("すべての条件を満たすときだけ test（宛先と通信を返す）", () => {
    const c = loadBroadcastConfig(PROD);
    expect(c).toEqual({ mode: "test", recipients: [A, B], accessToken: TOKEN, cap: null });
  });

  it("VERCEL_ENV が production 以外（未設定・空欄・preview・development・空白付き・大文字）はすべて停止", () => {
    for (const v of [undefined, "", "preview", "development", " production", "production ", "Production", "PRODUCTION", "prod"]) {
      expect(loadBroadcastConfig({ ...PROD, VERCEL_ENV: v }), String(v)).toEqual({ mode: "off", reason: "non_production" });
    }
  });

  it("Vercel の本番の実行環境でない（VERCEL・NODE_ENV・VERCEL_REGION のどれかが違う）はすべて停止（ローカル・next dev を含む）", () => {
    const cases: Record<string, (string | undefined)[]> = {
      VERCEL: [undefined, "", "0", "true", " 1"],
      NODE_ENV: [undefined, "", "development", "test", "Production"],
      VERCEL_REGION: [undefined, "", "  "],
    };
    for (const [k, vs] of Object.entries(cases)) {
      for (const v of vs) expect(loadBroadcastConfig({ ...PROD, [k]: v }), `${k}=${String(v)}`).toEqual({ mode: "off", reason: "non_production" });
    }
    // next dev の典型（VERCEL_ENV だけを本番にしても送らない：M-1）
    expect(loadBroadcastConfig({ ...PROD, VERCEL: undefined, VERCEL_REGION: undefined, NODE_ENV: "development" })).toEqual({ mode: "off", reason: "non_production" });
  });

  it("BROADCAST_MODE が test 以外（未設定・空欄・off・空白付き・大文字）はすべて停止。live は予算の上限の設定がなければ停止", () => {
    const want: Record<string, string> = { "": "off", off: "off", live: "missing_cap", " live": "invalid_mode", LIVE: "invalid_mode", " test": "invalid_mode", "test ": "invalid_mode", TEST: "invalid_mode", broadcast: "invalid_mode" };
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_MODE: undefined })).toEqual({ mode: "off", reason: "off" });
    for (const [v, reason] of Object.entries(want)) expect(loadBroadcastConfig({ ...PROD, BROADCAST_MODE: v }), v).toEqual({ mode: "off", reason });
  });

  it("宛先の誤り（なし・6 件以上・重複・形式外）と、アクセストークンなしは停止", () => {
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: "" }).mode).toBe("off");
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: " , " })).toEqual({ mode: "off", reason: "missing_recipients" });
    const six = [1, 2, 3, 4, 5, 6].map(ID).join(",");
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: six })).toEqual({ mode: "off", reason: "invalid_recipients" });
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: `${A},${A}` })).toEqual({ mode: "off", reason: "invalid_recipients" });
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: `${A},U123` })).toEqual({ mode: "off", reason: "invalid_recipients" });
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: A.toUpperCase() })).toEqual({ mode: "off", reason: "invalid_recipients" });
    expect(loadBroadcastConfig({ ...PROD, LINE_CHANNEL_ACCESS_TOKEN: "" })).toEqual({ mode: "off", reason: "missing_token" });
    // 1 件（単独の動作確認）〜5 件は受け付ける。空白は取り除く
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: ` ${A} ` })).toEqual({ mode: "test", recipients: [A], accessToken: TOKEN, cap: null });
    expect(loadBroadcastConfig({ ...PROD, BROADCAST_TEST_USER_IDS: [1, 2, 3, 4, 5].map(ID).join(",") }).mode).toBe("test");
  });

  it("既定（何も設定しない）は停止", () => {
    expect(loadBroadcastConfig({})).toEqual({ mode: "off", reason: "non_production" });
    expect(broadcastSetup("supabase", {})).toEqual({ audience: null, recipients: null, line: null, liveLine: null, reason: "non_production", cap: null });
  });

  it("プレビューは架空の宛先と架空の通信（本番の設定があっても LINE には接続しない）", async () => {
    const s = broadcastSetup("preview", PROD);
    expect(s.recipients).toEqual(PREVIEW_RECIPIENTS);
    expect(s.line && (await s.line.multicast(PREVIEW_RECIPIENTS, "x", "00000000-0000-4000-8000-000000000001")).result).toBe("sent");
    // setup.ts の fetch の模擬：呼ばれていれば afterEach で失敗する
  });

  it("宛先の指紋は順番によらず、別の人なら変わる", () => {
    expect(recipientsFingerprint([A, B])).toBe(recipientsFingerprint([B, A]));
    expect(recipientsFingerprint([A, B])).not.toBe(recipientsFingerprint([A, C]));
    expect(recipientsFingerprint([A])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("文の検査（空・501 文字以上は拒否、前後の空白は取り除く）", () => {
    expect(parseBroadcastBody(" ").ok).toBe(false);
    expect(parseBroadcastBody(null).ok).toBe(false);
    expect(parseBroadcastBody("あ".repeat(501)).ok).toBe(false);
    expect(parseBroadcastBody("😀".repeat(500))).toEqual({ ok: true, body: "😀".repeat(500) });
    expect(parseBroadcastBody("  お知らせ\r\n2行目  ")).toEqual({ ok: true, body: "お知らせ\n2行目" });
  });
});

// ===========================================================================
describe("LINE の通信（multicastText・getMessageQuota。fetch は模擬）", () => {
  const KEY = "00000000-0000-4000-8000-0000000000aa";

  it("multicast：宛先・文・retry key・Authorization を送り、リダイレクトを許さない", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await multicastText({ to: [A, B], text: "本文", accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: f })).toEqual({ result: "sent", status: 200 });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.line.me/v2/bot/message/multicast");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>)["X-Line-Retry-Key"]).toBe(KEY);
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({ to: [A, B], messages: [{ type: "text", text: "本文" }] });
  });

  it("multicast の結果の分類：2xx だけ sent。409・5xx・通信の失敗は unknown（再試行しない）", async () => {
    const cases: [() => Promise<Response>, string][] = [
      [async () => new Response("", { status: 400 }), "rejected"],
      [async () => new Response("", { status: 401 }), "rejected"],
      [async () => new Response("", { status: 429 }), "rejected"],
      [async () => new Response("", { status: 409 }), "unknown"],
      [async () => new Response("", { status: 500 }), "unknown"],
      [async () => { throw new Error("network"); }, "unknown"],
    ];
    for (const [impl, want] of cases) {
      const f = vi.fn(impl);
      expect((await multicastText({ to: [A], text: "x", accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: f })).result).toBe(want);
      expect(f).toHaveBeenCalledTimes(1);
    }
  });

  it("multicast：宛先・retry key・文が不正なら通信しない", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    const bad = [
      { to: [] as string[] },
      { to: [1, 2, 3, 4, 5, 6].map(ID) },
      { to: [A, A] },
      { to: ["U123"] },
      { retryKey: "not-a-uuid" },
      { text: "" },
      { text: "あ".repeat(501) },
    ];
    for (const b of bad) {
      expect((await multicastText({ to: [A], text: "x", accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: f, ...b })).result).toBe("rejected");
    }
    expect(f).not.toHaveBeenCalled();
  });

  const quotaFetch = (q: unknown, c: unknown, status = 200) =>
    vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/consumption") ? c : q), { status }));

  it("通数：limited・none を読み取る", async () => {
    expect(await getMessageQuota({ accessToken: TOKEN, timeoutMs: 1000, fetchImpl: quotaFetch({ type: "limited", value: 200 }, { totalUsage: 12 }) as unknown as typeof fetch })).toEqual({ ok: true, limit: 200, used: 12 });
    expect(await getMessageQuota({ accessToken: TOKEN, timeoutMs: 1000, fetchImpl: quotaFetch({ type: "none" }, { totalUsage: 3 }) as unknown as typeof fetch })).toEqual({ ok: true, limit: null, used: 3 });
  });

  it("通数を確かめられない（HTTP のエラー・形式の違い・通信の失敗・時間切れ）は ok: false", async () => {
    const bad: (typeof fetch)[] = [
      quotaFetch({ type: "limited", value: 200 }, { totalUsage: 1 }, 500) as unknown as typeof fetch,
      quotaFetch({ type: "limited" }, { totalUsage: 1 }) as unknown as typeof fetch,
      quotaFetch({ type: "limited", value: -1 }, { totalUsage: 1 }) as unknown as typeof fetch,
      quotaFetch({ type: "other", value: 200 }, { totalUsage: 1 }) as unknown as typeof fetch,
      quotaFetch({ type: "limited", value: 200 }, {}) as unknown as typeof fetch,
      quotaFetch({ type: "limited", value: 200 }, { totalUsage: "1" }) as unknown as typeof fetch,
      (async () => new Response("not json", { status: 200 })) as unknown as typeof fetch,
      (async () => { throw new Error("network"); }) as unknown as typeof fetch,
      ((_: unknown, init: RequestInit) => new Promise((_r, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("t", "TimeoutError"))))) as unknown as typeof fetch,
    ];
    for (const f of bad) expect(await getMessageQuota({ accessToken: TOKEN, timeoutMs: 50, fetchImpl: f })).toEqual({ ok: false });
  });
});

// ===========================================================================
describe("送信の手順（sendBroadcast。架空のデータ・模擬の LINE）", () => {
  it("正常：DB の文と retry key で、設定の宛先だけに 1 回送り、送信済みにする", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("sent");
    expect(sends).toHaveLength(1);
    const row = store.broadcasts.find((b) => b.id === id)!;
    expect(sends[0]).toEqual({ to: [A, B], text: row.body, retryKey: row.retryKey });
    expect(row.status).toBe("sent");
    expect([row.quota_limit, row.quota_used]).toEqual([200, 10]);
  });

  it("停止中（宛先・通信が null）：DB にも LINE にも触れない", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const repo = createFakeRepo(store, () => true);
    const spy = vi.spyOn(repo, "getBroadcast");
    const { line, sends, quotaCalls } = fakeLine();
    expect(await sendBroadcast({ repo, recipients: null, line, id, confirm: CONFIRM_WORD })).toBe("off");
    expect(await sendBroadcast({ repo, recipients: [A, B], line: null, id, confirm: CONFIRM_WORD })).toBe("off");
    expect(spy).not.toHaveBeenCalled();
    expect([sends.length, quotaCalls(), statusOf(store, id)]).toEqual([0, 0, "draft"]);
  });

  it("確認の言葉がない・違う：送らない", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    for (const c of [null, "", "配信", "はい", "配信しない"]) {
      expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: [A, B], line, id, confirm: c })).toBe("confirm");
    }
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
  });

  it("下書きの後に、同じ人数の別の人へ宛先が変わった：送らない（アプリと DB の両方で止める）", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const repo = createFakeRepo(store, () => true);
    expect(await sendBroadcast({ repo, recipients: [A, C], line, id, confirm: CONFIRM_WORD })).toBe("mismatch");
    expect(await sendBroadcast({ repo, recipients: [A], line, id, confirm: CONFIRM_WORD })).toBe("mismatch");
    // アプリの確認をすり抜けた場合（DB の開始の関数を直接）：DB の規則でも mismatch
    expect(await repo.beginBroadcast(id, 2, recipientsFingerprint([A, C]), { limit: 200, used: 0 })).toEqual({ ok: true, data: { result: "mismatch" } });
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
    // 宛先の並び順だけの違いは同じ宛先
    expect(await sendBroadcast({ repo, recipients: [B, A], line, id, confirm: CONFIRM_WORD })).toBe("sent");
  });

  it("通数を確かめられない：送らない（下書きのまま）", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine({ quota: { ok: false } });
    expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("quota_unknown");
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
  });

  it("残りの通数が宛先の数より少ない：送らない。ちょうど足りる・上限なしは送る", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id1 = await draft(store, [A, B]);
    const short = fakeLine({ quota: { ok: true, limit: 200, used: 199 } });
    expect(await sendBroadcast({ repo, recipients: [A, B], line: short.line, id: id1, confirm: CONFIRM_WORD })).toBe("quota");
    expect(short.sends).toHaveLength(0);
    // DB の規則でも拒否
    expect(await repo.beginBroadcast(id1, 2, recipientsFingerprint([A, B]), { limit: 200, used: 199 })).toEqual({ ok: true, data: { result: "quota" } });
    const exact = fakeLine({ quota: { ok: true, limit: 200, used: 198 } });
    expect(await sendBroadcast({ repo, recipients: [A, B], line: exact.line, id: id1, confirm: CONFIRM_WORD })).toBe("sent");
    const id2 = await draft(store, [A, B]);
    const none = fakeLine({ quota: { ok: true, limit: null, used: 99999 } });
    expect(await sendBroadcast({ repo, recipients: [A, B], line: none.line, id: id2, confirm: CONFIRM_WORD })).toBe("sent");
  });

  it("二重送信：同じ配信の 2 回目は送らない（not_draft）", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const repo = createFakeRepo(store, () => true);
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("sent");
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("not_draft");
    expect(sends).toHaveLength(1);
  });

  it("二重送信：同じ配信の送信を同時に 2 回（ボタンの連打）→ LINE への送信は 1 回だけ", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const repo = createFakeRepo(store, () => true);
    const r = await Promise.all([1, 2, 3].map(() => sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })));
    expect(r.filter((x) => x === "sent")).toHaveLength(1);
    expect(r.filter((x) => x === "not_draft")).toHaveLength(2);
    expect(sends).toHaveLength(1);
  });

  it("結果不明：自動で再送しない。同じ配信も別の配信も、結果を記録するまで送らない", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const id2 = await draft(store, [A, B]);
    const unknown = fakeLine({ result: "unknown" });
    expect(await sendBroadcast({ repo, recipients: [A, B], line: unknown.line, id, confirm: CONFIRM_WORD })).toBe("unknown");
    expect(unknown.sends).toHaveLength(1);
    expect(statusOf(store, id)).toBe("unknown");
    const ok = fakeLine();
    expect(await sendBroadcast({ repo, recipients: [A, B], line: ok.line, id, confirm: CONFIRM_WORD })).toBe("not_draft");
    expect(await sendBroadcast({ repo, recipients: [A, B], line: ok.line, id: id2, confirm: CONFIRM_WORD })).toBe("busy");
    expect(ok.sends).toHaveLength(0);
    // 確かめた結果を記録（再送はしない）→ 別の配信を送れる
    expect(await repo.resolveBroadcast(id, "sent")).toEqual({ ok: true, data: true });
    expect(store.broadcasts.find((b) => b.id === id)?.resolved_manually).toBe(true);
    expect(ok.sends).toHaveLength(0);
    expect(await sendBroadcast({ repo, recipients: [A, B], line: ok.line, id: id2, confirm: CONFIRM_WORD })).toBe("sent");
    expect(unknown.sends.length + ok.sends.length).toBe(2);
  });

  it("LINE が拒否：failed（送られていない）。新しい送信は止めない", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const rej = fakeLine({ result: "rejected", status: 400 });
    expect(await sendBroadcast({ repo, recipients: [A, B], line: rej.line, id, confirm: CONFIRM_WORD })).toBe("failed");
    expect(store.broadcasts.find((b) => b.id === id)?.http_status).toBe(400);
    expect(await repo.resolveBroadcast(id, "sent")).toEqual({ ok: true, data: false }); // failed は記録の対象外
  });

  it("結果を記録できない（DB の失敗）：unrecorded_sent。記録は 2 回まで・LINE は 1 回。送信中のまま残り、5 分たつまで手動の記録もできない", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const fin = vi.spyOn(repo, "finishBroadcast").mockResolvedValue({ ok: false, error: "failed" });
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("unrecorded_sent");
    expect(fin).toHaveBeenCalledTimes(2);
    fin.mockRestore();
    expect([sends.length, statusOf(store, id)]).toEqual([1, "sending"]);
    expect(await repo.resolveBroadcast(id, "sent")).toEqual({ ok: true, data: false });
    const id2 = await draft(store, [A, B]);
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id: id2, confirm: CONFIRM_WORD })).toBe("busy");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
    expect(await repo.resolveBroadcast(id, "failed")).toEqual({ ok: true, data: true });
    vi.useRealTimers();
    expect(sends).toHaveLength(1);
  });

  it("結果の記録の失敗を、LINE の結果ごとに区別する（拒否・結果不明）。自動の再送なし", async () => {
    for (const [lineResult, want] of [["rejected", "unrecorded_failed"], ["unknown", "unrecorded_unknown"]] as const) {
      const store = createFakeStore();
      const repo = createFakeRepo(store, () => true);
      const id = await draft(store, [A, B]);
      const { line, sends } = fakeLine({ result: lineResult });
      vi.spyOn(repo, "finishBroadcast").mockRejectedValue(new Error("db down"));
      expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe(want);
      expect([sends.length, statusOf(store, id)]).toEqual([1, "sending"]);
    }
  });

  it("結果の記録の例外：DB への記録だけを 1 回やり直し、成功すれば sent（LINE は 1 回）", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const real = repo.finishBroadcast.bind(repo);
    const fin = vi.spyOn(repo, "finishBroadcast").mockRejectedValueOnce(new Error("timeout")).mockImplementation(real);
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("sent");
    expect([fin.mock.calls.length, sends.length, statusOf(store, id)]).toEqual([2, 1, "sent"]);
  });

  it("結果の記録の応答だけが失われた（記録済み）：状態を読んで sent と判定する", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const real = repo.finishBroadcast.bind(repo);
    vi.spyOn(repo, "finishBroadcast").mockImplementationOnce(async (...a) => {
      await real(...a); // DB には記録された
      throw new Error("response lost");
    }).mockImplementation(real); // 2 回目は「送信中ではない」（false）
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("sent");
    expect([sends.length, statusOf(store, id)]).toEqual([1, "sent"]);
  });

  it("記録も状態の読み取りも失敗：unrecorded_sent（成功にしない）", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const { line } = fakeLine();
    vi.spyOn(repo, "finishBroadcast").mockRejectedValue(new Error("db down"));
    const real = repo.getBroadcast.bind(repo);
    vi.spyOn(repo, "getBroadcast").mockImplementationOnce(real).mockRejectedValue(new Error("db down"));
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("unrecorded_sent");
  });

  it("LINE への送信の途中の例外：結果不明（unknown）として記録し、再送しない", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    let calls = 0;
    const line: BroadcastLine = { getQuota: async () => ({ ok: true, limit: 200, used: 10 }), multicast: async () => { calls++; throw new Error("boom"); } };
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("unknown");
    expect([calls, statusOf(store, id)]).toEqual([1, "unknown"]);
  });

  it("送信の前の DB の例外：error_failed で止め、LINE には送らない", async () => {
    const store = createFakeStore();
    const repo = createFakeRepo(store, () => true);
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    vi.spyOn(repo, "getBroadcast").mockRejectedValueOnce(new Error("db down"));
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("error_failed");
    vi.spyOn(repo, "beginBroadcast").mockRejectedValueOnce(new Error("db down"));
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("error_failed");
    expect(sends).toHaveLength(0);
  });

  it("ログ：記録の失敗の 3 種類の結果をそのまま残す（文・宛先は項目にない）", () => {
    capturedLogs.length = 0;
    for (const o of ["unrecorded_sent", "unrecorded_failed", "unrecorded_unknown"] as const) log("warn", { event: "admin.action", adminAction: "broadcast_send", broadcastOutcome: o });
    expect(capturedLogs.map((l) => JSON.parse(l).broadcastOutcome)).toEqual(["unrecorded_sent", "unrecorded_failed", "unrecorded_unknown"]);
  });

  it("確認の画面の知らせ：送信済みの連打の拒否は「送信済み」、送信中・結果不明・送信できずは成功にしない", () => {
    const it_ = (status: BroadcastItem["status"], resolved_manually = false) => ({ status, resolved_manually });
    expect(broadcastNoticeKey("broadcast_not_draft", it_("sent"))).toBe("broadcast_already_sent");
    for (const st of ["sending", "unknown", "failed", "draft"] as const) expect(broadcastNoticeKey("broadcast_not_draft", it_(st))).toBe("broadcast_not_draft");
    expect(broadcastNoticeKey(undefined, it_("sent"))).toBeUndefined();
  });

  it("確認の画面の知らせ：成功の知らせ 4 種類は、DB の状態と合うときだけ出す（URL だけでは成功を表示しない）", () => {
    const ALL = ["draft", "sending", "sent", "failed", "unknown"] as const;
    const it_ = (status: BroadcastItem["status"], resolved_manually = false) => ({ status, resolved_manually });
    for (const st of ALL) {
      expect(broadcastNoticeKey("broadcast_sent", it_(st))).toBe(st === "sent" ? "broadcast_sent" : "broadcast_unverified");
      expect(broadcastNoticeKey("broadcast_already_sent", it_(st))).toBe(st === "sent" ? "broadcast_already_sent" : "broadcast_unverified");
      expect(broadcastNoticeKey("broadcast_draft", it_(st))).toBe(st === "draft" ? "broadcast_draft" : "broadcast_unverified");
      // 記録済み：送信済みか送信できずで、かつ手動で記録したものだけ
      expect(broadcastNoticeKey("broadcast_resolved", it_(st, true))).toBe(st === "sent" || st === "failed" ? "broadcast_resolved" : "broadcast_unverified");
      expect(broadcastNoticeKey("broadcast_resolved", it_(st, false))).toBe("broadcast_unverified");
      // 送信の成功・失敗を言わない知らせ（今回の送信の拒否・結果不明・DB の操作の失敗）は、DB を読めたときはそのまま
      for (const m of ["broadcast_unknown", "broadcast_busy", "broadcast_confirm", "broadcast_error_failed", "broadcast_unrecorded_unknown"]) {
        expect(broadcastNoticeKey(m, it_(st))).toBe(m);
      }
      // broadcast_ で始まらない知らせは変えない
      expect(broadcastNoticeKey("error_failed", it_(st))).toBe("error_failed");
    }
  });

  it("確認の画面の知らせ：送信失敗・記録の失敗の知らせは、DB の状態と矛盾すれば出さない（URL だけで受付・拒否を断定しない）", () => {
    const ALL = ["draft", "sending", "sent", "failed", "unknown"] as const;
    const it_ = (status: BroadcastItem["status"], resolved_manually = false) => ({ status, resolved_manually });
    for (const st of ALL) {
      // 「LINE が受け付けなかった」は、送信できずで手動の記録でないときだけ。送信済み・手動の記録では出さない
      expect(broadcastNoticeKey("broadcast_failed", it_(st, false))).toBe(st === "failed" ? "broadcast_failed" : "broadcast_unverified");
      expect(broadcastNoticeKey("broadcast_failed", it_(st, true))).toBe("broadcast_unverified");
      // 記録の失敗：DB が送信中なら、受付・拒否を言わない知らせに。それ以外は「確かめられない」
      for (const m of ["broadcast_unrecorded_sent", "broadcast_unrecorded_failed"]) {
        expect(broadcastNoticeKey(m, it_(st))).toBe(st === "sending" ? "broadcast_unrecorded_unknown" : "broadcast_unverified");
      }
    }
    // DB が送信できずのとき、成功の知らせは出さない
    for (const m of ["broadcast_sent", "broadcast_already_sent"]) expect(broadcastNoticeKey(m, it_("failed"))).toBe("broadcast_unverified");
  });

  it("確認の画面の知らせ：DB を読めないときは、broadcast_* をすべて「確かめられない」にする（broadcast_error_* も含む）", () => {
    for (const m of ["broadcast_sent", "broadcast_already_sent", "broadcast_resolved", "broadcast_draft", "broadcast_failed", "broadcast_unknown", "broadcast_not_draft", "broadcast_unrecorded_sent", "broadcast_unrecorded_failed", "broadcast_unrecorded_unknown", "broadcast_error_failed", "broadcast_xyz"]) {
      expect(broadcastNoticeKey(m, null)).toBe("broadcast_unverified");
    }
    expect(broadcastNoticeKey("error_not_found", null)).toBe("error_not_found");
    expect(broadcastNoticeKey(undefined, null)).toBeUndefined();
    expect(broadcastNoticeKey(["broadcast_sent", "x"], null)).toEqual(["broadcast_sent", "x"]);
  });

  it("管理者でない：DB の層で拒否し、LINE には送らない", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine();
    const repo = createFakeRepo(store, () => false);
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("error_denied");
    expect(await repo.createBroadcast("x", 1, recipientsFingerprint([A]))).toEqual({ ok: false, error: "denied" });
    expect(await repo.resolveBroadcast(id, "sent")).toEqual({ ok: false, error: "denied" });
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
  });

  it("DB の規則：指紋が形式外・空の下書きと送信の開始は拒否", async () => {
    const repo = createFakeRepo(createFakeStore(), () => true);
    expect(await repo.createBroadcast("x", 1, "")).toEqual({ ok: false, error: "invalid" });
    expect(await repo.createBroadcast("x", 1, "A".repeat(64))).toEqual({ ok: false, error: "invalid" });
    const store = createFakeStore();
    const id = await draft(store, [A]);
    expect(await createFakeRepo(store, () => true).beginBroadcast(id, 1, "", { limit: 200, used: 0 })).toEqual({ ok: false, error: "invalid" });
    expect(statusOf(store, id)).toBe("draft");
  });
});

// ===========================================================================
describe("Server Action（管理者の確認・プレビュー・本番の方式の停止・ログ）", () => {
  const login = () => redirectOf(actions.loginAction({ errors: [] }, form(PREVIEW_ACCOUNTS.admin)));

  it("未ログイン：作成・送信・記録はすべてログイン画面へ。データは変わらない", async () => {
    const before = JSON.stringify(previewStore().broadcasts);
    expect(await redirectOf(actions.createBroadcastAction({ errors: [] }, form({ body: "x" })))).toBe("/admin/login?reason=login_required");
    expect(await redirectOf(actions.sendBroadcastAction(form({ id: "1", confirm: CONFIRM_WORD })))).toBe("/admin/login?reason=login_required");
    expect(await redirectOf(actions.resolveBroadcastAction(form({ id: "1", result: "sent" })))).toBe("/admin/login?reason=login_required");
    expect(JSON.stringify(previewStore().broadcasts)).toBe(before);
  });

  it("プレビュー：作成 → 確認の言葉なしは送らない → 送信（架空。fetch なし）→ 2 回目は送らない。ログに文を出さない", async () => {
    await login();
    const body = markSensitive("【架空】臨時休業のお知らせ（試験）です。");
    const to = await redirectOf(actions.createBroadcastAction({ errors: [] }, form({ body })));
    const m = to.match(/^\/admin\/broadcasts\/(\d+)\?msg=broadcast_draft$/);
    expect(m, to).not.toBeNull();
    const id = m![1];
    expect(await redirectOf(actions.sendBroadcastAction(form({ id })))).toBe(`/admin/broadcasts/${id}?msg=broadcast_confirm`);
    expect(await redirectOf(actions.sendBroadcastAction(form({ id, confirm: CONFIRM_WORD })))).toBe(`/admin/broadcasts/${id}?msg=broadcast_sent`);
    expect(await redirectOf(actions.sendBroadcastAction(form({ id, confirm: CONFIRM_WORD })))).toBe(`/admin/broadcasts/${id}?msg=broadcast_not_draft`);
    expect(previewStore().broadcasts.find((b) => String(b.id) === id)?.status).toBe("sent");
    const logs = capturedLogs.filter((l) => l.includes("broadcast_send"));
    expect(logs.length).toBe(3);
    for (const l of logs) expect(Object.keys(JSON.parse(l)).sort()).toEqual(["adminAction", "broadcastOutcome", "event", "level"]);
    // markSensitive：文がログにあれば setup.ts の afterEach で失敗する
  });

  it("プレビュー：フォームに宛先・文を入れても使わない（宛先は設定、文は DB から）", async () => {
    await login();
    const to = await redirectOf(actions.createBroadcastAction({ errors: [] }, form({ body: "【架空】本文" })));
    const id = to.match(/broadcasts\/(\d+)/)![1];
    await redirectOf(actions.sendBroadcastAction(form({ id, confirm: CONFIRM_WORD, to: C, body: "別の文", recipients: C })));
    const row = previewStore().broadcasts.find((b) => String(b.id) === id)!;
    expect([row.body, row.recipients_sha256]).toEqual(["【架空】本文", recipientsFingerprint(PREVIEW_RECIPIENTS)]);
  });

  it("本番の方式（Supabase）で VERCEL_ENV がない：作成も送信も、DB・LINE に触れずに止める", async () => {
    vi.stubEnv("ADMIN_PREVIEW", "");
    vi.stubEnv("SUPABASE_URL", "https://testonlyfakeprojectx.supabase.co");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_TESTONLYdummy00000000");
    vi.stubEnv("BROADCAST_MODE", "test");
    vi.stubEnv("BROADCAST_TEST_USER_IDS", `${A},${B}`);
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", TOKEN);
    for (const v of [undefined, "", "preview", "development"]) {
      vi.stubEnv("VERCEL_ENV", v as string);
      sb.rpcCalls.length = 0;
      const r = await actions.createBroadcastAction({ errors: [] }, form({ body: "x" }));
      expect(r.errors[0]).toContain("停止中");
      expect(await redirectOf(actions.sendBroadcastAction(form({ id: "1", confirm: CONFIRM_WORD })))).toBe("/admin/broadcasts/1?msg=broadcast_off");
      expect(sb.rpcCalls.filter((f) => f !== "am_i_admin")).toEqual([]);
    }
  });

  it("本番の方式で条件を満たしても、DB が管理者と認めなければ LINE に送らない", async () => {
    vi.stubEnv("ADMIN_PREVIEW", "");
    vi.stubEnv("SUPABASE_URL", "https://testonlyfakeprojectx.supabase.co");
    vi.stubEnv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_TESTONLYdummy00000000");
    for (const [k, v] of Object.entries(PROD)) vi.stubEnv(k, v);
    // 模擬の DB は am_i_admin 以外を 42501 で拒否する。LINE（fetch）が呼ばれれば setup.ts で失敗する
    expect(await redirectOf(actions.sendBroadcastAction(form({ id: "1", confirm: CONFIRM_WORD })))).toBe("/admin/broadcasts/1?msg=broadcast_error_denied");
    expect(sb.rpcCalls).toContain("admin_get_broadcast");
    expect(sb.rpcCalls).not.toContain("admin_broadcast_begin");
  });

  it("結果の記録：不正な値は拒否。プレビューで unknown を記録できる", async () => {
    await login();
    expect(await redirectOf(actions.resolveBroadcastAction(form({ id: "1", result: "resend" })))).toBe("/admin/broadcasts?msg=error_invalid");
    const store = previewStore();
    const id = await draft(store, [...PREVIEW_RECIPIENTS]);
    store.broadcasts.find((b) => b.id === id)!.status = "unknown";
    expect(await redirectOf(actions.resolveBroadcastAction(form({ id: String(id), result: "failed" })))).toBe(`/admin/broadcasts/${id}?msg=broadcast_resolved`);
    expect(await redirectOf(actions.resolveBroadcastAction(form({ id: String(id), result: "sent" })))).toBe(`/admin/broadcasts/${id}?msg=broadcast_not_resolvable`);
  });
});

// ===========================================================================
// 友だち全員への配信（live）・月の送信数の上限（予算）・送信数の表示。LINE は模擬。実際の LINE には送らない
// ===========================================================================
const LIVE_ENV = { ...PROD, BROADCAST_MODE: "live", BROADCAST_TEST_USER_IDS: "", LINE_MONTHLY_MESSAGE_CAP: "300" };

function fakeLiveLine(opts: { followers?: Awaited<ReturnType<LiveLine["getFollowers"]>>; quota?: Awaited<ReturnType<LiveLine["getQuota"]>>; result?: "sent" | "rejected" | "unknown" } = {}) {
  const sends: { text: string; retryKey: string }[] = [];
  const liveLine: LiveLine = {
    getQuota: async () => opts.quota ?? { ok: true, limit: 5000, used: 100 },
    getFollowers: async () => opts.followers ?? { ok: true, followers: 100, date: "20261227" },
    broadcastAll: async (text, retryKey) => {
      sends.push({ text, retryKey });
      return { result: opts.result ?? "sent", status: opts.result === "unknown" ? undefined : opts.result === "rejected" ? 400 : 200 };
    },
  };
  return { liveLine, sends };
}
async function liveDraft(store: FakeStore, count = 110) {
  const r = await createFakeRepo(store, () => true).createBroadcast("【架空】臨時休業のお知らせです。", count, LIVE_AUDIENCE_SHA256, "live");
  if (!r.ok) throw new Error("live draft");
  return r.data.id;
}

describe("友だち全員への配信（live）の設定", () => {
  it("全員への配信専用の識別値は、DB のマイグレーションの固定値と同じ", () => {
    expect(LIVE_AUDIENCE_SHA256).toBe("37c8f8677898ebeda0f0955e2d8a8bf4cc09a5e2f40aba797b48b85d1a467f2b");
  });

  it("live は本番の条件＋予算の上限（LINE_MONTHLY_MESSAGE_CAP）が必須。上限の形式外・トークンなしは停止", () => {
    expect(loadBroadcastConfig(LIVE_ENV)).toEqual({ mode: "live", accessToken: TOKEN, cap: 300 });
    expect(loadBroadcastConfig({ ...LIVE_ENV, LINE_MONTHLY_MESSAGE_CAP: "" })).toEqual({ mode: "off", reason: "missing_cap" });
    expect(loadBroadcastConfig({ ...LIVE_ENV, LINE_MONTHLY_MESSAGE_CAP: undefined })).toEqual({ mode: "off", reason: "missing_cap" });
    for (const v of ["0", "-1", "1.5", "abc", "1e3", "01"]) expect(loadBroadcastConfig({ ...LIVE_ENV, LINE_MONTHLY_MESSAGE_CAP: v }), v).toEqual({ mode: "off", reason: "invalid_cap" });
    expect(loadBroadcastConfig({ ...LIVE_ENV, LINE_CHANNEL_ACCESS_TOKEN: "" })).toEqual({ mode: "off", reason: "missing_token" });
    expect(loadBroadcastConfig({ ...LIVE_ENV, VERCEL_ENV: "preview" })).toEqual({ mode: "off", reason: "non_production" });
  });

  it("既定（BROADCAST_MODE なし）は live にならない。test の設定では全員への配信の通信を作らない（型と値の両方で分離）", () => {
    expect(broadcastSetup("supabase", { ...PROD, BROADCAST_MODE: undefined }).liveLine).toBeNull();
    const t = broadcastSetup("supabase", PROD);
    expect(t.audience).toEqual({ target: "test", recipients: [A, B] });
    expect(t.liveLine).toBeNull();
    expect(t.line && "broadcastAll" in t.line).toBe(false);
    const p = broadcastSetup("preview", LIVE_ENV);
    expect(p.liveLine).toBeNull(); // プレビューは live の設定があっても試験の宛先（架空）だけ
    const l = broadcastSetup("supabase", LIVE_ENV);
    expect([l.audience, l.line, l.recipients, l.cap]).toEqual([{ target: "live" }, null, null, 300]);
    expect(l.liveLine).not.toBeNull();
  });

  it("通数の見込み（参考値）：友だち追加の累計＋余裕（10% と 10 通の大きい方）。0 人・形式外・上限超えは判断できない（null）", () => {
    expect(liveRequiredCount(1)).toBe(11);
    expect(liveRequiredCount(100)).toBe(110);
    expect(liveRequiredCount(300)).toBe(330);
    expect(liveRequiredCount(1001)).toBe(1001 + 101);
    for (const v of [0, -1, 1.5, Number.NaN, 2_000_000]) expect(liveRequiredCount(v), String(v)).toBeNull();
  });

  it("月の上限：LINE の上限と予算の小さい方。送信数の表示は残り 20% 以下で warn、0 以下で over、取得できなければ unknown", () => {
    expect([effectiveLimit(5000, 300), effectiveLimit(200, 300), effectiveLimit(null, 300), effectiveLimit(200, null), effectiveLimit(null, null)]).toEqual([300, 200, 300, 200, null]);
    expect(usageSummary({ ok: true, limit: 200, used: 100 }, null)).toMatchObject({ state: "ok", remaining: 100, limit: 200 });
    expect(usageSummary({ ok: true, limit: 200, used: 160 }, null)).toMatchObject({ state: "warn", remaining: 40 });
    expect(usageSummary({ ok: true, limit: 5000, used: 250 }, 300)).toMatchObject({ state: "warn", remaining: 50, limit: 300, lineLimit: 5000, cap: 300 });
    expect(usageSummary({ ok: true, limit: 200, used: 200 }, null)).toMatchObject({ state: "over", remaining: 0 });
    expect(usageSummary({ ok: true, limit: null, used: 5 }, null)).toMatchObject({ state: "ok", remaining: null, limit: null });
    expect(usageSummary({ ok: false }, 300)).toEqual({ state: "unknown" });
    expect(usageSummary(null, 300)).toEqual({ state: "unknown" });
  });
});

describe("友だち全員への配信（live）の送信の手順（模擬の LINE・架空のデータ）", () => {
  it("正常：全員用の確認の言葉・友だちの数・残りの通数を確かめ、broadcast を 1 回だけ送る", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const { liveLine, sends } = fakeLiveLine();
    const repo = createFakeRepo(store, () => true);
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })).toBe("sent");
    const row = store.broadcasts.find((b) => b.id === id)!;
    expect(sends).toEqual([{ text: row.body, retryKey: row.retryKey }]);
    expect([row.status, row.recipient_count, row.quota_limit, row.quota_used]).toEqual(["sent", 110, 300, 100]);
  });

  it("test モードから全員に配信できない：試験の通信には全員への配信がなく、live の下書きは test の手順では送らない", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const { line, sends } = fakeLine();
    const repo = createFakeRepo(store, () => true);
    // live の下書きを test の手順（宛先と multicast）で送ろうとしても止まる
    expect(await sendBroadcast({ repo, recipients: [A, B], line, id, confirm: CONFIRM_WORD })).toBe("mismatch");
    expect(sends).toHaveLength(0);
    // test の下書きを live の手順で送ろうとしても止まる
    const tid = await draft(store, [A, B]);
    const live = fakeLiveLine();
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine: live.liveLine, cap: 300, id: tid, confirm: CONFIRM_WORD_LIVE })).toBe("mismatch");
    expect(live.sends).toHaveLength(0);
    // DB の層でも、指紋が違えば始めない（test の下書きに全員の目印を渡す）
    expect(await repo.beginBroadcast(tid, 2, LIVE_AUDIENCE_SHA256, { limit: 300, used: 0 })).toEqual({ ok: true, data: { result: "mismatch" } });
    expect([statusOf(store, id), statusOf(store, tid)]).toEqual(["draft", "draft"]);
  });

  it("予算の上限が未設定なら live で送らない（DB・LINE に触れない）", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const repo = createFakeRepo(store, () => true);
    const spy = vi.spyOn(repo, "getBroadcast");
    const { liveLine, sends } = fakeLiveLine();
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, id, confirm: CONFIRM_WORD_LIVE })).toBe("off");
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: null, id, confirm: CONFIRM_WORD_LIVE })).toBe("off");
    expect(spy).not.toHaveBeenCalled();
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
  });

  it("確認の言葉：試験用の言葉や違う言葉では送らない", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const { liveLine, sends } = fakeLiveLine();
    for (const c of [null, "", CONFIRM_WORD, "全員", "全員に配信"]) {
      expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: null, line: null, liveLine, cap: 300, id, confirm: c })).toBe("confirm");
    }
    expect(sends).toHaveLength(0);
  });

  it("残りの通数が不足：送らない（予算の上限・LINE の上限のどちらでも）。ちょうど足りれば送る", async () => {
    const cases: [Awaited<ReturnType<LiveLine["getQuota"]>>, number, string][] = [
      [{ ok: true, limit: 5000, used: 200 }, 300, "quota"], // 予算 300 − 200 = 100 < 110
      [{ ok: true, limit: 200, used: 100 }, 5000, "quota"], // LINE 200 − 100 = 100 < 110
      [{ ok: true, limit: 5000, used: 190 }, 300, "sent"], // 300 − 190 = 110（ちょうど）
    ];
    for (const [quota, cap, want] of cases) {
      const store = createFakeStore();
      const id = await liveDraft(store);
      const { liveLine, sends } = fakeLiveLine({ quota });
      expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: null, line: null, liveLine, cap, id, confirm: CONFIRM_WORD_LIVE }), want).toBe(want);
      expect(sends.length).toBe(want === "sent" ? 1 : 0);
    }
  });

  it("残りの通数を確かめられない：送らない", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const { liveLine, sends } = fakeLiveLine({ quota: { ok: false } });
    expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })).toBe("quota_unknown");
    expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
  });

  it("人数（友だちの数）の取得に失敗・0 人：送らない（下書きのまま）", async () => {
    for (const followers of [{ ok: false } as const, { ok: true, followers: 0, date: "20261227" } as const]) {
      const store = createFakeStore();
      const id = await liveDraft(store);
      const { liveLine, sends } = fakeLiveLine({ followers });
      expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })).toBe("audience_unknown");
      expect([sends.length, statusOf(store, id)]).toEqual([0, "draft"]);
    }
  });

  it("二重送信を防止：2 回目は not_draft、同時の連打でも broadcast は 1 回だけ", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const { liveLine, sends } = fakeLiveLine();
    const repo = createFakeRepo(store, () => true);
    const r = await Promise.all([1, 2, 3].map(() => sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })));
    expect(r.filter((x) => x === "sent")).toHaveLength(1);
    expect(r.filter((x) => x === "not_draft")).toHaveLength(2);
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })).toBe("not_draft");
    expect(sends).toHaveLength(1);
  });

  it("結果不明・通信障害：自動で再送しない。結果を記録するまで別の配信も送らない", async () => {
    const store = createFakeStore();
    const id = await liveDraft(store);
    const id2 = await liveDraft(store);
    const { liveLine, sends } = fakeLiveLine({ result: "unknown" });
    const repo = createFakeRepo(store, () => true);
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: 300, id, confirm: CONFIRM_WORD_LIVE })).toBe("unknown");
    expect(await sendBroadcast({ repo, recipients: null, line: null, liveLine, cap: 300, id: id2, confirm: CONFIRM_WORD_LIVE })).toBe("busy");
    expect(sends).toHaveLength(1);
    // 送信の途中の例外も結果不明として扱う（成功にしない）
    const store2 = createFakeStore();
    const id3 = await liveDraft(store2);
    const throwing: LiveLine = { ...fakeLiveLine().liveLine, broadcastAll: async () => { throw new Error("network"); } };
    expect(await sendBroadcast({ repo: createFakeRepo(store2, () => true), recipients: null, line: null, liveLine: throwing, cap: 300, id: id3, confirm: CONFIRM_WORD_LIVE })).toBe("unknown");
  });

  it("test の手順にも予算の上限を適用する（残りが宛先の数より少なければ送らない）", async () => {
    const store = createFakeStore();
    const id = await draft(store, [A, B]);
    const { line, sends } = fakeLine({ quota: { ok: true, limit: 5000, used: 299 } });
    expect(await sendBroadcast({ repo: createFakeRepo(store, () => true), recipients: [A, B], line, cap: 300, id, confirm: CONFIRM_WORD })).toBe("quota");
    expect(sends).toHaveLength(0);
  });
});

describe("LINE の通信（broadcastAllText・getFollowerCount。fetch は模擬）", () => {
  const KEY = "00000000-0000-4000-8000-0000000000bb";

  it("broadcast：宛先なしで文と retry key を送る。結果の分類は multicast と同じ。不正な文・キーは通信しない", async () => {
    const f = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await broadcastAllText({ text: "本文", accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: f })).toEqual({ result: "sent", status: 200 });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.line.me/v2/bot/message/broadcast");
    expect((init.headers as Record<string, string>)["X-Line-Retry-Key"]).toBe(KEY);
    expect(JSON.parse(init.body as string)).toEqual({ messages: [{ type: "text", text: "本文" }] });
    for (const [status, want] of [[400, "rejected"], [409, "unknown"], [500, "unknown"]] as const) {
      expect((await broadcastAllText({ text: "x", accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: async () => new Response("", { status }) })).result).toBe(want);
    }
    const g = vi.fn(async () => new Response("{}", { status: 200 }));
    expect((await broadcastAllText({ text: "x", accessToken: TOKEN, retryKey: "bad", timeoutMs: 1000, fetchImpl: g })).result).toBe("rejected");
    expect((await broadcastAllText({ text: "あ".repeat(501), accessToken: TOKEN, retryKey: KEY, timeoutMs: 1000, fetchImpl: g })).result).toBe("rejected");
    expect(g).not.toHaveBeenCalled();
  });

  it("友だちの数：前日（UTC+9）が ready なら followers を使う。前々日は前日が unready のときだけ取得する", async () => {
    const now = Date.parse("2026-12-28T01:00:00Z"); // JST 12/28 10:00
    expect([jstDate(now, 1), jstDate(now, 2)]).toEqual(["20261227", "20261226"]);
    const ready = vi.fn(async () => new Response(JSON.stringify({ status: "ready", followers: 120, targetedReaches: 80, blocks: 5 }), { status: 200 }));
    expect(await getFollowerCount({ accessToken: TOKEN, timeoutMs: 1000, nowMs: now, fetchImpl: ready })).toEqual({ ok: true, followers: 120, date: "20261227" });
    expect(ready).toHaveBeenCalledTimes(1);
    expect((ready.mock.calls[0] as unknown as [string])[0]).toBe("https://api.line.me/v2/bot/insight/followers?date=20261227");
    const seq = [{ status: "unready" }, { status: "ready", followers: 90 }];
    const fallback = vi.fn(async () => new Response(JSON.stringify(seq.shift()), { status: 200 }));
    expect(await getFollowerCount({ accessToken: TOKEN, timeoutMs: 1000, nowMs: now, fetchImpl: fallback })).toEqual({ ok: true, followers: 90, date: "20261226" });
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it("友だちの数を確かめられない（unready が続く・out_of_service・形式外・HTTP エラー・通信の失敗）は ok: false。out_of_service では前々日を取得しない", async () => {
    const one = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
    const oos = one({ status: "out_of_service" });
    expect(await getFollowerCount({ accessToken: TOKEN, timeoutMs: 1000, fetchImpl: oos })).toEqual({ ok: false });
    expect(oos).toHaveBeenCalledTimes(1);
    for (const f of [one({ status: "unready" }), one({ status: "ready" }), one({ status: "ready", followers: -1 }), one({ status: "ready", followers: "10" }), one({ status: "ready", followers: 10 }, 500)]) {
      expect(await getFollowerCount({ accessToken: TOKEN, timeoutMs: 1000, fetchImpl: f })).toEqual({ ok: false });
    }
    expect(await getFollowerCount({ accessToken: TOKEN, timeoutMs: 1000, fetchImpl: async () => { throw new Error("network"); } })).toEqual({ ok: false });
  });
});
