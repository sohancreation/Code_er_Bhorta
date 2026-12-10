import { describe, expect, it } from "vitest";
import { computeBuiltinFact, computeFeature, toHistoryEvent } from "../src/features.ts";
import { BUILTIN_FACT_KEYWORDS, FEATURE_DEFS } from "../src/keywords.ts";
import { createInitialSessionState } from "../src/engine.ts";
import type { BaseEvent, SessionState } from "../src/types.ts";

function baseSession(): SessionState {
  return createInitialSessionState(
    "S-ALL-FEATS",
    {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: "A-1", customer_id: "C-1", balance: 500000 },
        { account_id: "A-2", customer_id: "C-2", balance: 500000 },
      ],
      rules: { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
    { version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
  );
}

function cust(id = "C-1", overrides: Record<string, unknown> = {}) {
  return {
    id,
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 25000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

describe("Complete Keyword Table Coverage (all 8 built-in facts + all 49 features)", () => {
  it("defines exactly 8 built-in facts and 49 concrete features", () => {
    expect(BUILTIN_FACT_KEYWORDS.size).toBe(8);
    expect(FEATURE_DEFS.size).toBe(49);
  });

  it("computes every card, MFS, bill, login, device, reset, and transfer feature accurately", () => {
    const s = baseSession();
    const push = (ev: Record<string, unknown>) => s.history.push(toHistoryEvent(ev as BaseEvent));

    // Seed history at 22:00 - 23:00
    push({ session_id: "S", seq: 2, type: "SIM_SWAP", ts: "2026-12-10T22:10:00+06:00", received_at: "2026-12-10T22:10:00+06:00", customer: cust("C-1") });
    push({ session_id: "S", seq: 3, type: "DEVICE_CHANGE", ts: "2026-12-10T22:15:00+06:00", received_at: "2026-12-10T22:15:00+06:00", customer: cust("C-1"), old_device_id: "D-OLD", new_device_id: "D-NEW" });
    push({ session_id: "S", seq: 4, type: "PASSWORD_RESET", ts: "2026-12-10T22:20:00+06:00", received_at: "2026-12-10T22:20:00+06:00", customer: cust("C-1"), device_id: "D-NEW", method: "CALL_CENTER" });
    push({ session_id: "S", seq: 5, type: "LOGIN", ts: "2026-12-10T22:25:00+06:00", received_at: "2026-12-10T22:25:00+06:00", customer: cust("C-1"), device_id: "D-NEW", geo: "Dhaka", success: false });
    push({ session_id: "S", seq: 6, type: "TRANSFER", ts: "2026-12-10T22:30:00+06:00", received_at: "2026-12-10T22:30:00+06:00", customer: cust("C-1"), account_id: "A-1", amount: 15000, rail: "NPSB", device_id: "D-NEW", geo: "Dhaka", counterparty: { account_id: "X-MULE", bank: "B", name: "M", first_seen: null }, memo: "tx-memo" });
    push({ session_id: "S", seq: 7, type: "LOGIN", ts: "2026-12-10T22:40:00+06:00", received_at: "2026-12-10T22:40:00+06:00", customer: cust("C-1"), device_id: "D-ALT", geo: "Dhaka", success: false });
    push({ session_id: "S", seq: 8, type: "LOGIN", ts: "2026-12-10T22:45:00+06:00", received_at: "2026-12-10T22:45:00+06:00", customer: cust("C-1"), device_id: "D-NEW", geo: "Dhaka", success: true });
    push({ session_id: "S", seq: 9, type: "LOGIN", ts: "2026-12-10T22:46:00+06:00", received_at: "2026-12-10T22:46:00+06:00", customer: cust("C-2"), device_id: "D-NEW", geo: "Dhaka", success: true });
    push({ session_id: "S", seq: 10, type: "BILL_PAY", ts: "2026-12-10T22:50:00+06:00", received_at: "2026-12-10T22:50:00+06:00", customer: cust("C-1"), account_id: "A-1", amount: 500, biller_category: "GAS" });
    push({ session_id: "S", seq: 11, type: "MFS_CASHOUT", ts: "2026-12-10T22:52:00+06:00", received_at: "2026-12-10T22:52:00+06:00", customer: cust("C-1"), account_id: "A-1", amount: 12000, agent_id: "AG-1", geo: "Dhaka", memo: "cash1" });
    push({ session_id: "S", seq: 12, type: "CARD_TXN", ts: "2026-12-10T22:55:00+06:00", received_at: "2026-12-10T22:55:00+06:00", customer: cust("C-1"), account_id: "A-1", amount: 50, card_id: "CARD-1", merchant: { id: "M-1", category: "GROCERY", country: "BD" }, entry_mode: "ONLINE" });
    push({ session_id: "S", seq: 13, type: "TRANSFER", ts: "2026-12-10T22:57:00+06:00", received_at: "2026-12-10T22:57:00+06:00", customer: cust("C-2"), account_id: "A-2", amount: 4000, rail: "NPSB", device_id: "D-2", geo: "Dhaka", counterparty: { account_id: "X-MULE", bank: "B", name: "M", first_seen: null } });
    push({ session_id: "S", seq: 14, type: "CARD_TXN", ts: "2026-12-10T22:58:00+06:00", received_at: "2026-12-10T22:58:00+06:00", customer: cust("C-1"), account_id: "A-1", amount: 800, card_id: "CARD-1", merchant: { id: "M-1", category: "GROCERY", country: "BD" }, entry_mode: "ONLINE" });

    // Current event #1: TRANSFER at 23:00:00 on A-1 / C-1 / D-NEW -> X-MULE
    const curTransfer = {
      session_id: "S",
      seq: 15,
      type: "TRANSFER",
      ts: "2026-12-10T23:00:00+06:00",
      received_at: "2026-12-10T23:00:00+06:00",
      customer: cust("C-1"),
      account_id: "A-1",
      amount: 20000,
      rail: "NPSB",
      device_id: "D-NEW",
      geo: "Dhaka",
      counterparty: { account_id: "X-MULE", bank: "B", name: "M", first_seen: null },
    } as unknown as BaseEvent;
    const curTrH = toHistoryEvent(curTransfer);

    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_sim_swap")).toBe(50);
    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_device_change")).toBe(45);
    expect(computeFeature(s, curTransfer, curTrH, "f.new_device")).toBe("D-NEW");
    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_reset")).toBe(40);
    expect(computeFeature(s, curTransfer, curTrH, "f.last_reset_method")).toBe("CALL_CENTER");
    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_fail")).toBe(20); // 22:40 -> 23:00
    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_login")).toBe(15); // 22:45 -> 23:00
    expect(computeFeature(s, curTransfer, curTrH, "f.mins_since_out")).toBe(2); // 22:58 -> 23:00
    expect(computeFeature(s, curTransfer, curTrH, "f.failed_logins_20m")).toBe(1); // 22:40 exact boundary included!
    expect(computeFeature(s, curTransfer, curTrH, "f.failed_25m")).toBe(1);
    expect(computeFeature(s, curTransfer, curTrH, "f.failed_logins_30m")).toBe(1);
    expect(computeFeature(s, curTransfer, curTrH, "f.failed_logins_45m")).toBe(2); // 22:25 & 22:40
    expect(computeFeature(s, curTransfer, curTrH, "f.failed_logins_60m")).toBe(2);
    expect(computeFeature(s, curTransfer, curTrH, "f.devices_60m")).toBe(2); // D-NEW & D-ALT
    expect(computeFeature(s, curTransfer, curTrH, "f.dev_fail_30m")).toBe(0); // D-NEW failed at 22:25 (35m ago)
    expect(computeFeature(s, curTransfer, curTrH, "f.dev_people_60m")).toBe(2); // C-1 & C-2 on D-NEW
    expect(computeFeature(s, curTransfer, curTrH, "f.dev_big_60m")).toBe(1); // seq 13 transfer 15000 on D-NEW
    expect(computeFeature(s, curTransfer, curTrH, "f.bills_20m")).toBe(1);
    expect(computeFeature(s, curTransfer, curTrH, "f.cashouts_10m")).toBe(1);
    expect(computeFeature(s, curTransfer, curTrH, "f.cash_count_60m")).toBe(1);
    expect(computeFeature(s, curTransfer, curTrH, "f.cash_max_45m")).toBe(12000);
    expect(computeFeature(s, curTransfer, curTrH, "f.agents_90m")).toBe(1); // seq 10 AG-1 (current is TRANSFER, doesn't qualify)
    expect(computeFeature(s, curTransfer, curTrH, "f.cust_amt_60m")).toBe(15000); // TRANSFER seq 13, LOGINs skipped
    expect(computeFeature(s, curTransfer, curTrH, "f.out_count_10m")).toBe(4); // seq 9(22:50 exact!),10,11,12
    expect(computeFeature(s, curTransfer, curTrH, "f.out_count_30m")).toBe(5); // + seq 13(22:30 exact!)
    expect(computeFeature(s, curTransfer, curTrH, "f.out_cnt_60m")).toBe(5);
    expect(computeFeature(s, curTransfer, curTrH, "f.out_sum_15m")).toBe(13350); // 500+12000+50+800
    expect(computeFeature(s, curTransfer, curTrH, "f.out_sum_30m")).toBe(28350); // + 15000 at 22:30 exact boundary
    expect(computeFeature(s, curTransfer, curTrH, "f.out_sum_30m_inc")).toBe(48350); // + current 20000!
    expect(computeFeature(s, curTransfer, curTrH, "f.out_new_sum_90m")).toBe(15000);
    expect(computeFeature(s, curTransfer, curTrH, "f.tr_max_60m")).toBe(15000);
    expect(computeFeature(s, curTransfer, curTrH, "f.last_memo")).toBe("tx-memo");
    expect(computeFeature(s, curTransfer, curTrH, "f.last_out_memo")).toBe("cash1"); // MFS_CASHOUT at 22:52 is later than TRANSFER at 22:30!
    expect(computeFeature(s, curTransfer, curTrH, "f.cp_senders_30m")).toBe(2); // A-1 (seq 13 at 22:30), A-2 (seq 14), current A-1 -> 2 distinct
    expect(computeFeature(s, curTransfer, curTrH, "f.senders_15m")).toBe(2); // A-2 (seq 14 at 22:57) + current A-1 -> 2 distinct!
    expect(computeFeature(s, curTransfer, curTrH, "f.payers_60m")).toBe(2); // A-1 & A-2 earlier
    expect(computeFeature(s, curTransfer, curTrH, "f.senders_to_cp_60m")).toBe(2);
    // Card features on TRANSFER -> key card_id is MISSING -> null!
    expect(computeFeature(s, curTransfer, curTrH, "f.card_cnt_5m")).toBeNull();
    expect(computeFeature(s, curTransfer, curTrH, "f.card_max_120m")).toBeNull();

    // Current event #2: CARD_TXN at 23:00:00 on CARD-1 with amount 5000
    const curCard = {
      session_id: "S",
      seq: 16,
      type: "CARD_TXN",
      ts: "2026-12-10T23:00:00+06:00",
      received_at: "2026-12-10T23:00:00+06:00",
      customer: cust("C-1"),
      account_id: "A-1",
      amount: 5000,
      card_id: "CARD-1",
      merchant: { id: "M-2", category: "ELECTRONICS", country: "US" },
      entry_mode: "ONLINE",
    } as unknown as BaseEvent;
    const curCardH = toHistoryEvent(curCard);

    expect(computeFeature(s, curCard, curCardH, "f.card_cnt_5m")).toBe(2); // 22:55 exact + 22:58
    expect(computeFeature(s, curCard, curCardH, "f.card_count_10m")).toBe(2);
    expect(computeFeature(s, curCard, curCardH, "f.card_txn_15m")).toBe(2);
    expect(computeFeature(s, curCard, curCardH, "f.card_30m")).toBe(2);
    expect(computeFeature(s, curCard, curCardH, "f.small_card_10m")).toBe(1); // only 50 <= 100
    expect(computeFeature(s, curCard, curCardH, "f.card_max_30m")).toBe(800); // excludes current 5000
    expect(computeFeature(s, curCard, curCardH, "f.card_max_120m")).toBe(5000); // includes current 5000!
    // Built-in geo_is_home on CARD_TXN (no geo) -> missing (null)
    expect(computeBuiltinFact(s, curCard, "txn.geo_is_home")).toBeNull();
    expect(computeBuiltinFact(s, curCard, "counterparty.is_new")).toBeNull();

    // Current event #3: MFS_CASHOUT at 23:00:00 with new agent AG-2
    const curMfs = {
      session_id: "S",
      seq: 17,
      type: "MFS_CASHOUT",
      ts: "2026-12-10T23:00:00+06:00",
      received_at: "2026-12-10T23:00:00+06:00",
      customer: cust("C-1"),
      account_id: "A-1",
      amount: 3000,
      agent_id: "AG-2",
      geo: "Dhaka",
    } as unknown as BaseEvent;
    const curMfsH = toHistoryEvent(curMfs);
    expect(computeFeature(s, curMfs, curMfsH, "f.agents_90m")).toBe(2); // AG-1 + current AG-2!
  });
});
