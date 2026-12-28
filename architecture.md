# 美容室 LINE bot システム設計書 v0.1
2026-12-03 / 架空の美容室を想定した学習用の模擬案件の設計書（実装前の方針。実装との主な差分は末尾に記載）

## 構成
- 学習: Next.js App Router / TypeScript / Tailwind CSS / Vercel Hobby（非商用限定） / Supabase Free / Claude Haiku 4.5 / LINE Messaging API（テスト専用アカウント） / GitHub。
- 商用で運用する場合の構成案: 同じアプリを Cloudflare Workers Paid + OpenNext に移行、Supabase Free、Claude Haiku 4.5、LINE は配信量に応じたプラン。互換性の検証を条件とする。Vercel Pro は代替候補。
- 運用コストの考え方: 小規模店舗向けに固定費を小さくする。主な費用は次のとおり（公式の料金体系、2026-12-03確認。為替・税・利用量で変わる）。
  - LINE: 無料プランは月200通（返信は対象外）。超える場合はライトプラン（月5,000円・税別）など。
  - Cloudflare Workers Paid: 月5ドルから。
  - Supabase Free: 0円（一定期間使わないと休止することがある）。
  - Claude API: 従量課金。明確な質問はAIを使わずに答え、AIは曖昧な表現の分類だけに使って費用を抑える。

## 構成図
```mermaid
flowchart TD
 U[顧客LINE] --> L[LINE Messaging API]
 L --> W[Webhook: 署名検証・重複排除]
 W --> Q[質問分類・FAQ検索]
 Q <--> D[(Supabase)]
 Q --> R{登録済み回答で対応可能?}
 R -->|はい| A[登録済み回答]
 R -->|曖昧な表現| C[Claude: FAQ ID候補選択]
 C --> V{ID・条件の検証}
 V -->|合格| A
 V -->|不明| H[人間対応キュー]
 R -->|予約・個別相談・未登録| H
 A --> L
 H --> L
 H --> O[オーナー通知]
 M[認証済みスマホ管理画面] <--> D
 M --> B[配信確認・残通数確認・重複防止]
 B --> L
```

## 処理設計
1. POST /api/webhook: 生本文のHMAC署名検証、イベントIDを一意保存。再送時の処理状態を管理し二重返信・通知を防止。非テキストは定型案内。長文は上限を設ける。
2. 予約・空き状況・個別施術判断は優先的に人間へ。明確なFAQ一致はAI不要。曖昧な表現はAIで承認済みFAQ IDを選択し、サーバー側で有効IDと適用条件を検証、DBの定型文を返す。複合質問に未解決部分があれば引き継ぐ。AIの自己申告確信度のみで回答しない。
3. 顧客へReply APIで案内し、回答不能時は対応キュー保存とオーナーへのPush通知（事前に友だち登録・通知先確認）。通知失敗は管理画面で確認、上限内で再試行。実際の手動返信はLINE公式管理画面で行い、対応中はbotの競合返信を抑止する方式を検証する。
4. AI API障害は定型案内へ。DB障害は取得不能な情報を答えず手動対応を案内。サーバー全停止は外部監視と手動LINE/電話への切替。監視方式・料金は未確定。LINE既存自動応答との二重返信も検証する。
5. 配信は独自の管理画面から実装する案。送信前に本文・対象・見込み通数を確認、LINE quota/consumptionと内部送信記録を参照し不足なら停止。配信IDとリトライキーで二重送信を抑止し、不明な結果の再送は手動確認。配信対象300人は概算で到達保証ではない。テストは少人数のみ。

## データ・API案
| テーブル | 主な項目 |
|---|---|
| faq | id, question, answer, keywords, conditions, active, updated_at |
| menus | id, name, price, conditions, active, updated_at |
| conversations | id, event_id, customer_ref, category, status, faq_id, created_at, error_code |
| handoffs | id, conversation_id, status, notified_at |
| broadcasts | id, body, estimated_count, status, retry_key, created_at |
| processed_events | event_id (unique), status, updated_at |

