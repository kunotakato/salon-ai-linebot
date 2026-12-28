/**
 * F5-A：ローカルの PostgreSQL（Supabase の最小の代用）に適用したマイグレーションと、アプリの照合・判定を通しで確かめる。
 * - 通常の `npm test` では実行しない（環境変数 LOCAL_PG_PSQL・LOCAL_PG_HOST・LOCAL_PG_DB があるときだけ）。
 * - DB は試験専用（架空データ・ソケット接続のみ・秘密情報なし）。前提：試験用の関数 t.q と架空データ（20_fixture.sql）を入れた DB。
 * - Bot の読み取り（bot_list_*）は service_role、承認・編集は管理者（authenticated・auth.uid()）として実行する。
 * 確かめること：① 承認対象 ID とハッシュの結び付き ② 無関係なメニュー ③ 料金・所要時間の変更 と、未承認の内容に答えないこと。
 */
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { buildCatalogIndex, loadApprovals } from "@/lib/answer/catalog-index";
import { approvalRowsToEntries } from "@/lib/answer/catalog-loader";
import { faqContentHash, menuContentHash } from "@/lib/answer/content-hash";
import { decideWithCatalog } from "@/lib/answer/decide";
import { type FaqRow, type MenuRow, RPC_SPECS } from "@/lib/supabase/rpc";

const env = process.env;
const enabled = Boolean(env.LOCAL_PG_PSQL && env.LOCAL_PG_HOST && env.LOCAL_PG_DB);
const ADMIN = "00000000-0000-4000-8000-00000000a001";

function psql(sql: string): string {
  return execFileSync(
    env.LOCAL_PG_PSQL as string,
    ["-h", env.LOCAL_PG_HOST as string, "-p", env.LOCAL_PG_PORT ?? "55432", "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", env.LOCAL_PG_DB as string],
    { input: sql, encoding: "utf8" },
  ).trim();
}
const as = (role: "authenticated" | "service_role", sql: string) =>
  psql(`select t.q('${role}', ${role === "authenticated" ? `'${ADMIN}'` : "null"}, $x$${sql}$x$);`);
const admin = (sql: string) => as("authenticated", sql);

function botList(fn: "bot_list_active_faqs" | "bot_list_active_menus" | "bot_list_approvals"): unknown[] {
  const r = as("service_role", `select coalesce(json_agg(x), '[]')::text from public.${fn}() x`);
  expect(r.startsWith("ok:"), r).toBe(true);
  const parsed = (RPC_SPECS[fn].parse as (j: unknown) => unknown[] | undefined)(JSON.parse(r.slice(3)));
  expect(parsed, `${fn} の形式`).toBeDefined();
  return parsed as unknown[];
}

/** Bot と同じ手順で取得・照合し、FAQ・メニューごとに「答えるか」と、FAQ の質問への実際の判定を返す */
async function bot() {
  const faqs = botList("bot_list_active_faqs") as FaqRow[];
  const menus = botList("bot_list_active_menus") as MenuRow[];
  const index = await buildCatalogIndex(faqs, menus, loadApprovals(approvalRowsToEntries(botList("bot_list_approvals") as never)));
  const replies = Object.fromEntries(faqs.map((f) => [f.id, decideWithCatalog(f.question, index).kind]));
  return {
    faq: Object.fromEntries(index.faqs.map((f) => [f.row.id, f.answerable])),
    menu: Object.fromEntries(index.menus.map((m) => [m.row.id, m.approved])),
    replies,
    faqs,
    menus,
  };
}
const revision = (table: "faq" | "menus", id: number) => Number(psql(`select revision from public.${table} where id = ${id}`));
async function faqHash(id: number) {
  return faqContentHash((await bot()).faqs.find((f) => f.id === id) as FaqRow);
}
async function menuHash(id: number) {
  return menuContentHash((await bot()).menus.find((m) => m.id === id) as MenuRow);
}
const arr = (hashes: string[]) => `array[${hashes.map((h) => `'${h}'`).join(",")}]::text[]`;
const approve = (kind: "faq" | "menu", id: number, hash: string, requires: string[] = []) =>
  admin(`select public.admin_approve('${kind}', ${id}, ${revision(kind === "faq" ? "faq" : "menus", id)}, '${hash}', ${arr(requires)})`);
const update = (table: "faq" | "menus", id: number, set: string) =>
  admin(`with u as (update public.${table} set ${set} where id = ${id} returning 1) select count(*) from u`);

