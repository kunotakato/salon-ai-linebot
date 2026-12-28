/**
 * テスト用の模擬 Supabase（メモリ上の processed_events と PostgREST の RPC 応答）。
 * マイグレーション 20261212000200_functions.sql の claim_event / begin_reply / finish_reply / end_without_reply の
 * 条件を写したもの（入力検証の 22023 の一部を含む）。外部通信はしない。架空の URL・キーのみ使う。
 * ②-D3：bot_list_active_faqs / bot_list_active_menus は、faqs・menus の内容（既定は架空のテスト用データ）を返す。
 * STEP3-④：bot_list_approvals は approvals（承認済み一覧の項目の形。既定は空＝何も承認していない）を DB の行の形で返す。
 *   record_handoff / notify_try_acquire / notify_finish は 20261224000100 の条件を写したもの。
 */
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";
import { cloneFaqs, cloneMenus } from "./answer-fixtures";
import { LINE_REPLY_URL, markSensitive } from "./helpers";

export const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";

export const FAKE_SUPABASE_URL = "https://testonlyfakeprojectx.supabase.co";
export const FAKE_SECRET_KEY = markSensitive("sb_secret_TESTONLYwebhookDummy0000000000");

export type Row = {
  event_id: string;
  status: "processing" | "succeeded" | "failed" | "unknown";
  claim_token: string;
  locked_until: number | null;
  reply_attempted_at: number | null;
  reply_outcome: string;
  attempt_count: number;
  error_code: string | null;
  http_status: number | null;
};

/** 各 RPC の前に差し込む動作（未指定なら通常どおり処理） */
export type Hook = (name: string, args: Record<string, unknown>) => Response | "hang" | "process-then-hang" | undefined | Promise<Response | "hang" | "process-then-hang" | undefined>;

export class FakeSupabase {
  rows = new Map<string, Row>();
  calls: { name: string; args: Record<string, unknown> }[] = [];
  /** 時計のずれ（ms）。期限切れの再現に使う */
  offsetMs = 0;
  hook: Hook | undefined;
  /** 有効な FAQ・メニューの一覧（②-D3。DB の関数と同じく、並び順のまま返す） */
  faqs: FaqRow[] = cloneFaqs();
  menus: MenuRow[] = cloneMenus();
  /** 承認済み一覧（ApprovedEntry の形。DB 側で版・有効の絞り込みが済んだもの、として返す） */
  approvals: unknown[] = [];
  handoffs = new Map<string, { reason: string; status: "open" | "done"; receivedAt: number; notifiedAt: number | null }>();
  notifications: { token: string; attemptedAt: number; openCount: number; result: string }[] = [];

  now(): number {
    return Date.now() + this.offsetMs;
  }

  callsOf(name: string) {
    return this.calls.filter((c) => c.name === name);
  }

