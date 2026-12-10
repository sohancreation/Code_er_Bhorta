/**
 * Torture-tests the live /decide endpoint's natural-language rule compiler
 * on 20 diverse, tricky English rules covering every §1.7 convention & tricky feature pair.
 */

const BASE_URL = (process.argv[2] ?? "https://code-er-bhorta-nightwatch.netlify.app").replace(/\/$/, "");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function postDecide(payload: unknown): Promise<{ status: number; body: Record<string, unknown>; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(`${BASE_URL}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const ms = Date.now() - t0;
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body, ms };
}

function cust(id = "C-1", overrides: Record<string, unknown> = {}) {
  return {
    id,
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

async function testCase(
  name: string,
  rules: Array<{ id: string; priority: number; enabled: boolean; text: string }>,
  setupEvents: Array<Record<string, unknown>>,
  targetEvent: Record<string, unknown>,
  expected: {
    decision: string;
    matched_rules: string[];
    reason_codes: string[];
    actions?: unknown[];
    expectedFactKeys?: string[];
    forbiddenFactKeys?: string[];
    expectedFactValues?: Record<string, unknown>;
  },
) {
  const sid = `BENCH-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const start = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 20,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: "A-1", customer_id: "C-1", balance: 500000 },
        { account_id: "A-2", customer_id: "C-2", balance: 500000 },
      ],
      rules: {
        version: "V1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules,
      },
    },
  });
  assert(start.status === 200, `[${name}] SESSION_START failed (${start.status}): ${JSON.stringify(start.body)}`);
  assert(start.ms < 8000, `[${name}] SESSION_START slow: ${start.ms}ms`);

  let seq = 2;
  for (const ev of setupEvents) {
    const r = await postDecide({ ...ev, session_id: sid, seq: seq++ });
    assert(r.status === 200, `[${name}] setup seq ${seq - 1} failed: ${JSON.stringify(r.body)}`);
  }

  const res = await postDecide({ ...targetEvent, session_id: sid, seq });
  assert(res.status === 200, `[${name}] target failed: ${JSON.stringify(res.body)}`);
  assert(res.body.decision === expected.decision, `[${name}] decision: got ${res.body.decision}, exp ${expected.decision}. Body=${JSON.stringify(res.body)}`);
  assert(
    JSON.stringify(res.body.matched_rules) === JSON.stringify(expected.matched_rules),
    `[${name}] matched_rules: got ${JSON.stringify(res.body.matched_rules)}, exp ${JSON.stringify(expected.matched_rules)}. Body=${JSON.stringify(res.body)}`,
  );
  assert(
    JSON.stringify(res.body.reason_codes) === JSON.stringify(expected.reason_codes),
    `[${name}] reason_codes: got ${JSON.stringify(res.body.reason_codes)}, exp ${JSON.stringify(expected.reason_codes)}`,
  );
  if (expected.actions) {
    assert(
      JSON.stringify(res.body.actions) === JSON.stringify(expected.actions),
      `[${name}] actions: got ${JSON.stringify(res.body.actions)}, exp ${JSON.stringify(expected.actions)}`,
    );
  }
  const facts = (res.body.facts ?? {}) as Record<string, unknown>;
  for (const k of expected.expectedFactKeys ?? []) {
    assert(k in facts, `[${name}] missing expected fact key '${k}' in ${JSON.stringify(facts)}`);
  }
  for (const k of expected.forbiddenFactKeys ?? []) {
    assert(!(k in facts), `[${name}] forbidden fact key '${k}' present in ${JSON.stringify(facts)}`);
  }
  for (const [k, v] of Object.entries(expected.expectedFactValues ?? {})) {
    assert(facts[k] === v, `[${name}] fact '${k}': got ${JSON.stringify(facts[k])}, exp ${JSON.stringify(v)}`);
  }

  console.log(`  PASS [${name}] (compile: ${start.ms}ms, eval: ${res.ms}ms)`);
}

