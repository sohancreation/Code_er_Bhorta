import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  compileRuleset,
  extractOutcomeHint,
  parseAndValidateCompiledRule,
  type CompiledRuleBody,
  type SingleRuleCompilerFn,
} from "../src/compiler.ts";
import { handleDecide, type HandleDecideOptions } from "../src/coordinator.ts";
import { InMemorySessionStore } from "../src/store.ts";
import type { DecideResponse, ErrorResponse } from "../src/types.ts";

// Deterministic mock compiler for local unit/integration tests (real LLM compiler tested separately live)
function makeMockCompiler(table: Record<string, CompiledRuleBody>): HandleDecideOptions["compileRulesetFn"] {
  const fn: SingleRuleCompilerFn = async (text: string) => {
    const hit = table[text];
    if (!hit) {
      throw new Error(`No mock rule for text: ${text.slice(0, 80)}`);
    }
    return { compiled: hit, model: "mock" };
  };
  return (rawRuleset, opts) => compileRuleset(rawRuleset, { ...opts, compileOne: fn });
}

function wrapSingleCompiler(fn: SingleRuleCompilerFn): HandleDecideOptions["compileRulesetFn"] {
  return (rawRuleset, opts) => compileRuleset(rawRuleset, { ...opts, compileOne: fn });
}

const NIGHT_0_PATH = process.env.NIGHT_0_PATH ?? "";

