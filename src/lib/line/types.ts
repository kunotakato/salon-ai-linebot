/** ログに出してよいイベントのメタ情報（本文・userId・replyToken は含めない） */
export type EventMeta = {
  webhookEventId?: string;
  isRedelivery?: boolean;
  eventType: string;
  messageType?: string;
  /** ②-D4 C2：受信ごとの乱数（ログの対応づけ用。利用者のデータから作らない。route が付ける） */
  requestId?: string;
};

/** イベントの分類結果 */
export type ClassifiedEvent =
  | { kind: "invalid" }
  | { kind: "skip"; reason: SkipReason; meta: EventMeta }
  | {
      kind: "text";
      replyToken: string;
      text: string;
      /** テキスト以外（スタンプ・画像など）：本文は空で、定型案内を返す */
      nonText?: true;
      meta: EventMeta;
      /** 重複判定に使う値（形式の検証は返信処理の側で行う。不正なら返信しない） */
      webhookEventId: unknown;
      /** イベント発生時刻（ミリ秒）。形式の検証は返信処理の側で行う */
      timestamp: unknown;
    };

export type SkipReason =
  | "standby_mode"
  | "invalid_mode"
  | "not_message"
  | "not_user_chat"
  | "not_text"
  | "no_reply_token"
  | "empty_text"
  | "text_too_long";

export type ParsedWebhookBody = { ok: true; events: unknown[] } | { ok: false };
