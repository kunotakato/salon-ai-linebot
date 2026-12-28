/**
 * オーナー通知の設定（STEP3-④）。通知先は LINE_OWNER_USER_ID（サーバー側の環境変数。値はログに出さない）。
 * 未設定・形式不正のときは通知しない（対応待ちの記録は行う）。
 * 通知先の登録：オーナー本人が LINE Developers の「チャネル基本設定 → あなたのユーザーID」を確認し、
 * 運用者が .env（本番は実行環境の秘密の設定）に設定する。Webhook の userId をログから拾う方式は使わない。
 */
import { LINE_USER_ID_PATTERN, pushText } from "@/lib/line/push";
import type { HandoffDeps } from "./handoff";

type Env = Record<string, string | undefined>;

export function ownerIdState(env: Env = process.env): "ok" | "missing_owner_id" | "invalid_owner_id" {
  const id = env.LINE_OWNER_USER_ID?.trim();
  if (!id) return "missing_owner_id";
  return LINE_USER_ID_PATTERN.test(id) ? "ok" : "invalid_owner_id";
}

export function loadHandoffDeps(accessToken: string, env: Env = process.env): HandoffDeps {
  const state = ownerIdState(env);
  if (state !== "ok") return { push: null, disabledReason: state };
  const to = env.LINE_OWNER_USER_ID!.trim();
  return { push: (text, retryKey, timeoutMs) => pushText({ to, text, accessToken, retryKey, timeoutMs }) };
}