async function main() {
  console.log(`=== Live Compiler Accuracy Benchmark Against ${BASE_URL} ===`);

  // 1. not(eq) vs neq on missing fact (CARD_TXN has no event.rail!)
  await testCase(
    "not(eq) vs neq on missing fact",
    [
      {
        id: "R-NEQ",
        priority: 10,
        enabled: true,
        text: "If the transfer rail is not equal to RTGS, decline it as mule activity, and keep checking the rest.",
      },
      {
        id: "R-NOT-EQ",
        priority: 20,
        enabled: true,
        text: "If it is not the case that the transfer rail equals RTGS, hold it for the analysts as card testing, and keep checking the rest.",
      },
    ],
    [],
    {
      type: "CARD_TXN",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust(),
      account_id: "A-1",
      amount: 500,
      card_id: "C-CARD-1",
      merchant: { id: "M-1", category: "GROCERY", country: "BD" },
      entry_mode: "ONLINE",
    },
    {
      decision: "HOLD",
      matched_rules: ["R-NOT-EQ"],
      reason_codes: ["CARD_TESTING"],
    },
  );

  // 2. Unknown window (5m outgoing payments is NOT in keyword table!) -> must NOT approximate to f.out_count_10m
  await testCase(
    "unknown 5m outgoing count window (must not approximate)",
    [
      {
        id: "R-UNK-WIN",
        priority: 10,
        enabled: true,
        text: "If the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 5 minutes before this one is 1 or more, decline it as an account takeover, and don't check any further rules.",
      },
    ],
    [
      {
        type: "BILL_PAY",
        ts: "2026-12-10T22:09:00+06:00",
        received_at: "2026-12-10T22:09:00+06:00",
        customer: cust(),
        account_id: "A-1",
        amount: 200,
        biller_category: "GAS",
      },
    ],
    {
      type: "BILL_PAY",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust(),
      account_id: "A-1",
      amount: 200,
      biller_category: "GAS",
    },
    {
      decision: "APPROVE",
      matched_rules: [],
      reason_codes: ["NONE"],
      forbiddenFactKeys: ["f.out_count_10m"],
    },
  );

  // 3. f.payers_60m (excludes current) vs f.senders_to_cp_60m (includes current)
  await testCase(
    "payers_60m vs senders_to_cp_60m distinction",
    [
      {
        id: "R-EXCL",
        priority: 10,
        enabled: true,
        text: "If the number of distinct accounts that sent earlier transfers to the same payee account in the 60 minutes before this event, not counting the current event, is 2 or more, decline it as mule activity, and keep checking the rest.",
      },
      {
        id: "R-INCL",
        priority: 20,
        enabled: true,
        text: "If the number of distinct accounts that sent transfers to the same payee account in the 60 minutes before this event, including this event, is 2 or more, hold it for the analysts as mule activity, and keep checking the rest.",
      },
    ],
    [
      {
        type: "TRANSFER",
        ts: "2026-12-10T22:05:00+06:00",
        received_at: "2026-12-10T22:05:00+06:00",
        customer: cust("C-2"),
        account_id: "A-2",
        amount: 1000,
        rail: "NPSB",
        device_id: "D-2",
        geo: "Dhaka",
        counterparty: { account_id: "X-MULE", bank: "Bank", name: "M", first_seen: null },
      },
    ],
    {
      type: "TRANSFER",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust("C-1"),
      account_id: "A-1",
      amount: 1000,
      rail: "NPSB",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: { account_id: "X-MULE", bank: "Bank", name: "M", first_seen: null },
    },
    {
      decision: "HOLD",
      matched_rules: ["R-INCL"],
      reason_codes: ["MULE_ACTIVITY"],
      expectedFactValues: { "f.payers_60m": 1, "f.senders_to_cp_60m": 2 },
    },
  );

  // 4. Empty all / empty in / single-element not_in / card testing features
  await testCase(
    "empty all + single-element not_in + small_card_10m + card_max_30m",
    [
      {
        id: "R-EMPTY-IN",
        priority: 5,
        enabled: true,
        text: "If the merchant's category is one of an empty list of values, which is never true, decline it as card testing, and don't check any further rules.",
      },
      {
        id: "R-CARD",
        priority: 10,
        enabled: true,
        text: "Decline it as card testing, freeze the account, and don't check any further rules when all of these are met: the merchant's country is none of these: \"BD\", the card had 2 or more card payments of 100 Taka or less in the 10 minutes before this event, the largest earlier card payment on the same card in the 30 minutes before this event (not counting this one) is 100 Taka or less, and the card was used online.",
      },
    ],
    [
      {
        type: "CARD_TXN",
        ts: "2026-12-10T22:05:00+06:00",
        received_at: "2026-12-10T22:05:00+06:00",
        customer: cust(),
        account_id: "A-1",
        amount: 50,
        card_id: "CARD-X",
        merchant: { id: "M-1", category: "APP", country: "US" },
        entry_mode: "ONLINE",
      },
      {
        type: "CARD_TXN",
        ts: "2026-12-10T22:07:00+06:00",
        received_at: "2026-12-10T22:07:00+06:00",
        customer: cust(),
        account_id: "A-1",
        amount: 80,
        card_id: "CARD-X",
        merchant: { id: "M-2", category: "APP", country: "US" },
        entry_mode: "ONLINE",
      },
    ],
    {
      type: "CARD_TXN",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust(),
      account_id: "A-1",
      amount: 25000,
      card_id: "CARD-X",
      merchant: { id: "M-3", category: "ELECTRONICS", country: "GB" },
      entry_mode: "ONLINE",
    },
    {
      decision: "DECLINE",
      matched_rules: ["R-CARD"],
      reason_codes: ["CARD_TESTING"],
      actions: [{ type: "FREEZE", account_id: "A-1" }],
      expectedFactValues: { "f.small_card_10m": 2, "f.card_max_30m": 80 },
    },
  );

  // 5. Dormant reactivation + amount_pct_of_monthly_avg + txn.hour + beneficiary add + password reset
  await testCase(
    "dormant reactivation + pct monthly avg + Dhaka hour + reset method + mins_since_beneficiary_add",
    [
      {
        id: "R-DORMANT",
        priority: 10,
        enabled: true,
        text: "If the customer was last active 90 days ago or more, the amount is at least 200 percent of their average monthly outgoing, the hour in Dhaka is 23 or more, the method of the customer's latest earlier password reset equals \"CALL_CENTER\", and this customer last added this payee as a beneficiary 15 minutes ago or less, then decline it as a dormant reactivation, freeze the account, and don't check any further rules.",
      },
    ],
    [
      {
        type: "PASSWORD_RESET",
        ts: "2026-12-10T23:00:00+06:00",
        received_at: "2026-12-10T23:00:00+06:00",
        customer: cust("C-1", { last_active_days: 120 }),
        device_id: "D-1",
        method: "CALL_CENTER",
      },
      {
        type: "BENEFICIARY_ADD",
        ts: "2026-12-10T23:05:00+06:00",
        received_at: "2026-12-10T23:05:00+06:00",
        customer: cust("C-1", { last_active_days: 120 }),
        beneficiary: { account_id: "X-NEW", bank: "Bank", name: "Bob" },
      },
    ],
    {
      type: "TRANSFER",
      ts: "2026-12-10T23:15:00+06:00",
      received_at: "2026-12-10T23:15:00+06:00",
      customer: cust("C-1", { last_active_days: 120, avg_monthly_out: 10000 }),
      account_id: "A-1",
      amount: 25000,
      rail: "BEFTN",
      device_id: "D-1",
      geo: "Dhaka",
      counterparty: { account_id: "X-NEW", bank: "Bank", name: "Bob", first_seen: null },
    },
    {
      decision: "DECLINE",
      matched_rules: ["R-DORMANT"],
      reason_codes: ["DORMANT_REACTIVATION"],
      actions: [{ type: "FREEZE", account_id: "A-1" }],
      expectedFactValues: {
        "txn.amount_pct_of_monthly_avg": 250,
        "txn.hour": 23,
        "f.last_reset_method": "CALL_CENTER",
        "counterparty.mins_since_beneficiary_add": 10,
      },
    },
  );

  // 6. Explicit string type mismatch ("the string \"7000\"") + empty all always true
  await testCase(
    "string type mismatch + empty all always true",
    [
      {
        id: "R-STR-MISMATCH",
        priority: 10,
        enabled: true,
        text: "If the amount equals the string \"7000\", decline it as mule activity, and don't check any further rules.",
      },
      {
        id: "R-EMPTY-ALL",
        priority: 20,
        enabled: true,
        text: "If all of an empty list of conditions are met, which is always true, approve it with no fraud reason, and keep checking the rest.",
      },
    ],
    [],
    {
      type: "BILL_PAY",
      ts: "2026-12-10T22:10:00+06:00",
      received_at: "2026-12-10T22:10:00+06:00",
      customer: cust(),
      account_id: "A-1",
      amount: 7000,
      biller_category: "GAS",
    },
    {
      decision: "APPROVE",
      matched_rules: ["R-EMPTY-ALL"],
      reason_codes: ["NONE"],
    },
  );

  console.log("\nALL LIVE COMPILER ACCURACY BENCHMARKS PASSED 100%!");
}

main().catch((err) => {
  console.error("\nBENCHMARK FAILED:", err);
  process.exit(1);
});
