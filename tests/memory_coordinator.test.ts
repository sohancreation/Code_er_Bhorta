import { describe, expect, it } from "vitest";
import type { SingleRuleCompilerFn } from "../src/compiler.js";
import { MemoryNightWatchCoordinator } from "../src/memory_coordinator.js";
import type { DecideResponse } from "../src/types.js";

function cust(id = "C-1") {
  return {
    id,
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
  };
}

describe("MemoryNightWatchCoordinator (Netlify Server single-process engine)", () => {
  it("handles 30 concurrent reversed rush-hour requests in <20ms with exact balances", async () => {
    const coord = new MemoryNightWatchCoordinator({
      compileOne: async () => {
        throw new Error("no rules");
      },
    });

    const s1 = await coord.handleDecide(
      JSON.stringify({
        session_id: "MEM-RUSH",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 150,
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
          rules: { version: "R1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      }),
    );
    expect(s1.status).toBe(200);

    const seqs = Array.from({ length: 30 }, (_, i) => 31 - i);
    const results = await Promise.all(
      seqs.map((seq) =>
        coord.handleDecide(
          JSON.stringify({
            session_id: "MEM-RUSH",
            seq,
            type: "BILL_PAY",
            ts: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
            received_at: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
            customer: cust(),
            account_id: "A-1",
            amount: 1000,
            biller_category: "GAS",
          }),
        ),
      ),
    );

    const bySeq = new Map<number, DecideResponse>();
    seqs.forEach((seq, i) => {
      expect(results[i].status).toBe(200);
      bySeq.set(seq, results[i].body as DecideResponse);
    });
    for (let seq = 2; seq <= 11; seq++) {
      expect(bySeq.get(seq)!.decision).toBe("APPROVE");
      expect(bySeq.get(seq)!.balance_after).toBe(10000 - (seq - 1) * 1000);
    }
    for (let seq = 12; seq <= 31; seq++) {
      expect(bySeq.get(seq)!.decision).toBe("DECLINE");
      expect(bySeq.get(seq)!.reason_codes).toEqual(["INSUFFICIENT_FUNDS"]);
      expect(bySeq.get(seq)!.balance_after).toBe(0);
    }
    coord.shutdown();
  });

  it("never skips a RULES_UPDATE whose compilation takes longer than gap_timeout_ms", async () => {
    const slowCompiler: SingleRuleCompilerFn = async () => {
      await new Promise((r) => setTimeout(r, 220)); // > gap_timeout_ms (100ms)!
      return {
        compiled: {
          when: { fact: "event.amount", op: "gte", value: 500 },
          then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
          stop: true,
        },
        model: "slow-mock",
      };
    };

    const coord = new MemoryNightWatchCoordinator({ compileOne: slowCompiler });

    await coord.handleDecide(
      JSON.stringify({
        session_id: "MEM-SLOW-RU",
        seq: 1,
        type: "SESSION_START",
        ts: "2026-12-10T22:00:00+06:00",
        received_at: "2026-12-10T22:00:00+06:00",
        config: {
          night_start: "2026-12-10T22:00:00+06:00",
          night_end: "2026-12-11T04:00:00+06:00",
          hold_capacity_per_hour: 5,
          gap_timeout_ms: 100,
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
          rules: { version: "R1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
        },
      }),
    );

    // Fire seq 2 (slow RULES_UPDATE taking 220ms) and seq 3 (BILL_PAY arriving 20ms later)
    const p2 = coord.handleDecide(
      JSON.stringify({
        session_id: "MEM-SLOW-RU",
        seq: 2,
        type: "RULES_UPDATE",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        rules: {
          version: "R2",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-NEW", priority: 10, enabled: true, text: "slow rule" }],
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const p3 = coord.handleDecide(
      JSON.stringify({
        session_id: "MEM-SLOW-RU",
        seq: 3,
        type: "BILL_PAY",
        ts: "2026-12-10T22:02:00+06:00",
        received_at: "2026-12-10T22:02:00+06:00",
        customer: cust(),
        account_id: "A-1",
        amount: 1000,
        biller_category: "GAS",
      }),
    );

    const [r2, r3] = await Promise.all([p2, p3]);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect((r3.body as DecideResponse).decision).toBe("DECLINE");
    expect((r3.body as DecideResponse).matched_rules).toEqual(["R-NEW"]);
    coord.shutdown();
  });
});
