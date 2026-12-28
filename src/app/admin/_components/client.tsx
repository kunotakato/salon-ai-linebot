"use client";
/** 入力フォーム（入力の誤りを画面に残したまま表示するため、クライアントの部品にする） */
import { useActionState, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { unstable_rethrow, useRouter } from "next/navigation";
import type { FormState } from "../actions";
import { FAQ_CATEGORIES, FAQ_CATEGORY_LABELS, type AdminFaq, type AdminMenu } from "@/lib/admin/types";

const btnPrimary = "inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-emerald-700 px-4 py-2 text-base font-bold text-white active:bg-emerald-800 disabled:opacity-60";
const btnSecondary = "inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-gray-400 bg-white px-4 py-2 text-base font-bold text-gray-800 active:bg-gray-100 disabled:opacity-60";
const input = "block w-full min-h-11 rounded-lg border border-gray-400 bg-white px-3 py-2 text-base text-gray-900";
const label = "mb-1 block text-base font-bold text-gray-900";
const help = "mt-1 text-sm text-gray-600";

export function SubmitButton({ children, variant = "primary", name, value, pendingText = "処理中…" }: { children: React.ReactNode; variant?: "primary" | "secondary"; name?: string; value?: string; pendingText?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" name={name} value={value} disabled={pending} className={variant === "primary" ? btnPrimary : btnSecondary}>
      {pending ? pendingText : children}
    </button>
  );
}

function Errors({ state, title = "保存できませんでした" }: { state: FormState; title?: string }) {
  if (state.errors.length === 0) return null;
  return (
    <div role="alert" className="mb-4 rounded-lg border-2 border-red-600 bg-red-50 p-3 text-base text-red-900">
      <p className="font-bold">{title}</p>
      <ul className="mt-1 list-disc pl-5">{state.errors.map((e) => <li key={e}>{e}</li>)}</ul>
    </div>
  );
}

const initial: FormState = { errors: [] };

export function LoginForm({ action }: { action: (s: FormState, f: FormData) => Promise<FormState> }) {
  const [state, formAction] = useActionState(action, initial);
  return (
    <form action={formAction} className="space-y-4">
      <Errors state={state} title="ログインできませんでした" />
      <div>
        <label htmlFor="email" className={label}>メールアドレス</label>
        <input id="email" name="email" type="email" autoComplete="username" required className={input} />
      </div>
      <div>
        <label htmlFor="password" className={label}>パスワード</label>
        <input id="password" name="password" type="password" autoComplete="current-password" required className={input} />
      </div>
      <SubmitButton pendingText="確認しています…">ログイン</SubmitButton>
    </form>
  );
}

export function FaqForm({ action, faq }: { action: (s: FormState, f: FormData) => Promise<FormState>; faq?: AdminFaq }) {
  const [state, formAction] = useActionState(action, initial);
  return (
    <form action={formAction} className="space-y-4">
      <Errors state={state} />
      {faq && <input type="hidden" name="id" value={faq.id} />}
      {faq && <input type="hidden" name="revision" value={faq.revision} />}
      <div>
        <label htmlFor="category" className={label}>分類</label>
        <select id="category" name="category" defaultValue={faq?.category ?? ""} required className={input}>
          <option value="" disabled>選んでください</option>
          {FAQ_CATEGORIES.map((c) => <option key={c} value={c}>{FAQ_CATEGORY_LABELS[c]}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor="question" className={label}>質問（お客様が送る文の例）</label>
        <input id="question" name="question" defaultValue={faq?.question} required maxLength={200} className={input} />
      </div>
      <div>
        <label htmlFor="answer" className={label}>回答（お客様にそのまま送られます）</label>
        <textarea id="answer" name="answer" defaultValue={faq?.answer} required maxLength={1000} rows={5} className={input} />
      </div>
      <div>
        <label htmlFor="conditions" className={label}>条件・注意（任意）</label>
        <textarea id="conditions" name="conditions" defaultValue={faq?.conditions ?? ""} maxLength={500} rows={2} className={input} />
      </div>
      <div>
        <label htmlFor="keywords" className={label}>キーワード・言い換え（1 行に 1 つ、任意）</label>
        <textarea id="keywords" name="keywords" defaultValue={faq?.keywords.join("\n")} rows={4} className={input} />
        <p className={help}>「Q:」で始めた行は、質問の言い換えとして完全に一致したときに使います。</p>
      </div>
      <div>
        <label htmlFor="sort_order" className={label}>表示順（小さいほど上。任意）</label>
        <input id="sort_order" name="sort_order" inputMode="numeric" defaultValue={faq?.sort_order ?? 0} className={input} />
      </div>
      <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
        保存しただけでは自動回答に使われません。内容を変えると承認は無効になり、確認画面で承認し直すまで回答を止めます。
      </p>
      <div className="space-y-3">
        <SubmitButton name="intent" value="review" pendingText="保存しています…">保存して承認の確認へ進む</SubmitButton>
        <SubmitButton name="intent" value="save" variant="secondary" pendingText="保存しています…">保存だけする（承認しない）</SubmitButton>
      </div>
    </form>
  );
}

export function MenuForm({ action, menu }: { action: (s: FormState, f: FormData) => Promise<FormState>; menu?: AdminMenu }) {
  const [state, formAction] = useActionState(action, initial);
  return (
    <form action={formAction} className="space-y-4">
      <Errors state={state} />
      {menu && <input type="hidden" name="id" value={menu.id} />}
      {menu && <input type="hidden" name="revision" value={menu.revision} />}
      <div>
        <label htmlFor="name" className={label}>メニュー名</label>
        <input id="name" name="name" defaultValue={menu?.name} required maxLength={100} className={input} />
      </div>
      <div>
        <label htmlFor="price_yen" className={label}>料金（円・税込。空欄なら料金は答えない）</label>
        <input id="price_yen" name="price_yen" inputMode="numeric" defaultValue={menu?.price_yen ?? ""} className={input} />
      </div>
      <div>
        <label htmlFor="price_note" className={label}>料金の補足（任意。例：税込。長さにより変動）</label>
        <input id="price_note" name="price_note" defaultValue={menu?.price_note ?? ""} maxLength={200} className={input} />
      </div>
      <div>
        <label htmlFor="duration_min" className={label}>所要時間（分。空欄なら時間は答えない）</label>
        <input id="duration_min" name="duration_min" inputMode="numeric" defaultValue={menu?.duration_min ?? ""} className={input} />
      </div>
      <div>
        <label htmlFor="conditions" className={label}>条件・注意（任意）</label>
        <textarea id="conditions" name="conditions" defaultValue={menu?.conditions ?? ""} maxLength={500} rows={2} className={input} />
      </div>
      <div>
        <label htmlFor="sort_order" className={label}>表示順（任意）</label>
        <input id="sort_order" name="sort_order" inputMode="numeric" defaultValue={menu?.sort_order ?? 0} className={input} />
      </div>
      <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
        料金・時間を変えると、このメニューと、このメニューの料金を使う FAQ の自動回答が止まります。確認画面で承認し直してください。
      </p>
      <div className="space-y-3">
        <SubmitButton name="intent" value="review" pendingText="保存しています…">保存して承認の確認へ進む</SubmitButton>
        <SubmitButton name="intent" value="save" variant="secondary" pendingText="保存しています…">保存だけする（承認しない）</SubmitButton>
      </div>
    </form>
  );
}

/** お知らせの下書き（STEP4）。文だけを受け取る（宛先はサーバーの設定で決まり、フォームでは選べない） */
export function BroadcastForm({ action, maxChars }: { action: (s: FormState, f: FormData) => Promise<FormState>; maxChars: number }) {
  const [state, formAction] = useActionState(action, initial);
  const [text, setText] = useState("");
  const count = [...text.trim()].length;
  return (
    <form action={formAction} className="space-y-4">
      <Errors state={state} />
      <div>
        <label htmlFor="body" className={label}>お知らせの文（お客様にそのまま送られます）</label>
        <textarea id="body" name="body" required rows={6} value={text} onChange={(e) => setText(e.target.value)} className={input} />
        <p className={`${help} ${count > maxChars ? "font-bold text-red-700" : ""}`}>{count} / {maxChars} 文字</p>
      </div>
      <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
        保存しても送信はしません。次の画面で、届く文・宛先の人数・今月の残りの通数を確認してから送信します。保存した文は変えられません（変えるときは作り直してください）。
      </p>
      <SubmitButton pendingText="保存しています…">下書きを保存して確認へ進む</SubmitButton>
    </form>
  );
}

/** 送信の確認：確認の言葉を正しく入力するまで、送信ボタンを押せない（サーバーでも同じ確認をする） */
type NetPhase = "none" | "lost" | "checking" | "check_failed" | "not_draft";
export function ConfirmSendForm({
  action,
  checkStatus,
  id,
  word,
}: {
  action: (f: FormData) => Promise<void>;
  checkStatus: (id: number) => Promise<"draft" | "not_draft" | "unverified">;
  id: number;
  word: string;
}) {
  const [typed, setTyped] = useState("");
  // 通信の失敗の後の段階。"none" 以外のときは送信ボタンを止める。
  // 解除するのは、サーバーから状態を読み取れて、下書き（未送信）だと確かめられたときだけ（確認の要求を出しただけでは解除しない）
  const [net, setNet] = useState<NetPhase>("none");
  const router = useRouter();
  const ready = typed.trim() === word && net === "none";
  // 連打の防止：最初の送信の直後から、同じ画面での 2 回目以降の送信を止める（画面の表示の更新を待たない）。
  // 送信の処理が終われば（結果の画面への移動・通信の失敗を含む）finally で必ず解除する。二重送信の防止の本体はサーバーと DB。
  const sending = useRef(false);
  async function submit(f: FormData) {
    try {
      await action(f);
    } catch (e) {
      unstable_rethrow(e); // 結果の画面への移動（redirect）は Next.js に任せる
      setNet("lost"); // 通信の失敗：エラーの画面にせず、ここで知らせる（自動では再送しない）
    } finally {
      sending.current = false;
    }
  }
  async function check() {
    setNet("checking");
    let r: "draft" | "not_draft" | "unverified";
    try {
      r = await checkStatus(id);
    } catch (e) {
      unstable_rethrow(e); // ログイン画面への移動などは Next.js に任せる
      r = "unverified";
    }
    if (r === "draft") {
      setNet("none");
    } else if (r === "not_draft") {
      setNet("not_draft"); // 送信の禁止を続けたまま、画面を最新の状態に更新する（送信の欄は出なくなる）
      router.refresh();
    } else {
      setNet("check_failed");
    }
  }
  return (
    <form
      action={submit}
      onSubmit={(e) => {
        if (sending.current || net !== "none") e.preventDefault();
        else sending.current = true;
      }}
      className="space-y-3"
    >
      <input type="hidden" name="id" value={id} />
      <div>
        <label htmlFor="confirm" className={label}>送信するには「{word}」と入力してください</label>
        <input id="confirm" name="confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} className={input} />
      </div>
      {net !== "none" && (
        <div role="alert" data-net-phase={net} className="rounded-lg border-2 border-red-600 bg-red-50 p-3 text-base text-red-900">
          {net === "not_draft" ? (
            <p>このお知らせは下書きではありません（送信済み・送信中・結果不明・送信できずのいずれか）。同じお知らせは、もう一度は送信できません。画面を最新の状態に更新しています。</p>
          ) : (
            <>
              <p>
                通信できませんでした。お知らせが送信されたかどうかは分かりません。自動では再送しません。
                もう一度送信する前に、下のボタンで状態を確かめてください。状態が「下書き（未送信）」と確かめられたときだけ、もう一度送信できます。
              </p>
              {net === "check_failed" && <p className="mt-2 font-bold">状態を確かめられませんでした。通信の状態を確認してから、もう一度「状態を確かめる」を押すか、時間をおいてこの画面を開き直してください。</p>}
              <button type="button" onClick={check} disabled={net === "checking"} className={`${btnSecondary} mt-3`}>
                {net === "checking" ? "状態を確かめています…" : "状態を確かめる"}
              </button>
            </>
          )}
        </div>
      )}
      <SendButton ready={ready} />
    </form>
  );
}

function SendButton({ ready }: { ready: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={!ready || pending} className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-red-700 px-4 py-2 text-base font-bold text-white active:bg-red-800 disabled:opacity-40">
      {pending ? "送信しています…" : "この内容で送信する"}
    </button>
  );
}