const NIGHT_0_RULES: Record<string, CompiledRuleBody> = {
  "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.":
    {
      when: {
        all: [
          { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
          { fact: "counterparty.is_new", op: "eq", value: true },
          {
            any: [
              { fact: "event.amount", op: "gte", value: 50000 },
              { fact: "f.out_count_10m", op: "gte", value: 1 },
            ],
          },
        ],
      },
      then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
      stop: true,
    },
  "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.":
    {
      when: {
        all: [
          { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
          { fact: "counterparty.is_new", op: "eq", value: true },
          {
            any: [
              { fact: "event.amount", op: "gte", value: 50000 },
              { fact: "f.out_count_10m", op: "gte", value: 1 },
            ],
          },
        ],
      },
      then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
      stop: true,
    },
  "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.":
    {
      when: {
        all: [
          { fact: "f.failed_logins_45m", op: "gte", value: 2 },
          { fact: "f.mins_since_sim_swap", op: "lte", value: 60 },
        ],
      },
      then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
      stop: false,
    },
};

function makeCustomer(overrides: Record<string, unknown> = {}) {
  return {
    id: "C-1",
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 365,
    last_active_days: 2,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

function makeStartEvent(
  sessionId: string,
  rules: Array<{ id: string; priority: number; enabled: boolean; text: string }>,
  overrides: Record<string, unknown> = {},
) {
  return {
    session_id: sessionId,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 150,
      accounts: [
        { account_id: "A-1", customer_id: "C-1", balance: 100000 },
        { account_id: "A-2", customer_id: "C-2", balance: 50000 },
      ],
      rules: {
        version: "R-1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules,
      },
      ...overrides,
    },
  };
}

describe("Night 0 practice night (exact replay including OOO wave [4, 3])", () => {
  it.skipIf(!NIGHT_0_PATH || !existsSync(NIGHT_0_PATH))(
    "matches every single expected response field-for-field",
    async () => {
    const night0 = JSON.parse(readFileSync(NIGHT_0_PATH, "utf8")) as {
      deliveries: Array<{ wave: string; event: Record<string, unknown>; status: number; body: DecideResponse }>;
    };

    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler(NIGHT_0_RULES);

    // Send seq 1 and seq 2 sequentially
    for (const idx of [0, 1]) {
      const d = night0.deliveries[idx];
      const res = await handleDecide(JSON.stringify(d.event), store, { compileRulesetFn: compileOne });
      expect(res.status).toBe(d.status);
      expect(res.body).toEqual(d.body);
    }

    // Send OOO wave [4, 3]: seq 4 arrives first, seq 3 arrives 50ms later
    const d3 = night0.deliveries[2];
    const d4 = night0.deliveries[3];
    const p4 = handleDecide(JSON.stringify(d4.event), store, { compileRulesetFn: compileOne });
    await new Promise((r) => setTimeout(r, 50));
    const p3 = handleDecide(JSON.stringify(d3.event), store, { compileRulesetFn: compileOne });
    const [r4, r3] = await Promise.all([p4, p3]);

    expect(r3.status).toBe(d3.status);
    expect(r3.body).toEqual(d3.body);
    expect(r4.status).toBe(d4.status);
    expect(r4.body).toEqual(d4.body);

    // Send seq 5, 6, 7 sequentially
    for (const idx of [4, 5, 6]) {
      const d = night0.deliveries[idx];
      const res = await handleDecide(JSON.stringify(d.event), store, { compileRulesetFn: compileOne });
      expect(res.status).toBe(d.status);
      const body = res.body as DecideResponse;
      expect(body.decision).toBe(d.body.decision);
      expect(body.reason_codes).toEqual(d.body.reason_codes);
      expect(body.matched_rules).toEqual(d.body.matched_rules);
      expect(body.actions).toEqual(d.body.actions);
      expect(body.balance_after).toBe(d.body.balance_after);
      expect(body.facts).toEqual(d.body.facts);
      if (d.body.explanation) {
        expect(typeof body.explanation).toBe("string");
        expect(body.explanation!.length).toBeGreaterThan(0);
      }
    }
  },
  );
});

describe("Validation (Dimension 8)", () => {
  it("handles all 400 error codes without mutating state or consuming seq", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({});

    // MALFORMED_JSON
    expect(await handleDecide("{bad json", store, { compileRulesetFn: compileOne })).toEqual({
      status: 400,
      body: { error: "MALFORMED_JSON" },
    });
    expect(await handleDecide("[1,2,3]", store, { compileRulesetFn: compileOne })).toEqual({
      status: 400,
      body: { error: "MALFORMED_JSON" },
    });

    // MISSING_FIELD
    expect(await handleDecide(JSON.stringify({ session_id: "S-1" }), store, { compileRulesetFn: compileOne })).toEqual({
      status: 400,
      body: { error: "MISSING_FIELD" },
    });

    // UNKNOWN_TYPE
    expect(
      await handleDecide(
        JSON.stringify({
          session_id: "S-1",
          seq: 1,
          type: "FOO_BAR",
          ts: "2026-12-10T22:00:00+06:00",
          received_at: "2026-12-10T22:00:00+06:00",
        }),
        store,
        { compileRulesetFn: compileOne },
      ),
    ).toEqual({ status: 400, body: { error: "UNKNOWN_TYPE" } });

    // UNKNOWN_SESSION
    expect(
      await handleDecide(
        JSON.stringify({
          session_id: "S-UNKNOWN",
          seq: 2,
          type: "SESSION_END",
          ts: "2026-12-10T22:05:00+06:00",
          received_at: "2026-12-10T22:05:00+06:00",
        }),
        store,
        { compileRulesetFn: compileOne },
      ),
    ).toEqual({ status: 400, body: { error: "UNKNOWN_SESSION" } });

    // Start valid session
    const startRes = await handleDecide(JSON.stringify(makeStartEvent("S-VAL", [])), store, { compileRulesetFn: compileOne });
    expect(startRes.status).toBe(200);

    // INVALID_FIELD: non-positive amount on seq 2 (must NOT consume seq 2!)
    const badAmount = await handleDecide(
      JSON.stringify({
        session_id: "S-VAL",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 0,
        biller_category: "ELECTRICITY",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(badAmount).toEqual({ status: 400, body: { error: "INVALID_FIELD" } });

    // INVALID_FIELD: bad calendar date in timestamp
    const badTs = await handleDecide(
      JSON.stringify({
        session_id: "S-VAL",
        seq: 2,
        type: "SESSION_END",
        ts: "2026-02-30T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(badTs).toEqual({ status: 400, body: { error: "INVALID_FIELD" } });

    // MISSING_FIELD: counterparty missing first_seen key (even though null is allowed)
    const missingFirstSeen = await handleDecide(
      JSON.stringify({
        session_id: "S-VAL",
        seq: 2,
        type: "TRANSFER",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 500,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-1", bank: "Bank", name: "Bob" },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(missingFirstSeen).toEqual({ status: 400, body: { error: "MISSING_FIELD" } });

    // UNKNOWN_ACCOUNT on INTERNAL transfer counterparty
    const unknownCp = await handleDecide(
      JSON.stringify({
        session_id: "S-VAL",
        seq: 2,
        type: "TRANSFER",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 500,
        rail: "INTERNAL",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "A-999", bank: "Byte City Bank", name: "Ghost", first_seen: null },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(unknownCp).toEqual({ status: 400, body: { error: "UNKNOWN_ACCOUNT" } });

    // Now valid seq 2 succeeds (proving 400s did NOT take seq 2's turn!)
    const valid2 = await handleDecide(
      JSON.stringify({
        session_id: "S-VAL",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 1000,
        biller_category: "ELECTRICITY",
        extra_unlisted_field: "ignored safely",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(valid2.status).toBe(200);
    expect((valid2.body as DecideResponse).balance_after).toBe(99000);
  });
});

describe("Bank mechanics, ledger, holds, analyst verdicts, freeze, and capacity", () => {
  it("enforces hold capacity per Dhaka hour, internal transfer holds, freeze, and confirmed fraud", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({
      "hold all": {
        when: { fact: "event.amount", op: "gte", value: 1000 },
        then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
        stop: false,
      },
      "decline confirmed fraud": {
        when: { fact: "counterparty.confirmed_fraud", op: "eq", value: true },
        then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
        stop: true,
      },
    });

    await handleDecide(
      JSON.stringify(
        makeStartEvent(
          "S-BANK",
          [
            { id: "R-1", priority: 10, enabled: true, text: "decline confirmed fraud" },
            { id: "R-2", priority: 20, enabled: true, text: "hold all" },
          ],
          { hold_capacity_per_hour: 1 },
        ),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 2: INTERNAL transfer 10000 -> HELD (uses 1/1 capacity for hour 22)
    const r2 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 2,
        type: "TRANSFER",
        ts: "2026-12-10T22:10:00+06:00",
        received_at: "2026-12-10T22:10:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 10000,
        rail: "INTERNAL",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "A-2", bank: "Byte City", name: "Bob", first_seen: null },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r2.body as DecideResponse).decision).toBe("HOLD");
    expect((r2.body as DecideResponse).balance_after).toBe(90000);

    // seq 3: ANALYST_VERDICT LEGIT on seq 2 -> A-2 gets +10000 (50000 -> 60000), capacity still 1/1!
    const r3 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 3,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:15:00+06:00",
        received_at: "2026-12-10T22:15:00+06:00",
        ref_seq: 2,
        verdict: "LEGIT",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r3.body as DecideResponse).decision).toBe("ACK");

    // seq 4: Another transfer in SAME hour 22 -> HOLD becomes APPROVE with HOLD_CAPACITY_EXCEEDED!
    const r4 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 4,
        type: "TRANSFER",
        ts: "2026-12-10T22:20:00+06:00",
        received_at: "2026-12-10T22:20:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 5000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-BAD", bank: "Other", name: "Scammer", first_seen: null },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    const b4 = r4.body as DecideResponse;
    expect(b4.decision).toBe("APPROVE");
    expect(b4.reason_codes).toEqual(["HOLD_CAPACITY_EXCEEDED"]);
    expect(b4.matched_rules).toEqual(["R-2"]);
    expect(b4.balance_after).toBe(85000);

    // seq 5: FRAUD verdict on seq 4 (which was APPROVED, not HELD) -> no balance refund, BUT X-BAD is confirmed_fraud!
    await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 5,
        type: "ANALYST_VERDICT",
        ts: "2026-12-10T22:25:00+06:00",
        received_at: "2026-12-10T22:25:00+06:00",
        ref_seq: 4,
        verdict: "FRAUD",
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 6: Transfer to X-BAD -> matched R-1 -> DECLINE + FREEZE!
    const r6 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 6,
        type: "TRANSFER",
        ts: "2026-12-10T23:05:00+06:00",
        received_at: "2026-12-10T23:05:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 2000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-BAD", bank: "Other", name: "Scammer", first_seen: "2026-12-10" },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    const b6 = r6.body as DecideResponse;
    expect(b6.decision).toBe("DECLINE");
    expect(b6.reason_codes).toEqual(["ACCOUNT_TAKEOVER"]);
    expect(b6.actions).toEqual([{ type: "FREEZE", account_id: "A-1" }]);
    expect(b6.balance_after).toBe(85000);
    expect(b6.facts).toEqual({ "counterparty.confirmed_fraud": true });

    // seq 7: Salary credit into FROZEN A-1 -> still credited!
    const r7 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 7,
        type: "SALARY_CREDIT",
        ts: "2026-12-10T23:10:00+06:00",
        received_at: "2026-12-10T23:10:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 15000,
        source: "ACME",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r7.body as DecideResponse).decision).toBe("APPROVE");
    expect((r7.body as DecideResponse).balance_after).toBe(100000);

    // seq 8: Bill pay from FROZEN A-1 -> DECLINE ACCOUNT_FROZEN at step 2
    const r8 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 8,
        type: "BILL_PAY",
        ts: "2026-12-10T23:15:00+06:00",
        received_at: "2026-12-10T23:15:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 500,
        biller_category: "ELECTRICITY",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r8.body as DecideResponse).decision).toBe("DECLINE");
    expect((r8.body as DecideResponse).reason_codes).toEqual(["ACCOUNT_FROZEN"]);
    expect((r8.body as DecideResponse).balance_after).toBe(100000);

    // seq 9: Check A-2 received the +10000 from seq 2's LEGIT verdict (50000 + 10000 = 60000, now in hour 23 -> HOLD uses 1/1 of hour 23!)
    const r9 = await handleDecide(
      JSON.stringify({
        session_id: "S-BANK",
        seq: 9,
        type: "BILL_PAY",
        ts: "2026-12-10T23:20:00+06:00",
        received_at: "2026-12-10T23:20:00+06:00",
        customer: makeCustomer({ id: "C-2" }),
        account_id: "A-2",
        amount: 60000,
        biller_category: "GAS",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r9.body as DecideResponse).decision).toBe("HOLD");
    expect((r9.body as DecideResponse).balance_after).toBe(0);
  });
});

describe("Concurrency (30-request rush hour), OOO drops, Idempotency & Isolation", () => {
  it("serializes 30 concurrent withdrawals without overdrawing balance", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({});

    await handleDecide(
      JSON.stringify(
        makeStartEvent("S-RUSH", [], {
          accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
        }),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    // Fire 30 simultaneous requests of 1000 Taka each (seq 2..31) in shuffled arrival order!
    const seqs = Array.from({ length: 30 }, (_, i) => i + 2);
    const shuffled = [...seqs].reverse();

    const results = await Promise.all(
      shuffled.map((seq) =>
        handleDecide(
          JSON.stringify({
            session_id: "S-RUSH",
            seq,
            type: "BILL_PAY",
            ts: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
            received_at: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
            customer: makeCustomer(),
            account_id: "A-1",
            amount: 1000,
            biller_category: "ELECTRICITY",
          }),
          store,
          { compileRulesetFn: compileOne },
        ),
      ),
    );

    // Map back by seq
    const bySeq = new Map<number, DecideResponse>();
    shuffled.forEach((seq, i) => {
      expect(results[i].status).toBe(200);
      bySeq.set(seq, results[i].body as DecideResponse);
    });

    // seq 2..11 (10 txns) must APPROVE down to 0; seq 12..31 (20 txns) must DECLINE INSUFFICIENT_FUNDS at 0!
    for (let seq = 2; seq <= 11; seq++) {
      expect(bySeq.get(seq)!.decision).toBe("APPROVE");
      expect(bySeq.get(seq)!.balance_after).toBe(10000 - (seq - 1) * 1000);
    }
    for (let seq = 12; seq <= 31; seq++) {
      expect(bySeq.get(seq)!.decision).toBe("DECLINE");
      expect(bySeq.get(seq)!.reason_codes).toEqual(["INSUFFICIENT_FUNDS"]);
      expect(bySeq.get(seq)!.balance_after).toBe(0);
    }
  });

  it("handles dropped event via gap_timeout_ms and returns 409 STALE_SEQ to late copy", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({});
    await handleDecide(
      JSON.stringify(makeStartEvent("S-DROP", [], { gap_timeout_ms: 120 })),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 2 is dropped! Send seq 3 -> waits 120ms, skips seq 2, processes seq 3
    const t0 = Date.now();
    const r3 = await handleDecide(
      JSON.stringify({
        session_id: "S-DROP",
        seq: 3,
        type: "BILL_PAY",
        ts: "2026-12-10T22:02:00+06:00",
        received_at: "2026-12-10T22:02:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 5000,
        biller_category: "WATER",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    expect(r3.status).toBe(200);
    expect((r3.body as DecideResponse).balance_after).toBe(95000);

    // Late copy of dropped seq 2 arrives -> 409 STALE_SEQ
    const r2Late = await handleDecide(
      JSON.stringify({
        session_id: "S-DROP",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 1000,
        biller_category: "WATER",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(r2Late).toEqual({ status: 409, body: { error: "STALE_SEQ" } });

    // Duplicate of seq 3 with different payload -> 409 PAYLOAD_MISMATCH
    const r3Mismatch = await handleDecide(
      JSON.stringify({
        session_id: "S-DROP",
        seq: 3,
        type: "BILL_PAY",
        ts: "2026-12-10T22:02:00+06:00",
        received_at: "2026-12-10T22:02:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 9999,
        biller_category: "WATER",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(r3Mismatch).toEqual({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });

    // Exact duplicate of seq 3 (different JSON key order!) -> exact same response
    const r3Dup = await handleDecide(
      JSON.stringify({
        biller_category: "WATER",
        amount: 5000,
        account_id: "A-1",
        customer: makeCustomer(),
        received_at: "2026-12-10T22:02:00+06:00",
        ts: "2026-12-10T22:02:00+06:00",
        type: "BILL_PAY",
        seq: 3,
        session_id: "S-DROP",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(r3Dup).toEqual(r3);
  });
});

describe("Operators, strict types, Bangla NFC, unknown facts, and compiler validator", () => {
  it("evaluates strict types, missing facts, empty groups, NFC Bangla, and unknown facts", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({
      "r-type-mismatch": {
        when: { fact: "counterparty.is_new", op: "eq", value: 1 },
        then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: false },
        stop: false,
      },
      "r-not-neq-mismatch": {
        when: {
          all: [
            { not: { fact: "counterparty.is_new", op: "neq", value: 1 } },
            { fact: "event.memo", op: "contains_any", value: ["বিকাশ", "cash"] },
            { fact: "unknown.risk_score", op: "is_missing" },
            { fact: "f.last_memo", op: "is_missing" },
          ],
        },
        then: { decision: "HOLD", reason: "SOCIAL_ENGINEERING_SCAM", freeze: false },
        stop: false,
      },
      "r-disabled": {
        when: { fact: "f.out_sum_90m", op: "gte", value: 0 },
        then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
        stop: true,
      },
    });

    await handleDecide(
      JSON.stringify(
        makeStartEvent("S-OPS", [
          { id: "R-1", priority: 10, enabled: true, text: "r-type-mismatch" },
          { id: "R-2", priority: 20, enabled: true, text: "r-not-neq-mismatch" },
          { id: "R-3", priority: 5, enabled: false, text: "r-disabled" },
        ]),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    const res = await handleDecide(
      JSON.stringify({
        session_id: "S-OPS",
        seq: 2,
        type: "TRANSFER",
        ts: "2026-12-10T22:05:00+06:00",
        received_at: "2026-12-10T22:05:00+06:00",
        customer: makeCustomer({ avg_monthly_out: 0 }),
        account_id: "A-1",
        amount: 5000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-1", bank: "DBBL", name: "Test", first_seen: null },
        memo: "Urgent CASH out please",
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    const b = res.body as DecideResponse;
    // R-1 did NOT match (boolean !== number 1)
    // R-2 DID match (not(false) === true, contains_any matched "CASH", unknown.risk_score is_missing, f.last_memo is_missing)
    // R-3 is disabled -> skipped AND f.out_sum_90m NOT in facts!
    // unknown.risk_score NOT in facts! event.memo NOT in facts!
    expect(b.decision).toBe("HOLD");
    expect(b.matched_rules).toEqual(["R-2"]);
    expect(b.reason_codes).toEqual(["SOCIAL_ENGINEERING_SCAM"]);
    expect(b.facts).toEqual({
      "counterparty.is_new": true,
      "f.last_memo": null,
    });
  });

  it("extractOutcomeHint and parseAndValidateCompiledRule cross-verify outcomes", () => {
    const text =
      "Decline it as an account takeover and freeze the account when the amount is 50000 Taka or more. Once that matches, don't check any further rules.";
    expect(extractOutcomeHint(text)).toEqual({
      decision: "DECLINE",
      reason: "ACCOUNT_TAKEOVER",
      freeze: true,
      stop: true,
    });

    const parsed = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "event.amount", op: "gte", value: 50000 },
        then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: false,
      }),
      text,
    );
    // Deterministic cross-check corrects freeze & stop from fixed outcome wording!
    expect(parsed).toEqual({
      when: { fact: "event.amount", op: "gte", value: 50000 },
      then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true },
      stop: true,
    });

    // Window-number guard rejects hallucinated 60m feature when rule text says 30 minutes
    const badWin = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "f.senders_to_cp_60m", op: "gte", value: 3 },
        then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
        stop: false,
      }),
      "If the number of different accounts among earlier transfers to the same payee in the 30 minutes before this event, including this event, is 3 or more, hold it as mule activity, and keep checking the rest.",
    );
    expect(badWin).toBeNull();

    // Strict keyword-table guard rejects typoed f.* keyword while allowing explicit unknown.* facts
    const badTypo = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "f.cash_count_10m", op: "gte", value: 2 },
        then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
        stop: false,
      }),
      "If the number of earlier MFS cash-outs of the same account in the 10 minutes before this event is 2 or more, hold it as mule activity, and keep checking the rest.",
    );
    expect(badTypo).toBeNull();

    const validUnknown = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "unknown.risk_score", op: "gte", value: 80 },
        then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: true,
      }),
      "If the customer's risk score is 80 or more, decline it as an account takeover, and don't check any further rules.",
    );
    expect(validUnknown).not.toBeNull();
  });

  it("handles 422 COMPILATION_FAILED on SESSION_START and RULES_UPDATE per Rule Language §1.8", async () => {
    const store = new InMemorySessionStore();
    const failCompiler: SingleRuleCompilerFn = async () => {
      throw new Error("boom");
    };

    const s1 = await handleDecide(
      JSON.stringify(
        makeStartEvent("S-422", [
          { id: "R-1", priority: 10, enabled: true, text: "uncompilable" },
        ]),
      ),
      store,
      { compileRulesetFn: wrapSingleCompiler(failCompiler) },
    );
    expect(s1).toEqual({ status: 422, body: { error: "COMPILATION_FAILED" } });

    // Duplicate of failed SESSION_START returns same 422
    const s1Dup = await handleDecide(
      JSON.stringify(
        makeStartEvent("S-422", [
          { id: "R-1", priority: 10, enabled: true, text: "uncompilable" },
        ]),
      ),
      store,
      { compileRulesetFn: wrapSingleCompiler(failCompiler) },
    );
    expect(s1Dup).toEqual({ status: 422, body: { error: "COMPILATION_FAILED" } });

    // Night STILL exists with its accounts and default (no rules) -> seq 2 gets default APPROVE!
    const s2 = await handleDecide(
      JSON.stringify({
        session_id: "S-422",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:05:00+06:00",
        received_at: "2026-12-10T22:05:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 2000,
        biller_category: "GAS",
      }),
      store,
      { compileRulesetFn: wrapSingleCompiler(failCompiler) },
    );
    expect(s2.status).toBe(200);
    expect((s2.body as DecideResponse).decision).toBe("APPROVE");
    expect((s2.body as DecideResponse).balance_after).toBe(98000);
  });
});

describe("Feature edge cases (inclusive vs exclusive, last_memo null, count_distinct, first_seen_days, mins_since_beneficiary_add)", () => {
  it("computes subtle built-in facts and features accurately", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({
      "all-feats": {
        when: {
          all: [
            { fact: "account.balance", op: "gte", value: 0 },
            { fact: "txn.hour", op: "eq", value: 23 },
            { fact: "txn.geo_is_home", op: "eq", value: false },
            { fact: "txn.amount_pct_of_monthly_avg", op: "gte", value: 0 },
            { fact: "counterparty.first_seen_days", op: "gte", value: 0 },
            { fact: "counterparty.mins_since_beneficiary_add", op: "gte", value: 0 },
            { fact: "f.out_sum_30m", op: "gte", value: 0 },
            { fact: "f.out_sum_30m_inc", op: "gte", value: 0 },
            { fact: "f.payers_60m", op: "gte", value: 0 },
            { fact: "f.senders_to_cp_60m", op: "gte", value: 0 },
            { fact: "f.last_memo", op: "is_missing" },
          ],
        },
        then: { decision: "APPROVE", reason: "NONE", freeze: false },
        stop: false,
      },
    });

    await handleDecide(
      JSON.stringify(
        makeStartEvent("S-FEAT", [{ id: "R-F", priority: 10, enabled: true, text: "all-feats" }]),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 2: BENEFICIARY_ADD at 23:00:00
    await handleDecide(
      JSON.stringify({
        session_id: "S-FEAT",
        seq: 2,
        type: "BENEFICIARY_ADD",
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        customer: makeCustomer(),
        beneficiary: { account_id: "X-99", bank: "Bank", name: "Payee" },
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 3: Earlier transfer from A-1 to X-99 WITH memo at 23:05:00
    await handleDecide(
      JSON.stringify({
        session_id: "S-FEAT",
        seq: 3,
        type: "TRANSFER",
        ts: "2026-12-10T23:05:00+06:00",
        received_at: "2026-12-10T23:05:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 3000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-99", bank: "Bank", name: "Payee", first_seen: "2026-12-05" },
        memo: "first memo",
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 4: Latest earlier transfer from A-1 to X-OTHER WITHOUT memo (null) at 23:10:00
    await handleDecide(
      JSON.stringify({
        session_id: "S-FEAT",
        seq: 4,
        type: "TRANSFER",
        ts: "2026-12-10T23:10:00+06:00",
        received_at: "2026-12-10T23:10:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 2000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Dhaka",
        counterparty: { account_id: "X-OTHER", bank: "Bank", name: "Other", first_seen: "2026-12-01" },
        memo: null,
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 5: Transfer from A-2 to X-99 at 23:12:00 (another sender to X-99!)
    await handleDecide(
      JSON.stringify({
        session_id: "S-FEAT",
        seq: 5,
        type: "TRANSFER",
        ts: "2026-12-10T23:12:00+06:00",
        received_at: "2026-12-10T23:12:00+06:00",
        customer: makeCustomer({ id: "C-2" }),
        account_id: "A-2",
        amount: 1000,
        rail: "NPSB",
        device_id: "D-2",
        geo: "Dhaka",
        counterparty: { account_id: "X-99", bank: "Bank", name: "Payee", first_seen: null },
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 6: Current transfer from A-1 to X-99 at 23:15:59 (15 mins 59 secs since beneficiary add -> 15 mins rounded down!)
    const r6 = await handleDecide(
      JSON.stringify({
        session_id: "S-FEAT",
        seq: 6,
        type: "TRANSFER",
        ts: "2026-12-10T23:15:59+06:00",
        received_at: "2026-12-10T23:15:59+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 4000,
        rail: "NPSB",
        device_id: "D-1",
        geo: "Chattogram",
        counterparty: { account_id: "X-99", bank: "Bank", name: "Payee", first_seen: "2026-12-05" },
      }),
      store,
      { compileRulesetFn: compileOne },
    );

    const b6 = r6.body as DecideResponse;
    expect(b6.facts).toEqual({
      "account.balance": 95000, // 100000 - 3000 - 2000
      "txn.hour": 23,
      "txn.geo_is_home": false,
      "txn.amount_pct_of_monthly_avg": 20, // floor(4000 * 100 / 20000)
      "counterparty.first_seen_days": 5, // 2026-12-10 minus 2026-12-05
      "counterparty.mins_since_beneficiary_add": 15, // floor(15m59s / 60s)
      "f.out_sum_30m": 5000, // 3000 + 2000 (excludes current 4000)
      "f.out_sum_30m_inc": 9000, // 3000 + 2000 + 4000 (includes current!)
      "f.payers_60m": 2, // A-1 (seq 3) and A-2 (seq 5)
      "f.senders_to_cp_60m": 2, // A-1 and A-2 (A-1 already counted, current A-1 is same distinct value)
      "f.last_memo": null, // seq 4 was latest TRANSFER of A-1 and had memo: null!
    });
  });
});

describe("Priority tie-breaking, stop facts reporting, failed RULES_UPDATE, and slow compile guard", () => {
  it("breaks priority ties by id code-point order and still reports all enabled rules' facts after stop:true", async () => {
    const store = new InMemorySessionStore();
    const compileOne = makeMockCompiler({
      "r-10": {
        when: { fact: "event.amount", op: "gte", value: 100 },
        then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: true,
      },
      "r-2": {
        when: { fact: "f.bills_20m", op: "gte", value: 0 },
        then: { decision: "DECLINE", reason: "MULE_ACTIVITY", freeze: true },
        stop: false,
      },
    });

    await handleDecide(
      JSON.stringify(
        makeStartEvent("S-TIE", [
          // Same priority 10: "R-10" < "R-2" in ascending code-point order!
          { id: "R-2", priority: 10, enabled: true, text: "r-2" },
          { id: "R-10", priority: 10, enabled: true, text: "r-10" },
        ]),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    const res = await handleDecide(
      JSON.stringify({
        session_id: "S-TIE",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:05:00+06:00",
        received_at: "2026-12-10T22:05:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 500,
        biller_category: "GAS",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    const b = res.body as DecideResponse;
    // R-10 ran first and stopped, so R-2 did NOT match — yet R-2's feature f.bills_20m IS in facts!
    expect(b.decision).toBe("HOLD");
    expect(b.matched_rules).toEqual(["R-10"]);
    expect(b.reason_codes).toEqual(["ACCOUNT_TAKEOVER"]);
    expect(b.facts).toEqual({ "f.bills_20m": 0 });
  });

  it("keeps previous ruleset after failed RULES_UPDATE 422 and protects slow RULES_UPDATE from gap skip", async () => {
    const store = new InMemorySessionStore();
    const compileOne = wrapSingleCompiler(async (text) => {
      if (text === "fail-me") throw new Error("cannot compile");
      if (text === "slow-rule") {
        await new Promise((r) => setTimeout(r, 200)); // > gap_timeout_ms (100ms)!
        return {
          compiled: {
            when: { fact: "event.amount", op: "gte", value: 100 },
            then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false },
            stop: true,
          },
          model: "mock-slow",
        };
      }
      return {
        compiled: {
          when: { fact: "event.amount", op: "gte", value: 100 },
          then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false },
          stop: false,
        },
        model: "mock",
      };
    });

    await handleDecide(
      JSON.stringify(
        makeStartEvent(
          "S-RU",
          [{ id: "R-OLD", priority: 10, enabled: true, text: "old-rule" }],
          { gap_timeout_ms: 100 },
        ),
      ),
      store,
      { compileRulesetFn: compileOne },
    );

    // seq 2: failed RULES_UPDATE -> 422, takes its turn, keeps R-OLD active
    const r2 = await handleDecide(
      JSON.stringify({
        session_id: "S-RU",
        seq: 2,
        type: "RULES_UPDATE",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        rules: {
          version: "R-BAD",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-BAD", priority: 10, enabled: true, text: "fail-me" }],
        },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(r2).toEqual({ status: 422, body: { error: "COMPILATION_FAILED" } });

    // seq 3: still evaluated against R-OLD (HOLD!)
    const r3 = await handleDecide(
      JSON.stringify({
        session_id: "S-RU",
        seq: 3,
        type: "BILL_PAY",
        ts: "2026-12-10T22:02:00+06:00",
        received_at: "2026-12-10T22:02:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 200,
        biller_category: "GAS",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect((r3.body as DecideResponse).decision).toBe("HOLD");
    expect((r3.body as DecideResponse).matched_rules).toEqual(["R-OLD"]);

    // seq 4 (slow RULES_UPDATE taking 200ms > gap_timeout_ms=100ms) + concurrent seq 5 arriving 20ms later!
    const p4 = handleDecide(
      JSON.stringify({
        session_id: "S-RU",
        seq: 4,
        type: "RULES_UPDATE",
        ts: "2026-12-10T22:03:00+06:00",
        received_at: "2026-12-10T22:03:00+06:00",
        rules: {
          version: "R-SLOW",
          default: { decision: "APPROVE", reason: "NONE" },
          rules: [{ id: "R-SLOW", priority: 10, enabled: true, text: "slow-rule" }],
        },
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    await new Promise((r) => setTimeout(r, 20));
    const p5 = handleDecide(
      JSON.stringify({
        session_id: "S-RU",
        seq: 5,
        type: "BILL_PAY",
        ts: "2026-12-10T22:04:00+06:00",
        received_at: "2026-12-10T22:04:00+06:00",
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 200,
        biller_category: "GAS",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    const [r4, r5] = await Promise.all([p4, p5]);
    expect(r4.status).toBe(200);
    expect(r5.status).toBe(200);
    expect((r5.body as DecideResponse).decision).toBe("DECLINE");
    expect((r5.body as DecideResponse).matched_rules).toEqual(["R-SLOW"]);
  });

  it("accepts type-mismatched gt/gte/contains_any ASTs and handles >32-bit integers", async () => {
    const gteStr = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "event.amount", op: "gte", value: "7000" },
        then: { decision: "HOLD", reason: "CARD_TESTING", freeze: false },
        stop: false,
      }),
      'If the amount is at least the string "7000", hold it as card testing, and keep checking the rest.',
    );
    expect(gteStr).not.toBeNull();
    expect(gteStr!.when).toEqual({ fact: "event.amount", op: "gte", value: "7000" });

    const containsNum = parseAndValidateCompiledRule(
      JSON.stringify({
        when: { fact: "event.memo", op: "contains_any", value: [123] },
        then: { decision: "HOLD", reason: "NONE", freeze: false },
        stop: false,
      }),
      "If the memo contains any of these, ignoring case: the number 123, hold it with no fraud reason, and keep checking the rest.",
    );
    expect(containsNum).not.toBeNull();

    const store = new InMemorySessionStore();
    const bigAmt = 3_000_000_000; // exceeds 32-bit signed integer max (2,147,483,647)
    const compileOne = makeMockCompiler({
      "r-type-mismatch": gteStr!,
      "r-big-int": {
        when: { fact: "event.amount", op: "gte", value: 2_500_000_000 },
        then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false },
        stop: false,
      },
    });
    await handleDecide(
      JSON.stringify(
        makeStartEvent(
          "S-BIG",
          [
            { id: "R-TM", priority: 10, enabled: true, text: "r-type-mismatch" },
            { id: "R-BIG", priority: 20, enabled: true, text: "r-big-int" },
          ],
          { accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10_000_000_000 }] },
        ),
      ),
      store,
      { compileRulesetFn: compileOne },
    );
    const res = await handleDecide(
      JSON.stringify({
        session_id: "S-BIG",
        seq: 2,
        type: "BILL_PAY",
        ts: "2026-12-10T22:01:00+06:00",
        received_at: "2026-12-10T22:01:00+06:00",
        customer: makeCustomer({ avg_monthly_out: 1_000_000_000 }),
        account_id: "A-1",
        amount: bigAmt,
        biller_category: "ELECTRICITY",
      }),
      store,
      { compileRulesetFn: compileOne },
    );
    expect(res.status).toBe(200);
    const body = res.body as DecideResponse;
    expect(body.decision).toBe("HOLD");
    expect(body.matched_rules).toEqual(["R-BIG"]); // R-TM did NOT match because "7000" !== number
    expect(body.balance_after).toBe(7_000_000_000);
  });
});