顧客参照は対応に必要な範囲のみ、本文保存は同意・保存期間確定後。ログ保存期間の提案30日、未確定。AIに氏名・電話番号等を送らないよう入力を最小化する。Supabase Authの管理者許可リストとRLSを設定、サービスロールはサーバー限定。管理APIは認証と権限を毎回検証。

- GET /api/health: 稼働確認（秘密情報なし）
- /api/admin/faq, /api/admin/menus: 認証済みCRUD
- /api/admin/handoffs: 対応状態管理
- POST /api/admin/broadcast: 確認済み配信（認証・上限・二重送信防止）
- 管理画面: FAQ、メニュー、未対応一覧、会話ログ、配信確認。320px以上で主要操作、44px以上の操作対象を目安。

## 実装順序・合格ゲート
Echo → 署名・重複検証 → DB/定型FAQ → Claude分類 → 通知 → 認証管理画面 → 配信 → 統合試験。各段階のテストを通してから次へ。代表質問・言い換え・予約・未知質問・AI/DB障害・不正署名・重複・未認証アクセス・更新反映・配信上限・二重送信・スマホ操作を検証。返信3秒は目標として測定し保証しない。Cloudflareで実機Echo、認証、API呼び出し、ビルドを検証するまで商用公開不可。

## 未確定事項
正式な店舗情報、既存LINEプラン・権限、通知先、ログ保持と削除、外部監視。予約確定・空き状況回答・外部予約連携・決済・カルテ・多言語は対象外。

## 実装との主な差分（2026-12-28 時点）
- 管理操作は API ルートではなく Next.js の Server Actions で実装。表は `faq`・`menus`（public）と、`processed_events`・`admin_users`・`content_approvals`・`handoffs`・`owner_notifications`・`broadcasts`（private）。`conversations` 表は作らず、会話本文と送信者は保存しない。
- FAQ・メニューの変更は承認制（承認し直すまで自動回答に使わない）。削除は無効化（回答対象から外す・元に戻せる）として実装し、完全な削除はしない。
- スタンプ・画像・動画・音声・ファイル・位置情報には、文字での質問を促す定型文を返す（それ以外の種類には返信しない）。重複の防止はテキストと同じ。
- 配信は、試験用の宛先（1〜5件）への multicast と、友だち全員への broadcast（既定で無効、予算の上限 `LINE_MONTHLY_MESSAGE_CAP` が必須）。試験用の設定と全員用の設定は、通信の型を分けて混同を防ぐ。全員の通数の見込みは LINE の統計（友だち追加の累計、前日・未集計なら前々日）＋余裕の参考値で、取得できないときは送らない。DB は送信直前の見込みと残りの通数を再確認する（マイグレーション `20261228000100_broadcast_live.sql`）。実際のLINEでの配信は未検証。
- 管理画面のトップに今月の LINE の送信数・上限・残りを表示（返信は数えない）。その他のサービスの費用は運用手順書（`docs/operations.md`）で管理。
- AI のモデルは実装時点の Haiku の最新版に変更（コードの `src/lib/ai/faq-classifier.ts` で指定）。
- 外部監視は手順書のみ（監視サービスは未導入）。期限切れの記録の自動削除、商用の実行環境（Cloudflare Workers / OpenNext）での検証は未実施。

## 公式資料（2026-12-03確認）
- https://developers.cloudflare.com/workers/framework-guides/web-apps/opennext/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://supabase.com/kb/faqs/platform/free-project-pausing
- https://supabase.com/pricing
- https://www.lycbiz.com/jp/service/line-official-account/plan/
- https://developers.line.biz/ja/tips/2026/05/28/how-to-count-messages/
- https://developers.line.biz/ja/docs/messaging-api/verify-webhook-signature/
- https://developers.line.biz/ja/docs/messaging-api/receiving-messages/
- https://platform.claude.com/docs/ja/about-claude/pricing
- https://vercel.com/docs/plans/hobby