  /** RPC を実行して PostgREST 形式の結果（JSON 値）を返す */
  execute(name: string, a: Record<string, unknown>): { status: number; body: unknown } {
    const now = this.now();
    switch (name) {
      case "claim_event": {
        const id = a.p_event_id as string;
        if (!/^[0-9A-Z]{26}$/.test(id)) return { status: 400, body: { code: "22023", message: "invalid event id" } };
        const ts = Date.parse(a.p_event_timestamp as string);
        if (!Number.isFinite(ts) || ts > now + 5 * 60_000) return { status: 400, body: { code: "22023", message: "invalid event timestamp" } };
        if (ts < now - 24 * 3600_000) return { status: 200, body: [{ r_result: "too_old", r_claim_token: null, r_attempt_count: 0 }] };
        const lease = ((a.p_lease_seconds as number | undefined) ?? 20) * 1000;
        const row = this.rows.get(id);
        if (!row) {
          const token = randomUUID();
          this.rows.set(id, {
            event_id: id, status: "processing", claim_token: token, locked_until: now + lease, reply_attempted_at: null,
            reply_outcome: "not_attempted", attempt_count: 1, error_code: null, http_status: null,
          });
          return { status: 200, body: [{ r_result: "claimed", r_claim_token: token, r_attempt_count: 1 }] };
        }
        if (row.status !== "processing") return { status: 200, body: [{ r_result: `duplicate_${row.status}`, r_claim_token: null, r_attempt_count: row.attempt_count }] };
        if ((row.locked_until ?? 0) > now) return { status: 200, body: [{ r_result: "in_progress", r_claim_token: null, r_attempt_count: row.attempt_count }] };
        if (row.reply_attempted_at !== null) {
          Object.assign(row, { status: "unknown", reply_outcome: "unknown", error_code: "lease_expired_after_reply_attempt", locked_until: null });
          return { status: 200, body: [{ r_result: "stale_marked_unknown", r_claim_token: null, r_attempt_count: row.attempt_count }] };
        }
        if (row.attempt_count >= 10) {
          Object.assign(row, { status: "failed", reply_outcome: "not_attempted", error_code: "attempt_limit_reached", http_status: null, locked_until: null });
          return { status: 200, body: [{ r_result: "duplicate_failed", r_claim_token: null, r_attempt_count: row.attempt_count }] };
        }
        const token = randomUUID();
        Object.assign(row, { claim_token: token, locked_until: now + lease, attempt_count: row.attempt_count + 1, error_code: null, http_status: null });
        return { status: 200, body: [{ r_result: "reclaimed", r_claim_token: token, r_attempt_count: row.attempt_count }] };
      }
      case "begin_reply": {
        const row = this.rows.get(a.p_event_id as string);
        if (!row || row.claim_token !== a.p_claim_token || row.status !== "processing" || (row.locked_until ?? 0) <= now || row.reply_attempted_at !== null) {
          return { status: 200, body: null };
        }
        row.reply_attempted_at = now;
        return { status: 200, body: Math.max(0, Math.floor((row.locked_until as number) - now)) };
      }
      case "finish_reply": {
        const row = this.rows.get(a.p_event_id as string);
        const ok =
          !!row && row.claim_token === a.p_claim_token && row.reply_attempted_at !== null &&
          (row.status === "processing" || (row.status === "unknown" && row.error_code === "lease_expired_after_reply_attempt"));
        if (ok) {
          Object.assign(row, {
            status: a.p_status, reply_outcome: a.p_reply_outcome, error_code: a.p_error_code, http_status: a.p_http_status, locked_until: null,
          });
        }
        return { status: 200, body: ok };
      }
      case "end_without_reply": {
        const row = this.rows.get(a.p_event_id as string);
        const ok = !!row && row.claim_token === a.p_claim_token && row.status === "processing" && row.reply_attempted_at === null;
        if (ok) {
          if (a.p_retryable) Object.assign(row, { locked_until: now, error_code: a.p_error_code });
          else Object.assign(row, { status: "failed", reply_outcome: "not_attempted", error_code: a.p_error_code, locked_until: null });
        }
        return { status: 200, body: ok };
      }
      case "bot_list_active_faqs":
        return { status: 200, body: this.faqs };
      case "bot_list_active_menus":
        return { status: 200, body: this.menus };
      case "bot_list_approvals":
        return {
          status: 200,
          body: (this.approvals as { kind: string; targetId?: number; sha256: string; approvedOn: string; requires?: string[] }[]).map((e) => ({
            kind: e.kind,
            target_id: e.targetId,
            sha256: e.sha256,
            requires: e.kind === "faq" ? (e.requires ?? []) : null,
            approved_on: e.approvedOn,
          })),
        };
      case "record_handoff": {
        const id = a.p_event_id as string;
        if (!/^[0-9A-Z]{26}$/.test(id) || !/^[a-z0-9_]{1,40}$/.test(String(a.p_reason))) return { status: 400, body: { code: "22023", message: "invalid input" } };
        if (this.handoffs.has(id)) return { status: 200, body: false };
        this.handoffs.set(id, { reason: a.p_reason as string, status: "open", receivedAt: now, notifiedAt: null });
        return { status: 200, body: true };
      }
      case "notify_try_acquire": {
        if (this.notifications.some((n) => n.attemptedAt > now - 3600_000)) return { status: 200, body: [] };
        const open = [...this.handoffs.values()].filter((h) => h.status === "open");
        if (!open.some((h) => h.notifiedAt === null)) return { status: 200, body: [] };
        const token = randomUUID();
        this.notifications.push({ token, attemptedAt: now, openCount: open.length, result: "pending" });
        return { status: 200, body: [{ r_token: token, r_open_count: open.length }] };
      }
      case "notify_finish": {
        const n = this.notifications.find((x) => x.token === a.p_token && x.result === "pending");
        if (!n) return { status: 200, body: false };
        n.result = a.p_result as string;
        if (n.result === "sent") {
          for (const h of this.handoffs.values()) if (h.status === "open" && h.notifiedAt === null && h.receivedAt <= n.attemptedAt) h.notifiedAt = n.attemptedAt;
        }
        return { status: 200, body: true };
      }
      default:
        return { status: 404, body: { code: "PGRST202", message: "not found" } };
    }
  }

  /** fetch の代わりに PostgREST として応答する */
  async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const name = url.slice(`${FAKE_SUPABASE_URL}/rest/v1/rpc/`.length);
    if (new Headers(init?.headers).get("apikey") !== FAKE_SECRET_KEY) {
      return new Response(JSON.stringify({ code: "PGRST301", message: "dummy" }), { status: 401 });
    }
    const args = JSON.parse(init?.body as string) as Record<string, unknown>;
    this.calls.push({ name, args });
    const hooked = this.hook ? await this.hook(name, args) : undefined;
    if (hooked === "hang" || hooked === "process-then-hang") {
      if (hooked === "process-then-hang") this.execute(name, args); // DB 側では完了したが応答が届かない
      return waitForAbort(init?.signal);
    }
    if (hooked) return hooked;
    const { status, body } = this.execute(name, args);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }
}

function waitForAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    if (!signal) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

type LineImpl = (input: string, init?: RequestInit) => Promise<Response> | Response;

/**
 * global fetch を差し替え、Supabase 宛ては模擬 DB、LINE 宛ては lineImpl に振り分ける。
 * 戻り値の lineFetch は LINE 宛ての呼び出しだけを記録する。それ以外の宛先は失敗させる。
 */
export function installFetchRouter(db: FakeSupabase, lineImpl: LineImpl, pushImpl?: LineImpl) {
  const lineFetch = vi.fn(async (input: unknown, init?: RequestInit) => lineImpl(input as string, init));
  const pushFetch = vi.fn(async (input: unknown, init?: RequestInit) => {
    if (!pushImpl) throw new Error("push は想定していない");
    return pushImpl(input as string, init);
  });
  const unexpected: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(`${FAKE_SUPABASE_URL}/rest/v1/rpc/`)) return db.handle(url, init);
      if (url === LINE_REPLY_URL) return lineFetch(input, init);
      if (url === LINE_PUSH_URL) return pushFetch(input, init);
      unexpected.push(url);
      throw new Error("予期しない宛先");
    }),
  );
  return { lineFetch, pushFetch, unexpected };
}

export function setSupabaseEnv(): void {
  vi.stubEnv("SUPABASE_URL", FAKE_SUPABASE_URL);
  vi.stubEnv("SUPABASE_SECRET_KEY", FAKE_SECRET_KEY);
}
