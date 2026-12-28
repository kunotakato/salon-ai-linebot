import { describe, expect, it, vi } from "vitest";
import { REPLY_TIMEOUT_MS, replyText } from "@/lib/line/reply";
import { DUMMY_TOKEN, LINE_REPLY_URL, hangingFetch, markSensitive, okResponse } from "../../helpers";

const replyToken = markSensitive("dummy-reply-token-reply-test");
const text = markSensitive("ダミー本文-reply-test");

describe("replyText", () => {
  it("タイムアウトの既定値は暫定1秒", () => {
    expect(REPLY_TIMEOUT_MS).toBe(1000);
  });

  it("成功：正しい URL・ヘッダー・本文で1回だけ呼ぶ", async () => {
    const fetchMock = vi.fn(async () => okResponse());
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });

    expect(result).toEqual({ ok: true, status: 200, lineRequestId: "00000000-0000-4000-8000-000000000000" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(LINE_REPLY_URL);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${DUMMY_TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({ replyToken, messages: [{ type: "text", text }] });
  });

  it.each([400, 401, 429, 500])("R1: HTTP %i は http_error（再試行しない）", async (status) => {
    const fetchMock = vi.fn(async () => new Response('{"message":"dummy error body"}', { status }));
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
    expect(result).toEqual({
      ok: false,
      reason: "http_error",
      status,
      lineRequestId: undefined,
      ...(status === 400 ? { badRequest: "other" } : {}),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // エラー本文は結果に含めない
    expect(JSON.stringify(result)).not.toContain("dummy error body");
  });

  it("R3: ネットワークエラーは network_error（再試行しない、例外の内容を返さない）", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError(`fetch failed: ${DUMMY_TOKEN}`);
    });
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, reason: "network_error" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("リダイレクト拒否による失敗は network_error", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("redirect mode is set to error");
    });
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
    expect(result).toEqual({ ok: false, reason: "network_error" });
  });

  it("R2: 応答しない場合は AbortSignal でタイムアウトし timeout（1回だけ呼ぶ）", async () => {
    const fetchMock = hangingFetch();
    const started = performance.now();
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, timeoutMs: 50, fetchImpl: fetchMock });
    const elapsed = performance.now() - started;

    expect(result).toEqual({ ok: false, reason: "timeout" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(1000);
  });

  it("R2: 既定の1秒タイムアウトが実際に機能する", async () => {
    const fetchMock = hangingFetch();
    const started = performance.now();
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
    const elapsed = performance.now() - started;

    expect(result).toEqual({ ok: false, reason: "timeout" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(2000);
  });

  it("形式外（UUID でない）の x-line-request-id は返さない", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200, headers: { "x-line-request-id": "not-a-uuid!!" } }));
    const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
    // 許可外の文字を含む値は返さない
    expect(result).toEqual({ ok: true, status: 200, lineRequestId: undefined });
  });

  describe("L-D: 通信終了処理（body.cancel）の失敗", () => {
    function fakeResponse(cancel: () => Promise<void>): Response {
      return { ok: true, status: 200, headers: new Headers(), body: { cancel } } as unknown as Response;
    }

    it("cancel が同期例外を投げても返信結果は成功のまま", async () => {
      const fetchMock = vi.fn(async () =>
        fakeResponse(() => {
          throw new Error("sync cancel failure");
        }),
      );
      const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
      expect(result).toEqual({ ok: true, status: 200, lineRequestId: undefined });
    });

    it("cancel が reject しても返信結果は成功のまま", async () => {
      const fetchMock = vi.fn(async () => fakeResponse(() => Promise.reject(new Error("async cancel failure"))));
      const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
      expect(result).toEqual({ ok: true, status: 200, lineRequestId: undefined });
    });

    it("cancel が完了しなくても待たずに結果を返す", async () => {
      const fetchMock = vi.fn(async () => fakeResponse(() => new Promise<void>(() => undefined)));
      const started = performance.now();
      const result = await replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: fetchMock });
      expect(result.ok).toBe(true);
      expect(performance.now() - started).toBeLessThan(200);
    });
  });
});

describe("replyText：400 の内訳（②-D2。本文は固定の値に分類するだけで返さない）", () => {
  const call = (response: () => Response, timeoutMs?: number) =>
    replyText({ replyToken, text, accessToken: DUMMY_TOKEN, fetchImpl: vi.fn(async () => response()), timeoutMs });

  it("Invalid reply token を判別する", async () => {
    const result = await call(() => new Response('{"message":"Invalid reply token"}', { status: 400 }));
    expect(result).toMatchObject({ ok: false, reason: "http_error", status: 400, badRequest: "invalid_reply_token" });
  });

  it.each([
    ["JSON でない", "<html>dummy</html>"],
    ["message がない", '{"details":[]}'],
    ["空の本文", ""],
  ])("本文から判断できない場合は unreadable（%s）", async (_label, body) => {
    const result = await call(() => new Response(body, { status: 400 }));
    expect(result).toMatchObject({ status: 400, badRequest: "unreadable" });
  });

  it("本文が 4KB を超える場合は読み取りを打ち切って unreadable", async () => {
    const result = await call(() => new Response(`{"message":"${"x".repeat(5000)}"}`, { status: 400 }));
    expect(result).toMatchObject({ status: 400, badRequest: "unreadable" });
  });

  it("本文が止まった場合もタイムアウト内で打ち切る", async () => {
    const stalled = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("{")) });
    const started = performance.now();
    const result = await call(() => new Response(stalled, { status: 400 }), 100);
    expect(result).toMatchObject({ status: 400, badRequest: "unreadable" });
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
