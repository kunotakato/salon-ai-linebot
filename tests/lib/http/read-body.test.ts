import { describe, expect, it, vi } from "vitest";
import { readBodyWithLimit } from "@/lib/http/read-body";
import { infiniteStream, streamRequest } from "../../helpers";

const MB = 1024 * 1024;

function bytesStream(total: number, chunkSize: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x62));
    },
  });
}

describe("readBodyWithLimit", () => {
  it("本文がない場合は空のバイト列", async () => {
    const result = await readBodyWithLimit(new Request("http://127.0.0.1/", { method: "POST" }), MB);
    expect(result).toEqual({ ok: true, bytes: new Uint8Array(0) });
  });

  it("バイト列を変換せずにそのまま返す", async () => {
    const original = new Uint8Array([0xe3, 0x81, 0x82, 0x00, 0xff, 0x7b]);
    const result = await readBodyWithLimit(new Request("http://127.0.0.1/", { method: "POST", body: original }), MB);
    expect(result.ok).toBe(true);
    if (result.ok) expect(Array.from(result.bytes)).toEqual(Array.from(original));
  });

  it("ちょうど1MBは受け入れる", async () => {
    const result = await readBodyWithLimit(streamRequest(bytesStream(MB, 64 * 1024)), MB);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bytes.byteLength).toBe(MB);
  });

  it("1MB＋1バイトは body_too_large", async () => {
    const result = await readBodyWithLimit(streamRequest(bytesStream(MB + 1, 64 * 1024)), MB);
    expect(result).toEqual({ ok: false, reason: "body_too_large" });
  });

  it("上限を超えた時点で読み取りを中断し、ストリームを cancel する（全体は読まない）", async () => {
    const { stream, pulls, cancelled } = infiniteStream(64 * 1024);
    const result = await readBodyWithLimit(streamRequest(stream), MB);
    expect(result).toEqual({ ok: false, reason: "body_too_large" });
    // 1MB / 64KB = 16 チャンク。先読み分を考慮しても 2MB（32チャンク）を超えて読まないこと
    expect(pulls()).toBeLessThanOrEqual(32);
    await vi.waitFor(() => expect(cancelled()).toBe(true));
  });

  it("ストリーム途中での読み取り失敗は body_read_failed（例外を投げない）", async () => {
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        n += 1;
        if (n === 1) controller.enqueue(new Uint8Array(10));
        else controller.error(new Error("dummy stream failure"));
      },
    });
    await expect(readBodyWithLimit(streamRequest(stream), MB)).resolves.toEqual({
      ok: false,
      reason: "body_read_failed",
    });
  });

  it("getReader の失敗は body_read_failed", async () => {
    const fake = {
      body: {
        getReader() {
          throw new TypeError("dummy: stream is locked");
        },
      },
    } as unknown as Request;
    await expect(readBodyWithLimit(fake, MB)).resolves.toEqual({ ok: false, reason: "body_read_failed" });
  });

  it("読み取り終了後はリーダーのロックが解放される", async () => {
    const stream = bytesStream(100, 10);
    const result = await readBodyWithLimit(streamRequest(stream), MB);
    expect(result.ok).toBe(true);
    expect(stream.locked).toBe(false);
  });

  it("上限超過で中断した後もロックが解放される", async () => {
    const { stream } = infiniteStream(64 * 1024);
    await readBodyWithLimit(streamRequest(stream), MB);
    expect(stream.locked).toBe(false);
  });

  describe("cancel の失敗・長時間待機で応答を阻害しない", () => {
    function readerStub(cancel: () => Promise<void>): Request {
      const big = new Uint8Array(MB + 1);
      let first = true;
      return {
        body: {
          getReader() {
            return {
              read: async () => (first ? ((first = false), { done: false, value: big }) : { done: true, value: undefined }),
              cancel,
              releaseLock() {},
            };
          },
        },
      } as unknown as Request;
    }

    it("cancel が同期例外を投げても body_too_large を返す", async () => {
      const req = readerStub(() => {
        throw new Error("sync cancel failure");
      });
      await expect(readBodyWithLimit(req, MB)).resolves.toEqual({ ok: false, reason: "body_too_large" });
    });

    it("cancel が reject しても body_too_large を返す", async () => {
      const req = readerStub(() => Promise.reject(new Error("async cancel failure")));
      await expect(readBodyWithLimit(req, MB)).resolves.toEqual({ ok: false, reason: "body_too_large" });
    });

    it("cancel が完了しなくても待たずに返す", async () => {
      const req = readerStub(() => new Promise<void>(() => undefined));
      const started = performance.now();
      await expect(readBodyWithLimit(req, MB)).resolves.toEqual({ ok: false, reason: "body_too_large" });
      expect(performance.now() - started).toBeLessThan(200);
    });
  });
});

describe("readBodyWithLimit：中断（signal）", () => {
  it("中断されたら読み取りを打ち切り、途中までの本文を成功として返さない", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array([0x61])) });
    const pending = readBodyWithLimit({ body: stream }, 1024, controller.signal);
    setTimeout(() => controller.abort(), 10);
    expect(await pending).toEqual({ ok: false, reason: "body_read_failed" });
  });

  it("signal を渡さない場合は従来どおり（Webhook の受信本文）", async () => {
    const result = await readBodyWithLimit(new Request("http://127.0.0.1/x", { method: "POST", body: "abc" }), 1024);
    expect(result).toEqual({ ok: true, bytes: new TextEncoder().encode("abc") });
  });
});
