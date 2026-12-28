/**
 * Webhook 1 回分の処理時間の予算（②-D4 C2：受信と回答処理の分離）。
 *
 * - 2,000ms は LINE 公式資料（英語版 Check webhook error causes and statistics）に記載されたタイムアウトの基準
 *   （request_timeout：2 秒以内に応答が返らなかった場合）。1,800ms は、それより短くとる**プロジェクト独自の応答の内部上限**、
 *   1,500ms は同期処理（claim まで）の目標。実行環境で厳密に守れる上限ではない（タイマーの遅れ・CPU の待ちなどで超えることがある）。
 * - C2 では、応答の前に行うのは claim（処理権の取得）まで。一覧の取得・判定・begin・返信・finish は応答の後（after()）で行う。
 *   after() は best-effort で再試行されない（Next.js の公式資料）。C2 は学習・試作向けの改善で、イベントの消失防止は保証しない。
 * - 受信の時点からの経過時間を、単調増加の時計（performance.now）で測る。複数イベントで 1 つの予算を共有する。
 * - 各通信のタイムアウトは「残り時間 − 後の工程のために残す時間」で決め、上限（cap）を超えない。
 * - 計算した時間が通信の最小値（RPC の下限 100ms）に満たない場合は null を返す。呼び出し側は新しい通信を開始しない
 *   （RPC 部品の下限への切り上げによって残り時間を超えないようにするため）。
 */
import { RPC_TIMEOUT_MIN_MS } from "@/lib/supabase/rpc";

/** Webhook 応答の内部上限（プロジェクト独自。LINE の 2 秒より短くとる） */
export const WEBHOOK_BUDGET_MS = 1800;
/** これより短い時間では通信を開始しない */
export const MIN_CALL_MS = RPC_TIMEOUT_MIN_MS;

/** C2 の時間の区切り（いずれも受信の時点から。2026-12-22 承認） */
export type C2Limits = {
  /** 同期処理（claim）の目標。この時点で結果が出ていない claim は「結果待ち」として after で待つ */
  readonly syncTargetMs: number;
  /** 応答の内部上限（予約に失敗したときの処理権の返却も、この時間内に収める） */
  readonly responseCapMs: number;
  /** claim の結果待ちの上限（claim の通信のタイムアウトは、この時点までの残り時間） */
  readonly claimWaitDeadlineMs: number;
  /** 回答処理（after）の期限。replyToken の「受信から 1 分以内」より十分短い */
  readonly afterDeadlineMs: number;
};

export const C2_LIMITS: C2Limits = Object.freeze({
  syncTargetMs: 1500,
  responseCapMs: WEBHOOK_BUDGET_MS,
  claimWaitDeadlineMs: 5000,
  afterDeadlineMs: 25_000,
});

/** claim_event に渡す処理権の期限（秒）。DB は 5〜120 を受け付ける（既定 20）。受信から 25 秒の期限と返信の上限・安全余裕を含めて収まる値 */
export const CLAIM_LEASE_SECONDS = 35;

/** 返信の最短時間と、返信の後に記録のために残す時間（BUDGET の中の式でも使う） */
const REPLY_MIN_MS = 300;
const FINISH_RESERVE_MS = 300;

/** 各工程の上限と、後の工程のために残す時間（ms）。C2：after の中で、受信から 25 秒の期限を共有する */
export const BUDGET = {
  /** 返信の最短時間。これを確保できなければ返信しない */
  replyMin: REPLY_MIN_MS,
  replyCap: 5000,
  /** begin_reply（返信許可） */
  beginCap: 3000,
  /** 返信の後に finish_reply（結果の記録）を呼べるよう残す */
  finishReserve: FINISH_RESERVE_MS,
  finishCap: 3000,
  /** end_without_reply（処理権の返却） */
  endCap: 2000,
  /** ②-D3：FAQ・メニューの一覧の取得（並行で 2 回。Webhook ごとに最大 1 回） */
  catalogCap: 3000,
  /** 一覧の取得の後に、begin（最短）・返信（最短）・記録のために残す時間（= 100 + 300 + 300 = 700） */
  afterCatalogReserve: MIN_CALL_MS + REPLY_MIN_MS + FINISH_RESERVE_MS,
} as const;

/** 返信許可（begin_reply）の残り時間から差し引く安全余裕（DB 設計書 3-4） */
export const LEASE_SAFETY_MARGIN_MS = 2000;

export type Clock = () => number;

export class TimeBudget {
  private readonly startedAt: number;

  constructor(
    private readonly totalMs: number = WEBHOOK_BUDGET_MS,
    private readonly now: Clock = () => performance.now(),
  ) {
    this.startedAt = now();
  }

  elapsed(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  remaining(): number {
    return this.totalMs - this.elapsed();
  }

  /**
   * 次の通信に使えるタイムアウト。min(cap, 残り − reserve) を切り捨てた値。
   * MIN_CALL_MS 未満になる場合は null（通信を開始しない）。
   */
  timeoutFor(cap: number, reserve = 0): number | null {
    const t = Math.floor(Math.min(cap, this.remaining() - reserve));
    return t >= MIN_CALL_MS ? t : null;
  }
}

/**
 * 返信許可の残り時間（begin_reply の戻り値）から、送信してよいかを判定する。
 * 許可を受け取ってからの経過時間・送信のタイムアウト・安全余裕を差し引いて 0 以上なら送信してよい。
 * 残り 0 の場合は常に送信しない。
 */
export function leaseAllowsReply(leaseRemainingMs: number, sinceBeginMs: number, replyTimeoutMs: number): boolean {
  if (leaseRemainingMs <= 0) return false;
  return leaseRemainingMs - sinceBeginMs - replyTimeoutMs - LEASE_SAFETY_MARGIN_MS >= 0;
}
