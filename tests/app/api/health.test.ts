import { connection } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/health/route";

// connection() は Next.js のリクエスト処理の外では例外になるため、テストではモックする。
// （実際の動的応答は `npm run start` での手動確認とビルド結果の ƒ で確認済み）
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, connection: vi.fn(async () => undefined) };
});

describe("GET /api/health", () => {
  it("リクエスト時に実行させるため connection() を呼ぶ", async () => {
    await GET();
    expect(vi.mocked(connection)).toHaveBeenCalled();
  });

  it("H1: 200・JSON・status と timestamp のみ・no-store", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["status", "timestamp"]);
    expect(body.status).toBe("ok");
    expect(typeof body.timestamp).toBe("string");
    expect(new Date(body.timestamp as string).toISOString()).toBe(body.timestamp);
  });

  it("H1: 呼び出すたびに timestamp が更新される", async () => {
    const a = (await (await GET()).json()) as { timestamp: string };
    await new Promise((r) => setTimeout(r, 5));
    const b = (await (await GET()).json()) as { timestamp: string };
    expect(Date.parse(b.timestamp)).toBeGreaterThan(Date.parse(a.timestamp));
  });
});
