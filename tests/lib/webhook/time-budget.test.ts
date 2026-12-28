import { describe, expect, it } from "vitest";
import { LEASE_SAFETY_MARGIN_MS, MIN_CALL_MS, TimeBudget, WEBHOOK_BUDGET_MS, leaseAllowsReply } from "@/lib/webhook/time-budget";
import { RPC_TIMEOUT_MIN_MS } from "@/lib/supabase/rpc";

function budgetAt(startElapsed = 0) {
  const clock = { t: 1000 };
  const budget = new TimeBudget(WEBHOOK_BUDGET_MS, () => clock.t);
  clock.t += startElapsed;
  return { budget, clock };
}

describe("TimeBudget（プロジェクト独自の目標 1,800ms）", () => {
  it("内部予算は 1,800ms、通信の最小値は RPC の下限と同じ", () => {
    expect(WEBHOOK_BUDGET_MS).toBe(1800);
    expect(MIN_CALL_MS).toBe(RPC_TIMEOUT_MIN_MS);
  });

  it("経過・残り時間を単調増加の時計で数える", () => {
    const { budget, clock } = budgetAt();
    clock.t += 250;
    expect(budget.elapsed()).toBe(250);
    expect(budget.remaining()).toBe(1550);
  });

  it("timeoutFor は min(上限, 残り − 残す時間) を返す", () => {
    const { budget, clock } = budgetAt();
    expect(budget.timeoutFor(500, 100)).toBe(500);
    clock.t += 1500; // 残り 300
    expect(budget.timeoutFor(500, 100)).toBe(200);
    expect(budget.timeoutFor(1000, 300)).toBeNull(); // 0 → 通信しない
  });

  it("最小値（100ms）未満なら null（RPC 部品の下限への切り上げで残り時間を超えない）", () => {
    const { budget, clock } = budgetAt();
    clock.t += 1701; // 残り 99
    expect(budget.timeoutFor(500)).toBeNull();
    clock.t -= 2; // 残り 101
    expect(budget.timeoutFor(500)).toBe(101);
  });

  it("予算を超えたら残りは負になり、どの通信も開始しない", () => {
    const { budget, clock } = budgetAt();
    clock.t += 5000;
    expect(budget.remaining()).toBeLessThan(0);
    expect(budget.timeoutFor(500)).toBeNull();
  });
});

describe("leaseAllowsReply（返信許可の残り時間 − 経過 − 送信時間 − 安全余裕 2 秒）", () => {
  it("安全余裕は 2,000ms", () => {
    expect(LEASE_SAFETY_MARGIN_MS).toBe(2000);
  });
  it.each([
    [19_000, 0, 1000, true],
    [3000, 0, 1000, true], // ちょうど 0
    [3000, 1, 1000, false],
    [2500, 0, 300, true],
    [2500, 300, 300, false],
    [0, 0, 100, false], // 残り 0 は常に送信しない
  ])("残り %i・経過 %i・送信 %i → %s", (lease, since, reply, expected) => {
    expect(leaseAllowsReply(lease, since, reply)).toBe(expected);
  });
});
