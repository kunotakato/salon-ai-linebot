/**
 * 管理画面のデータ操作（Supabase。**ログイン中の管理者のセッション**＝publishable key ＋ Cookie で接続し、RLS に任せる）。
 * secret key は使わない。承認・対応待ち・通知の履歴は security definer の関数（関数の中で管理者かを確かめる）経由。
 * DB のエラー本文は画面・ログに出さず、固定の種類（RepoError）に分類する。
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AdminFaq,
  AdminMenu,
  AdminRepo,
  ApprovalRecord,
  BroadcastItem,
  FaqInput,
  HandoffItem,
  MenuInput,
  NotificationItem,
  RepoError,
  RepoResult,
} from "./types";

const FAQ_COLUMNS = "id,category,question,answer,keywords,conditions,active,sort_order,revision,updated_at";
const MENU_COLUMNS = "id,name,price_yen,price_note,duration_min,conditions,active,sort_order,revision,updated_at";

type PgError = { code?: string } | null;

export function classifyPgError(error: PgError): RepoError {
  switch (error?.code) {
    case "42501":
      return "denied";
    case "40001":
      return "stale";
    case "22023":
    case "23514":
    case "22P02":
      return "invalid";
    case "23505":
      return "duplicate";
    case "PGRST116":
      return "not_found";
    default:
      return "failed";
  }
}

const fail = <T>(error: PgError): RepoResult<T> => ({ ok: false, error: classifyPgError(error) });

export function createSupabaseRepo(client: SupabaseClient): AdminRepo {
  /** 版を条件にした更新。0 件なら、行が無いのか版が違うのかを確かめる */
  const updateWithRevision = async (table: "faq" | "menus", id: number, values: object, expectedRevision: number): Promise<RepoResult<void>> => {
    const { data, error } = await client.from(table).update(values).eq("id", id).eq("revision", expectedRevision).select("id");
    if (error) return fail(error);
    if (data && data.length === 1) return { ok: true, data: undefined };
    const { data: exists, error: e2 } = await client.from(table).select("id").eq("id", id).maybeSingle();
    if (e2) return fail(e2);
    return { ok: false, error: exists ? "stale" : "not_found" };
  };
  const setActive = async (table: "faq" | "menus", id: number, active: boolean): Promise<RepoResult<void>> => {
    const { data, error } = await client.from(table).update({ active }).eq("id", id).select("id");
    if (error) return fail(error);
    return data && data.length === 1 ? { ok: true, data: undefined } : { ok: false, error: "not_found" };
  };
  const rpcVoid = async (fn: string, args: object): Promise<RepoResult<void>> => {
    const { error } = await client.rpc(fn, args);
    return error ? fail(error) : { ok: true, data: undefined };
  };

  return {
    async listFaqs() {
      const { data, error } = await client.from("faq").select(FAQ_COLUMNS).order("sort_order").order("id");
      return error ? fail(error) : { ok: true, data: (data ?? []) as AdminFaq[] };
    },
    async getFaq(id) {
      const { data, error } = await client.from("faq").select(FAQ_COLUMNS).eq("id", id).maybeSingle();
      if (error) return fail(error);
      return data ? { ok: true, data: data as AdminFaq } : { ok: false, error: "not_found" };
    },
    async createFaq(input: FaqInput) {
      const { data, error } = await client.from("faq").insert(input).select("id").single();
      return error ? fail(error) : { ok: true, data: { id: (data as { id: number }).id } };
    },
    updateFaq: (id, input, expectedRevision) => updateWithRevision("faq", id, input, expectedRevision),
    setFaqActive: (id, active) => setActive("faq", id, active),
    async listMenus() {
      const { data, error } = await client.from("menus").select(MENU_COLUMNS).order("sort_order").order("id");
      return error ? fail(error) : { ok: true, data: (data ?? []) as AdminMenu[] };
    },
    async getMenu(id) {
      const { data, error } = await client.from("menus").select(MENU_COLUMNS).eq("id", id).maybeSingle();
      if (error) return fail(error);
      return data ? { ok: true, data: data as AdminMenu } : { ok: false, error: "not_found" };
    },
    async createMenu(input: MenuInput) {
      const { data, error } = await client.from("menus").insert(input).select("id").single();
      return error ? fail(error) : { ok: true, data: { id: (data as { id: number }).id } };
    },
    updateMenu: (id, input, expectedRevision) => updateWithRevision("menus", id, input, expectedRevision),
    setMenuActive: (id, active) => setActive("menus", id, active),
    async listApprovals() {
      const { data, error } = await client.rpc("admin_list_approvals");
      return error ? fail(error) : { ok: true, data: (data ?? []) as ApprovalRecord[] };
    },
    approve: (kind, id, revision, sha256, requires) =>
      rpcVoid("admin_approve", { p_kind: kind, p_target_id: id, p_revision: revision, p_sha256: sha256, p_requires: requires }),
    revoke: (kind, id) => rpcVoid("admin_revoke", { p_kind: kind, p_target_id: id }),
    async listHandoffs(status) {
      const { data, error } = await client.rpc("admin_list_handoffs", { p_status: status, p_limit: 100 });
      return error ? fail(error) : { ok: true, data: (data ?? []) as HandoffItem[] };
    },
    async setHandoffStatus(id, status) {
      const { data, error } = await client.rpc("admin_set_handoff_status", { p_id: id, p_status: status });
      if (error) return fail(error);
      // false：対象が無いか、すでにその状態（どちらも画面の操作としては変更なし）
      return data === true || data === false ? { ok: true, data: undefined } : { ok: false, error: "failed" };
    },
    async listNotifications() {
      const { data, error } = await client.rpc("admin_list_notifications", { p_limit: 10 });
      return error ? fail(error) : { ok: true, data: (data ?? []) as NotificationItem[] };
    },
    async listBroadcasts() {
      const { data, error } = await client.rpc("admin_list_broadcasts", { p_limit: 50 });
      return error ? fail(error) : { ok: true, data: (data ?? []) as BroadcastItem[] };
    },
    async getBroadcast(id) {
      const { data, error } = await client.rpc("admin_get_broadcast", { p_id: id });
      if (error) return fail(error);
      const rows = (data ?? []) as BroadcastItem[];
      return rows.length === 1 ? { ok: true, data: rows[0] } : { ok: false, error: "not_found" };
    },
    async createBroadcast(body, recipientCount, recipientsSha256, target = "test") {
      const { data, error } = await client.rpc("admin_broadcast_create", {
        p_body: body,
        p_target: target,
        p_recipient_count: recipientCount,
        p_recipients_sha256: recipientsSha256,
      });
      if (error) return fail(error);
      return typeof data === "number" && Number.isSafeInteger(data) && data > 0 ? { ok: true, data: { id: data } } : { ok: false, error: "failed" };
    },
    async beginBroadcast(id, recipientCount, recipientsSha256, quota) {
      const { data, error } = await client.rpc("admin_broadcast_begin", {
        p_id: id,
        p_recipient_count: recipientCount,
        p_recipients_sha256: recipientsSha256,
        p_quota_limit: quota.limit,
        p_quota_used: quota.limit === null ? null : quota.used,
      });
      if (error) return fail(error);
      const row = (Array.isArray(data) && data.length === 1 ? data[0] : null) as
        | { r_result?: unknown; r_retry_key?: unknown; r_body?: unknown; r_recipient_count?: unknown }
        | null;
      if (!row) return { ok: false, error: "failed" };
      if (row.r_result === "ok") {
        if (typeof row.r_retry_key !== "string" || typeof row.r_body !== "string" || typeof row.r_recipient_count !== "number") return { ok: false, error: "failed" };
        return { ok: true, data: { result: "ok", retryKey: row.r_retry_key, body: row.r_body, recipientCount: row.r_recipient_count } };
      }
      if (row.r_result === "not_found" || row.r_result === "not_draft" || row.r_result === "busy" || row.r_result === "mismatch" || row.r_result === "quota") {
        return { ok: true, data: { result: row.r_result } };
      }
      return { ok: false, error: "failed" };
    },
    async finishBroadcast(id, retryKey, result, httpStatus) {
      const { data, error } = await client.rpc("admin_broadcast_finish", { p_id: id, p_retry_key: retryKey, p_result: result, p_http_status: httpStatus });
      if (error) return fail(error);
      return typeof data === "boolean" ? { ok: true, data } : { ok: false, error: "failed" };
    },
    async resolveBroadcast(id, result) {
      const { data, error } = await client.rpc("admin_broadcast_resolve", { p_id: id, p_result: result });
      if (error) return fail(error);
      return typeof data === "boolean" ? { ok: true, data } : { ok: false, error: "failed" };
    },
  };
}