/** 期待：答える FAQ の ID だけを列挙（ほかはすべて答えない＝スタッフの案内）。FAQ の質問への判定も一致すること */
async function expectAnswering(faqIds: number[], menuIds: number[]) {
  const b = await bot();
  expect(b.faq).toEqual({ 1: faqIds.includes(1), 2: faqIds.includes(2), 3: faqIds.includes(3), 4: faqIds.includes(4) });
  expect(b.menu).toEqual({ 1: menuIds.includes(1), 2: menuIds.includes(2), 3: menuIds.includes(3) });
  for (const [id, kind] of Object.entries(b.replies)) expect(kind, `FAQ ${id} の質問への判定`).toBe(faqIds.includes(Number(id)) ? "answer" : "staff");
}

describe.skipIf(!enabled)("F5-A ローカル PostgreSQL ＋ アプリの照合（架空データ）", () => {
  it("S0 何も承認していない → どれにも答えない", async () => {
    await expectAnswering([], []);
  });

  it("S1 正しい承認 → その FAQ・メニューだけに答える", async () => {
    expect(approve("menu", 1, await menuHash(1))).toMatch(/^ok:/);
    expect(approve("faq", 2, await faqHash(2), [await menuHash(1)])).toMatch(/^ok:/);
    await expectAnswering([2], [1]);
  });

  it("S2 ① FAQ A に FAQ B のハッシュ、メニュー A にメニュー B のハッシュ（管理者の直接の RPC）→ A・B のどちらにも答えない", async () => {
    expect(approve("faq", 1, await faqHash(3))).toMatch(/^ok:/); // DB はハッシュの中身を判定できないため受け付ける
    expect(approve("menu", 2, await menuHash(3))).toMatch(/^ok:/);
    await expectAnswering([2], [1]);
  });

  it("S3 ② 無関係なメニューの関連付け → DB が拒否。DB に直接入っても Bot は答えない", async () => {
    expect(approve("menu", 2, await menuHash(2))).toMatch(/^ok:/); // トリートメントを正しく承認し直す
    await expectAnswering([2], [1, 2]);
    expect(approve("faq", 2, await faqHash(2), [await menuHash(2)])).toBe("err:22023");
    expect(approve("faq", 2, await faqHash(2), [await menuHash(1), await menuHash(2)])).toBe("err:22023");
    await expectAnswering([2], [1, 2]); // 拒否された承認は、既存の承認を変えない
    // 関数を通さず表に直接入れた場合（旧データ・運用者の SQL の誤り）
    psql(`update private.content_approvals set revoked_at = now() where kind = 'faq' and target_id = 2 and revoked_at is null;
          insert into private.content_approvals (kind, target_id, revision, sha256, requires) values ('faq', 2, ${revision("faq", 2)}, '${await faqHash(2)}', ${arr([await menuHash(2)])});`);
    await expectAnswering([], [1, 2]);
    expect(approve("faq", 2, await faqHash(2), [await menuHash(1)])).toMatch(/^ok:/);
    await expectAnswering([2], [1, 2]);
  });

  it("S4 ③ 料金の変更 → 止まる。メニュー・FAQ を承認し直しても、文が古い料金なら答えない。文を直して承認すれば答える", async () => {
    expect(update("menus", 1, "price_yen = 4950")).toBe("ok:1");
    await expectAnswering([], [2]);
    expect(approve("menu", 1, await menuHash(1))).toMatch(/^ok:/);
    await expectAnswering([], [1, 2]);
    expect(approve("faq", 2, await faqHash(2), [await menuHash(1)])).toMatch(/^ok:/);
    await expectAnswering([], [1, 2]); // 文は 4,400 円のまま
    expect(update("faq", 2, "answer = '【架空】カットは4,950円です。'")).toBe("ok:1");
    expect(approve("faq", 2, await faqHash(2), [await menuHash(1)])).toMatch(/^ok:/);
    await expectAnswering([2], [1, 2]);
  });

  it("S5 ③ 所要時間の変更 → 止まる。承認し直しても、文が古い時間なら答えない", async () => {
    expect(approve("faq", 4, await faqHash(4))).toBe("err:22023"); // 時間を述べる FAQ は関連メニューが必須
    expect(approve("menu", 3, await menuHash(3))).toMatch(/^ok:/);
    expect(approve("faq", 4, await faqHash(4), [await menuHash(1), await menuHash(3)])).toMatch(/^ok:/); // 60＋90＝2時間半
    await expectAnswering([2, 4], [1, 2, 3]);
    expect(update("menus", 3, "duration_min = 120")).toBe("ok:1");
    await expectAnswering([2], [1, 2]);
    expect(approve("menu", 3, await menuHash(3))).toMatch(/^ok:/);
    expect(approve("faq", 4, await faqHash(4), [await menuHash(1), await menuHash(3)])).toMatch(/^ok:/);
    await expectAnswering([2], [1, 2, 3]); // 文は 2時間半のまま（60＋120 と一致しない）
  });

  it("S6 取り消し → 答えない", async () => {
    expect(admin("select public.admin_revoke('faq', 2)")).toBe("ok:1");
    await expectAnswering([], [1, 2, 3]);
  });
});
