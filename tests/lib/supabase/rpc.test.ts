/**
 * Supabase RPC 呼び出し部品のテスト（通信はすべて模擬。架空の URL とキーのみ使う）
 */
import { describe, expect, it, vi } from "vitest";
import {
  RPC_SPECS,
  RPC_TIMEOUT_MS,
  callRpc,
  loadSupabaseConfig,
  type ClaimEventArgs,
  type RpcName,
  type SupabaseConfig,
} from "@/lib/supabase/rpc";
import { capturedLogs, hangingFetch, markSensitive } from "../../helpers";

const BASE_URL = "https://testonlyfakeprojectx.supabase.co";
const SECRET = markSensitive("sb_secret_TESTONLYdummyKey000000000000");
const config: SupabaseConfig = { baseUrl: BASE_URL, secretKey: SECRET };
/** 応答本文に入れる目印（結果・ログに出てはいけない） */
const BODY_MARKER = markSensitive("dummy-db-error-body-marker");

const EVENT_ID = "01JTESTEVENT0000000000000A";
const TOKEN = "11111111-1111-4111-8111-111111111111";
const claimArgs: ClaimEventArgs = {
  p_event_id: EVENT_ID,
  p_event_type: "message",
  p_is_redelivery: false,
  p_event_timestamp: "2026-12-17T00:00:00.000Z",
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const mockFetch = (response: () => Response | Promise<Response>) => vi.fn(async () => response());

/** 結果に秘密情報・本文が含まれていないことを確認する */
function expectNoSecrets(result: unknown): void {
  const text = JSON.stringify(result);
  expect(text.includes(SECRET)).toBe(false);
  expect(text.includes(BODY_MARKER)).toBe(false);
}

describe("loadSupabaseConfig", () => {
  const valid = { SUPABASE_URL: BASE_URL, SUPABASE_SECRET_KEY: SECRET };

  it("正しい設定を受け付ける（末尾の / は取り除く）", () => {
    expect(loadSupabaseConfig(valid)).toEqual({ ok: true, config });
    expect(loadSupabaseConfig({ ...valid, SUPABASE_URL: `${BASE_URL}/` })).toEqual({ ok: true, config });
  });

  it.each([
    [{ SUPABASE_SECRET_KEY: SECRET }, "missing_url"],
    [{ ...valid, SUPABASE_URL: "" }, "missing_url"],
    [{ SUPABASE_URL: BASE_URL }, "missing_secret_key"],
    [{ ...valid, SUPABASE_URL: "not a url" }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: "http://testonlyfakeprojectx.supabase.co" }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: "https://example.com" }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: "https://testonlyfakeprojectx.supabase.co.evil.example" }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: `${BASE_URL}/rest/v1` }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: `${BASE_URL}?x=1` }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: "https://user:pw@testonlyfakeprojectx.supabase.co" }, "invalid_url"],
    [{ ...valid, SUPABASE_URL: `${BASE_URL}:8443` }, "invalid_url"],
    [{ ...valid, SUPABASE_SECRET_KEY: "sb_publishable_TESTONLYdummyKey00000000" }, "invalid_secret_key"],
    [{ ...valid, SUPABASE_SECRET_KEY: "eyJhbGciOiJIUzI1NiJ9.e30.x" }, "invalid_secret_key"],
    [{ ...valid, SUPABASE_SECRET_KEY: `${SECRET} ` }, "invalid_secret_key"],
    [{ ...valid, NEXT_PUBLIC_SUPABASE_KEY: SECRET }, "secret_in_public_env"],
  ])("不足・不正な設定を拒否する %#", (env, error) => {
    const result = loadSupabaseConfig(env);
    expect(result).toEqual({ ok: false, error });
    expectNoSecrets(result);
  });

  it("config を渡さない場合は環境変数から読み、不足なら通信しない", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const fetchMock = vi.fn();
    const result = await callRpc("bot_list_active_faqs", {}, { fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, error: { kind: "config", commit: "not_applied", detail: "missing_url" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("環境変数の設定で呼び出せる", async () => {
    vi.stubEnv("SUPABASE_URL", BASE_URL);
    vi.stubEnv("SUPABASE_SECRET_KEY", SECRET);
    const fetchMock = mockFetch(() => json([]));
    expect(await callRpc("bot_list_active_menus", {}, { fetchImpl: fetchMock })).toEqual({ ok: true, data: [] });
  });
});

describe("callRpc：正常な呼び出し", () => {
  it("正しい URL・ヘッダー・本文で 1 回だけ呼ぶ（apikey ヘッダー、リダイレクトを追わない）", async () => {
    const fetchMock = mockFetch(() => json([{ r_result: "claimed", r_claim_token: TOKEN, r_attempt_count: 1 }]));
    const result = await callRpc("claim_event", claimArgs, { config, fetchImpl: fetchMock });

    expect(result).toEqual({ ok: true, data: { r_result: "claimed", r_claim_token: TOKEN, r_attempt_count: 1 } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE_URL}/rest/v1/rpc/claim_event`);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect(headers.get("apikey")).toBe(SECRET);
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.parse(init.body as string)).toEqual(claimArgs);
  });

  it("claim_event：重複などトークンなしの結果も受け付ける", async () => {
    const fetchMock = mockFetch(() => json([{ r_result: "duplicate_succeeded", r_claim_token: null, r_attempt_count: 2 }]));
    const result = await callRpc("claim_event", claimArgs, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: true, data: { r_result: "duplicate_succeeded", r_claim_token: null, r_attempt_count: 2 } });
  });

  it.each([
    ["begin_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN }, null],
    ["begin_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN }, 0],
    ["begin_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN }, 18500],
    [
      "finish_reply",
      { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "succeeded", p_reply_outcome: "sent", p_error_code: null, p_http_status: 200 },
      false,
    ],
    [
      "finish_reply",
      { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "unknown", p_reply_outcome: "unknown", p_error_code: "timeout", p_http_status: null },
      true,
    ],
    ["end_without_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_retryable: true, p_error_code: null }, false],
    ["bot_list_active_faqs", {}, []],
  ] as const)("%s：null・false・0・空配列も正しい戻り値として返す（%#）", async (name, args, value) => {
    const fetchMock = mockFetch(() => json(value));
    const result = await callRpc(name as RpcName, args as never, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: true, data: value });
  });

  it("一覧取得：FAQ とメニューの行を検証して返す", async () => {
    const faq = { id: 1, category: "hours", question: "Q", answer: "A", keywords: ["営業時間"], conditions: null };
    const menu = { id: 2, name: "カット", price_yen: 4400, price_note: null, duration_min: null, conditions: null };
    expect(await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => json([faq])) })).toEqual({ ok: true, data: [faq] });
    expect(await callRpc("bot_list_active_menus", {}, { config, fetchImpl: mockFetch(() => json([menu])) })).toEqual({ ok: true, data: [menu] });
  });
});

describe("callRpc：通信前の拒否（通信しない）", () => {
  it("対象外の関数名を拒否する", async () => {
    const fetchMock = vi.fn();
    for (const name of ["am_i_admin", "purge_expired_events", "is_admin", "../claim_event", "__proto__", "toString"]) {
      const result = await callRpc(name as RpcName, {} as never, { config, fetchImpl: fetchMock });
      expect(result).toEqual({ ok: false, error: { kind: "not_allowed", commit: "not_applied" } });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(Object.keys(RPC_SPECS).sort()).toEqual(
      ["begin_reply", "bot_list_active_faqs", "bot_list_active_menus", "bot_list_approvals", "claim_event", "end_without_reply", "finish_reply",
        "notify_finish", "notify_try_acquire", "record_handoff"],
    );
  });

  it.each([
    ["claim_event", { ...claimArgs, p_event_id: "01jtestevent0000000000000a" }],
    ["claim_event", { ...claimArgs, p_event_type: "message type" }],
    ["claim_event", { ...claimArgs, p_event_timestamp: "2026-12-17" }],
    ["claim_event", { ...claimArgs, p_customer_ref: "U0000" }],
    ["claim_event", { ...claimArgs, p_lease_seconds: 4 }],
    // ②-D4 C2（期待値の追加）：処理権の期限は 5〜120 の整数だけ（C2 は 35 を渡す）
    ["claim_event", { ...claimArgs, p_lease_seconds: 121 }],
    ["claim_event", { ...claimArgs, p_lease_seconds: 35.5 }],
    ["claim_event", { ...claimArgs, p_lease_seconds: "35" }],
    ["claim_event", { ...claimArgs, p_lease_seconds: Number.NaN }],
    ["claim_event", { ...claimArgs, extra: 1 }],
    ["begin_reply", { p_event_id: EVENT_ID, p_claim_token: "not-a-uuid" }],
    [
      "finish_reply",
      { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "succeeded", p_reply_outcome: "rejected", p_error_code: null, p_http_status: null },
    ],
    [
      "finish_reply",
      { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "failed", p_reply_outcome: "rejected", p_error_code: "Bad Code", p_http_status: 400 },
    ],
    [
      "finish_reply",
      { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "failed", p_reply_outcome: "rejected", p_error_code: null, p_http_status: 99 },
    ],
    ["end_without_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_retryable: "yes", p_error_code: null }],
    ["bot_list_active_faqs", { x: 1 }],
  ])("%s：不正な引数は送信しない（%#）", async (name, args) => {
    const fetchMock = vi.fn();
    const result = await callRpc(name as RpcName, args as never, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, error: { kind: "invalid_input", commit: "not_applied", detail: "invalid_args" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("callRpc：応答の分類（いずれも 1 回だけ呼び、再試行しない）", () => {
  const finishArgs = {
    p_event_id: EVENT_ID,
    p_claim_token: TOKEN,
    p_status: "succeeded",
    p_reply_outcome: "sent",
    p_error_code: null,
    p_http_status: 200,
  } as const;

  it.each([
    [401, { code: "PGRST301", message: BODY_MARKER }, { kind: "auth", commit: "not_applied", httpStatus: 401, code: "PGRST301" }],
    [403, { code: "42501", message: BODY_MARKER }, { kind: "auth", commit: "not_applied", httpStatus: 403, code: "42501" }],
    [401, { message: BODY_MARKER }, { kind: "auth", commit: "not_applied", httpStatus: 401 }],
    [400, { code: "22023", message: BODY_MARKER }, { kind: "invalid_input", commit: "not_applied", httpStatus: 400, code: "22023" }],
    [404, { code: "PGRST202", message: BODY_MARKER }, { kind: "unexpected_response", commit: "not_applied", httpStatus: 404, code: "PGRST202" }],
    [429, { message: BODY_MARKER }, { kind: "unexpected_response", commit: "unknown", httpStatus: 429 }],
    [409, { code: "23505", message: BODY_MARKER }, { kind: "unexpected_response", commit: "not_applied", httpStatus: 409, code: "23505" }],
    [409, { message: BODY_MARKER }, { kind: "unexpected_response", commit: "unknown", httpStatus: 409 }],
    [500, { code: "XX000", message: BODY_MARKER }, { kind: "server", commit: "unknown", httpStatus: 500, code: "XX000" }],
    [503, { message: BODY_MARKER }, { kind: "server", commit: "unknown", httpStatus: 503 }],
    [400, { code: `bad ${BODY_MARKER}`, message: BODY_MARKER }, { kind: "unexpected_response", commit: "unknown", httpStatus: 400 }],
  ])("HTTP %i を分類する（%#）", async (status, body, error) => {
    const fetchMock = mockFetch(() => json(body, status));
    const result = await callRpc("finish_reply", finishArgs, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, error });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoSecrets(result);
  });

  it("読み取り専用の関数は 5xx でも commit は not_applied", async () => {
    const result = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => json({}, 502)) });
    expect(result).toEqual({ ok: false, error: { kind: "server", commit: "not_applied", httpStatus: 502 } });
  });

  it.each([301, 302, 307, 308])("リダイレクト（%i）は追わずに拒否する", async (status) => {
    const fetchMock = mockFetch(() => new Response(null, { status, headers: { location: "https://example.com/steal" } }));
    const result = await callRpc("finish_reply", finishArgs, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "unknown", httpStatus: status, detail: "redirect" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["JSON でない本文", () => new Response(`<html>${BODY_MARKER}</html>`, { status: 200 }), "invalid_json"],
    ["空の本文", () => new Response(null, { status: 200 }), "invalid_json"],
    ["boolean でない", () => json("true"), "invalid_shape"],
    ["数値（0/1）は boolean として扱わない", () => json(1), "invalid_shape"],
    ["オブジェクト", () => json({ result: true, note: BODY_MARKER }), "invalid_shape"],
  ])("finish_reply：不正な応答（%s）", async (_label, response, detail) => {
    const result = await callRpc("finish_reply", finishArgs, { config, fetchImpl: mockFetch(response) });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "unknown", httpStatus: 200, detail } });
    expectNoSecrets(result);
  });

  it.each([
    ["0 行", []],
    ["2 行", [{ r_result: "claimed", r_claim_token: TOKEN, r_attempt_count: 1 }, { r_result: "claimed", r_claim_token: TOKEN, r_attempt_count: 1 }]],
    ["未知の結果", [{ r_result: "ok", r_claim_token: TOKEN, r_attempt_count: 1 }]],
    ["claimed なのにトークンなし", [{ r_result: "claimed", r_claim_token: null, r_attempt_count: 1 }]],
    ["重複なのにトークンあり", [{ r_result: "in_progress", r_claim_token: TOKEN, r_attempt_count: 1 }]],
    ["余分な列", [{ r_result: "too_old", r_claim_token: null, r_attempt_count: 0, extra: BODY_MARKER }]],
  ])("claim_event：不正な応答（%s）", async (_label, body) => {
    const result = await callRpc("claim_event", claimArgs, { config, fetchImpl: mockFetch(() => json(body)) });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "unknown", httpStatus: 200, detail: "invalid_shape" } });
  });

  it.each([-1, 1.5, "100"])("begin_reply：負数・小数・文字列は不正（%s）", async (value) => {
    const result = await callRpc("begin_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN }, { config, fetchImpl: mockFetch(() => json(value)) });
    expect(result).toMatchObject({ ok: false, error: { kind: "unexpected_response", detail: "invalid_shape" } });
  });

  it("一覧取得：1 行でも形式が違えば全体を不正とする", async () => {
    const body = [{ id: 1, category: "hours", question: "Q", answer: "A", keywords: "営業時間", conditions: null }];
    const result = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => json(body)) });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "not_applied", httpStatus: 200, detail: "invalid_shape" } });
  });

  it("本文が上限を超えたら読み取りを打ち切る", async () => {
    const big = new Response(new Uint8Array(600 * 1024).fill(0x20), { status: 200 });
    const result = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => big) });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "not_applied", httpStatus: 200, detail: "body_too_large" } });
  });
});

describe("callRpc：タイムアウト・通信障害（失敗ではなく未確定として返す）", () => {
  it("既定のタイムアウトは 1 秒", () => {
    expect(RPC_TIMEOUT_MS).toBe(1000);
  });

  it("応答が来ない場合はタイムアウト（DB 側で完了している可能性があるため commit は unknown）", async () => {
    const fetchMock = hangingFetch();
    const result = await callRpc("claim_event", claimArgs, { config, fetchImpl: fetchMock, timeoutMs: 100 });
    expect(result).toEqual({ ok: false, error: { kind: "timeout", commit: "unknown" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal?.aborted).toBe(true);
  });

  it("ヘッダーの後で本文が止まった場合もタイムアウト（本文の読み取りを含めて期限をかける）", async () => {
    const stalled = new ReadableStream<Uint8Array>({ start: () => undefined }); // 何も送らず閉じない
    const fetchMock = mockFetch(() => new Response(stalled, { status: 200 }));
    const started = Date.now();
    const result = await callRpc("finish_reply", {
      p_event_id: EVENT_ID, p_claim_token: TOKEN, p_status: "failed", p_reply_outcome: "not_attempted", p_error_code: null, p_http_status: null,
    }, { config, fetchImpl: fetchMock, timeoutMs: 100 });
    expect(result).toEqual({ ok: false, error: { kind: "timeout", commit: "unknown" } });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("通信障害（例外のメッセージは結果に含めない）", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError(`fetch failed ${BODY_MARKER} ${SECRET}`);
    });
    const result = await callRpc("end_without_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN, p_retryable: false, p_error_code: "db_error" }, {
      config,
      fetchImpl: fetchMock,
    });
    expect(result).toEqual({ ok: false, error: { kind: "network", commit: "unknown" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectNoSecrets(result);
  });

  it("読み取り専用の関数の通信障害は commit が not_applied", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const result = await callRpc("bot_list_active_menus", {}, { config, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, error: { kind: "network", commit: "not_applied" } });
  });
});

describe("callRpc：ログ", () => {
  it("成功・失敗のどちらでもログを出さない（秘密情報・本文を出す経路がない）", async () => {
    await callRpc("claim_event", claimArgs, { config, fetchImpl: mockFetch(() => json({ code: "XX000", message: BODY_MARKER }, 500)) });
    await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => json([])) });
    expect(capturedLogs).toEqual([]);
  });
});

describe("callRpc：最終レビューで追加した確認", () => {
  it("config を直接渡しても、URL・キーの検証は迂回できない", async () => {
    const fetchMock = vi.fn();
    const badUrl = await callRpc("bot_list_active_faqs", {}, { config: { baseUrl: "https://evil.example", secretKey: SECRET }, fetchImpl: fetchMock });
    expect(badUrl).toEqual({ ok: false, error: { kind: "config", commit: "not_applied", detail: "invalid_url" } });
    const badKey = await callRpc("bot_list_active_faqs", {}, { config: { baseUrl: BASE_URL, secretKey: "sb_publishable_TESTONLYdummy000000000" }, fetchImpl: fetchMock });
    expect(badKey).toEqual({ ok: false, error: { kind: "config", commit: "not_applied", detail: "invalid_secret_key" } });
    vi.stubEnv("NEXT_PUBLIC_LEAK", SECRET);
    const leaked = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: fetchMock });
    expect(leaked).toEqual({ ok: false, error: { kind: "config", commit: "not_applied", detail: "secret_in_public_env" } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("タイムアウト時は fetch の signal を中断し、止まった本文の読み取りも打ち切る", async () => {
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(new TextEncoder().encode("[")), // 途中まで送って止まる
      cancel: () => {
        cancelled = true;
      },
    });
    const fetchMock = mockFetch(() => new Response(stalled, { status: 200 }));
    const result = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: fetchMock, timeoutMs: 100 });
    expect(result).toEqual({ ok: false, error: { kind: "timeout", commit: "not_applied" } });
    const init = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init[1].signal?.aborted).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(cancelled).toBe(true);
  });

  it("timeoutMs が数値でない場合は既定値を使う", async () => {
    const result = await callRpc("bot_list_active_faqs", {}, { config, fetchImpl: mockFetch(() => json([])), timeoutMs: Number.NaN });
    expect(result).toEqual({ ok: true, data: [] });
  });

  it.each([408, 499])("想定外の 4xx（%i）は、DB を変える関数では未確定（unknown）として返す", async (status) => {
    const result = await callRpc("begin_reply", { p_event_id: EVENT_ID, p_claim_token: TOKEN }, { config, fetchImpl: mockFetch(() => json({}, status)) });
    expect(result).toEqual({ ok: false, error: { kind: "unexpected_response", commit: "unknown", httpStatus: status } });
  });
});
