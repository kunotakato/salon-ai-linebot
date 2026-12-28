/** 管理画面（STEP3-④ F3）の型。DB の列名に合わせる */
import type { FaqRow, MenuRow } from "@/lib/supabase/rpc";

export type ContentKind = "faq" | "menu";

type Meta = { active: boolean; sort_order: number; revision: number; updated_at: string };
export type AdminFaq = FaqRow & Meta;
export type AdminMenu = MenuRow & Meta;

export type ApprovalRecord = {
  kind: ContentKind;
  target_id: number;
  revision: number;
  sha256: string;
  requires: string[];
  approved_at: string;
};

export type HandoffStatus = "open" | "done";
export type HandoffItem = {
  id: number;
  received_at: string;
  reason: string;
  status: HandoffStatus;
  resolved_at: string | null;
  notified_at: string | null;
};
export type NotificationItem = { attempted_at: string; open_count: number; result: string; http_status: number | null };

export const FAQ_CATEGORIES = ["hours", "price", "parking", "combination", "reservation"] as const;
export type FaqCategory = (typeof FAQ_CATEGORIES)[number];
export const FAQ_CATEGORY_LABELS: Record<FaqCategory, string> = {
  hours: "営業時間・定休日",
  price: "料金",
  parking: "駐車場・アクセス",
  combination: "施術の組み合わせ",
  reservation: "予約について",
};

export type FaqInput = {
  category: FaqCategory;
  question: string;
  answer: string;
  keywords: string[];
  conditions: string | null;
  sort_order: number;
};
export type MenuInput = {
  name: string;
  price_yen: number | null;
  price_note: string | null;
  duration_min: number | null;
  conditions: string | null;
  sort_order: number;
};

/** お知らせの一斉配信（STEP4 FR-04）。DB の private.broadcasts（作成者の ID は返さない） */
export type BroadcastStatus = "draft" | "sending" | "sent" | "failed" | "unknown";
export type BroadcastItem = {
  id: number;
  body: string;
  /** test：試験の宛先。live：友だち全員（recipient_count は通数の見込み（参考値）） */
  target: "test" | "live";
  recipient_count: number;
  /** 宛先の組の指紋（SHA-256、16 進数 64 文字）。宛先の ID そのものは保存しない */
  recipients_sha256: string;
  status: BroadcastStatus;
  quota_limit: number | null;
  quota_used: number | null;
  http_status: number | null;
  resolved_manually: boolean;
  created_at: string;
  sending_at: string | null;
  finished_at: string | null;
};
/** 送信の開始の結果（DB の admin_broadcast_begin） */
export type BroadcastBegin =
  | { result: "ok"; retryKey: string; body: string; recipientCount: number }
  | { result: "not_found" | "not_draft" | "busy" | "mismatch" | "quota" };

/** 失敗の種類（画面に出す文は固定。DB のエラー本文は出さない） */
export type RepoError = "not_found" | "stale" | "invalid" | "duplicate" | "denied" | "failed";
export type RepoResult<T> = { ok: true; data: T } | { ok: false; error: RepoError };

/** 管理画面のデータ操作。実装は Supabase（ログイン中の管理者の権限・RLS）と、ローカルプレビュー用の架空データ */
export interface AdminRepo {
  listFaqs(): Promise<RepoResult<AdminFaq[]>>;
  getFaq(id: number): Promise<RepoResult<AdminFaq>>;
  createFaq(input: FaqInput): Promise<RepoResult<{ id: number }>>;
  /** 画面で表示した版（expectedRevision）のときだけ更新する（編集の競合を防ぐ） */
  updateFaq(id: number, input: FaqInput, expectedRevision: number): Promise<RepoResult<void>>;
  setFaqActive(id: number, active: boolean): Promise<RepoResult<void>>;
  listMenus(): Promise<RepoResult<AdminMenu[]>>;
  getMenu(id: number): Promise<RepoResult<AdminMenu>>;
  createMenu(input: MenuInput): Promise<RepoResult<{ id: number }>>;
  updateMenu(id: number, input: MenuInput, expectedRevision: number): Promise<RepoResult<void>>;
  setMenuActive(id: number, active: boolean): Promise<RepoResult<void>>;
  listApprovals(): Promise<RepoResult<ApprovalRecord[]>>;
  approve(kind: ContentKind, id: number, revision: number, sha256: string, requires: string[]): Promise<RepoResult<void>>;
  revoke(kind: ContentKind, id: number): Promise<RepoResult<void>>;
  listHandoffs(status: HandoffStatus): Promise<RepoResult<HandoffItem[]>>;
  setHandoffStatus(id: number, status: HandoffStatus): Promise<RepoResult<void>>;
  listNotifications(): Promise<RepoResult<NotificationItem[]>>;
  listBroadcasts(): Promise<RepoResult<BroadcastItem[]>>;
  getBroadcast(id: number): Promise<RepoResult<BroadcastItem>>;
  createBroadcast(body: string, recipientCount: number, recipientsSha256: string, target?: "test" | "live"): Promise<RepoResult<{ id: number }>>;
  /** 人数・指紋が下書きと違えば mismatch。quota：送る直前に確かめた上限と使用数（上限なしは null） */
  beginBroadcast(id: number, recipientCount: number, recipientsSha256: string, quota: { limit: number | null; used: number }): Promise<RepoResult<BroadcastBegin>>;
  /** sending のときだけ記録する。記録できなかった（すでに記録済みなど）は data: false */
  finishBroadcast(id: number, retryKey: string, result: "sent" | "failed" | "unknown", httpStatus: number | null): Promise<RepoResult<boolean>>;
  /** 結果不明・止まった送信を、確かめた結果で記録する（再送はしない）。対象外は data: false */
  resolveBroadcast(id: number, result: "sent" | "failed"): Promise<RepoResult<boolean>>;
}
