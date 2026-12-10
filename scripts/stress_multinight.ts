/**
 * Multi-night concurrent isolation, OOO RULES_UPDATE, consecutive drops,
 * hold capacity midnight rollover, and exhaustive 400/409 validation live stress test.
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
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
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

async function runNight1FreezeAndFraud(sid: string) {
  const s1 = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T23:45:00+06:00",
    received_at: "2026-12-10T23:45:00+06:00",
    config: {
      night_start: "2026-12-10T23:45:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 1,
      gap_timeout_ms: 1500,
      accounts: [
        { account_id: "A-1", customer_id: "C-1", balance: 100000 },
        { account_id: "A-2", customer_id: "C-2", balance: 10000 },
      ],
      rules: {
        version: "N1-R1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [
          {
            id: "R-FRAUD",
            priority: 10,
            enabled: true,
            text: "If the bank's analysts have confirmed this payee as a fraudster, decline it as mule activity, freeze the account, and don't check any further rules.",
          },
          {
            id: "R-HOLD",
            priority: 20,
            enabled: true,
            text: "If the amount is 5000 Taka or more, hold it for the analysts as an account takeover, and keep checking the rest.",
          },
        ],
      },
    },
  });
  assert(s1.status === 200, `[N1] start failed: ${JSON.stringify(s1)}`);

  // seq 2: INTERNAL transfer to A-2 at 23:50 -> HELD (uses 1/1 capacity for hour 23)
  const r2 = await postDecide({
    session_id: sid,
    seq: 2,
    type: "TRANSFER",
    ts: "2026-12-10T23:50:00+06:00",
    received_at: "2026-12-10T23:50:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 6000,
    rail: "INTERNAL",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "A-2", bank: "Byte City", name: "C2", first_seen: null },
  });
  assert(r2.status === 200 && r2.body.decision === "HOLD" && r2.body.balance_after === 94000, `[N1] r2: ${JSON.stringify(r2)}`);

  // seq 3: transfer to X-SCAM at 23:55 -> HOLD_CAPACITY_EXCEEDED -> APPROVE!
  const r3 = await postDecide({
    session_id: sid,
    seq: 3,
    type: "TRANSFER",
    ts: "2026-12-10T23:55:00+06:00",
    received_at: "2026-12-10T23:55:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 7000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-SCAM", bank: "Other", name: "Scam", first_seen: null },
  });
  assert(
    r3.status === 200 &&
      r3.body.decision === "APPROVE" &&
      JSON.stringify(r3.body.reason_codes) === JSON.stringify(["HOLD_CAPACITY_EXCEEDED"]) &&
      r3.body.balance_after === 87000,
    `[N1] r3: ${JSON.stringify(r3)}`,
  );

  // seq 4: ANALYST_VERDICT FRAUD on seq 3 -> confirms X-SCAM as fraudster!
  const r4 = await postDecide({
    session_id: sid,
    seq: 4,
    type: "ANALYST_VERDICT",
    ts: "2026-12-11T00:01:00+06:00",
    received_at: "2026-12-11T00:01:00+06:00",
    ref_seq: 3,
    verdict: "FRAUD",
  });
  assert(r4.status === 200 && r4.body.decision === "ACK", `[N1] r4: ${JSON.stringify(r4)}`);

  // seq 5: Midnight rolled over (hour 00)! Hold on A-2 works again (1/1 for hour 00)
  const r5 = await postDecide({
    session_id: sid,
    seq: 5,
    type: "BILL_PAY",
    ts: "2026-12-11T00:05:00+06:00",
    received_at: "2026-12-11T00:05:00+06:00",
    customer: cust("C-2"),
    account_id: "A-2",
    amount: 5000,
    biller_category: "GAS",
  });
  assert(r5.status === 200 && r5.body.decision === "HOLD" && r5.body.balance_after === 5000, `[N1] r5: ${JSON.stringify(r5)}`);

  // seq 6: Transfer from A-1 to X-SCAM -> DECLINE + FREEZE!
  const r6 = await postDecide({
    session_id: sid,
    seq: 6,
    type: "TRANSFER",
    ts: "2026-12-11T00:10:00+06:00",
    received_at: "2026-12-11T00:10:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 1000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-SCAM", bank: "Other", name: "Scam", first_seen: "2026-12-10" },
  });
  assert(
    r6.status === 200 &&
      r6.body.decision === "DECLINE" &&
      JSON.stringify(r6.body.actions) === JSON.stringify([{ type: "FREEZE", account_id: "A-1" }]),
    `[N1] r6: ${JSON.stringify(r6)}`,
  );

  // seq 7: REMITTANCE_IN into frozen A-1 -> still credited!
  const r7 = await postDecide({
    session_id: sid,
    seq: 7,
    type: "REMITTANCE_IN",
    ts: "2026-12-11T00:12:00+06:00",
    received_at: "2026-12-11T00:12:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 13000,
    source_country: "MY",
  });
  assert(r7.status === 200 && r7.body.decision === "APPROVE" && r7.body.balance_after === 100000, `[N1] r7: ${JSON.stringify(r7)}`);
  return "N1 OK";
}

async function runNight2IsolatedSameIds(sid: string) {
  const s1 = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T23:45:00+06:00",
    received_at: "2026-12-10T23:45:00+06:00",
    config: {
      night_start: "2026-12-10T23:45:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 50000 }],
      rules: {
        version: "N2-R1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [
          {
            id: "R-FRAUD",
            priority: 10,
            enabled: true,
            text: "If the bank's analysts have confirmed this payee as a fraudster, decline it as mule activity, freeze the account, and don't check any further rules.",
          },
        ],
      },
    },
  });
  assert(s1.status === 200, `[N2] start failed`);

  // Wait slightly so Night 1 is concurrently mutating A-1 and X-SCAM
  await new Promise((r) => setTimeout(r, 800));

  // Transfer from A-1 to X-SCAM in Night 2 MUST APPROVE (Night 1's freeze & fraud confirmation MUST NOT leak!)
  const r2 = await postDecide({
    session_id: sid,
    seq: 2,
    type: "TRANSFER",
    ts: "2026-12-10T23:55:00+06:00",
    received_at: "2026-12-10T23:55:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 5000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-SCAM", bank: "Other", name: "Scam", first_seen: null },
  });
  assert(
    r2.status === 200 &&
      r2.body.decision === "APPROVE" &&
      r2.body.balance_after === 45000 &&
      (r2.body.facts as Record<string, unknown>)["counterparty.confirmed_fraud"] === false,
    `[N2] isolation leak! ${JSON.stringify(r2)}`,
  );
  return "N2 OK";
}

async function runNight3OooRulesUpdateAndMultiDrop(sid: string) {
  const s1 = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000 }],
      rules: { version: "N3-R1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
  });
  assert(s1.status === 200, `[N3] start failed`);

  // OOO wave: seq 3 (RULES_UPDATE adding decline >= 5000) and seq 4 (BILL_PAY 6000) arrive BEFORE seq 2 (BILL_PAY 6000)!
  // seq 2 MUST use R1 (APPROVE!), seq 3 updates rules, seq 4 MUST use R2 (DECLINE!)
  const p3 = postDecide({
    session_id: sid,
    seq: 3,
    type: "RULES_UPDATE",
    ts: "2026-12-10T22:02:00+06:00",
    received_at: "2026-12-10T22:02:00+06:00",
    rules: {
      version: "N3-R2",
      default: { decision: "APPROVE", reason: "NONE" },
      rules: [
        {
          id: "R-BIG",
          priority: 10,
          enabled: true,
          text: "If the amount is 5000 Taka or more, decline it as card testing, and don't check any further rules.",
        },
      ],
    },
  });
  const p4 = postDecide({
    session_id: sid,
    seq: 4,
    type: "BILL_PAY",
    ts: "2026-12-10T22:03:00+06:00",
    received_at: "2026-12-10T22:03:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 6000,
    biller_category: "GAS",
  });
  await new Promise((r) => setTimeout(r, 80));
  const p2 = postDecide({
    session_id: sid,
    seq: 2,
    type: "BILL_PAY",
    ts: "2026-12-10T22:01:00+06:00",
    received_at: "2026-12-10T22:01:00+06:00",
    customer: cust("C-1"),
    account_id: "A-1",
    amount: 6000,
    biller_category: "GAS",
  });

  const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
  assert(r2.status === 200 && r2.body.decision === "APPROVE" && r2.body.balance_after === 94000, `[N3] r2: ${JSON.stringify(r2)}`);
  assert(r3.status === 200 && r3.body.decision === "ACK", `[N3] r3: ${JSON.stringify(r3)}`);
  assert(r4.status === 200 && r4.body.decision === "DECLINE" && r4.body.balance_after === 94000, `[N3] r4: ${JSON.stringify(r4)}`);

  // Now drop TWO consecutive seqs (5 and 6) and send seq 7 -> must finish in ~1.8s (well under 8s!)
  const t0 = Date.now();
  const r7 = await postDecide({
    session_id: sid,
    seq: 7,
    type: "SESSION_END",
    ts: "2026-12-10T22:10:00+06:00",
    received_at: "2026-12-10T22:10:00+06:00",
  });
  const dropMs = Date.now() - t0;
  assert(r7.status === 200 && r7.body.decision === "ACK" && dropMs < 4000, `[N3] multi-drop r7 (${dropMs}ms): ${JSON.stringify(r7)}`);

  // Late copies of both seq 5 and seq 6 -> 409 STALE_SEQ
  const r5Late = await postDecide({
    session_id: sid,
    seq: 5,
    type: "SESSION_END",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
  });
  assert(r5Late.status === 409 && r5Late.body.error === "STALE_SEQ", `[N3] r5Late: ${JSON.stringify(r5Late)}`);

  return `N3 OK (multi-drop=${dropMs}ms)`;
}

async function runNight4ValidationSuite(sid: string) {
  // Invalid before session exists -> UNKNOWN_SESSION
  const u1 = await postDecide({
    session_id: sid,
    seq: 2,
    type: "SESSION_END",
    ts: "2026-12-10T22:01:00+06:00",
    received_at: "2026-12-10T22:01:00+06:00",
  });
  assert(u1.status === 400 && u1.body.error === "UNKNOWN_SESSION", `[N4] u1: ${JSON.stringify(u1)}`);

  const s1 = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 5,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 50000 }],
      rules: { version: "V1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
  });
  assert(s1.status === 200, `[N4] start failed`);

  const badCases: Array<[string, unknown, string]> = [
    ["MALFORMED_JSON_STR", "not json", "MALFORMED_JSON"],
    ["MALFORMED_JSON_ARR", [1, 2, 3], "MALFORMED_JSON"],
    ["UNKNOWN_TYPE", { session_id: sid, seq: 2, type: "CRYPTO", ts: "2026-12-10T22:01:00+06:00", received_at: "2026-12-10T22:01:00+06:00" }, "UNKNOWN_TYPE"],
    ["MISSING_FIELD_FIRST_SEEN", { session_id: sid, seq: 2, type: "TRANSFER", ts: "2026-12-10T22:01:00+06:00", received_at: "2026-12-10T22:01:00+06:00", customer: cust(), account_id: "A-1", amount: 100, rail: "NPSB", device_id: "D-1", geo: "Dhaka", counterparty: { account_id: "X-1", bank: "B", name: "N" } }, "MISSING_FIELD"],
    ["INVALID_AMOUNT_FLOAT", { session_id: sid, seq: 2, type: "BILL_PAY", ts: "2026-12-10T22:01:00+06:00", received_at: "2026-12-10T22:01:00+06:00", customer: cust(), account_id: "A-1", amount: 10.5, biller_category: "GAS" }, "INVALID_FIELD"],
    ["UNKNOWN_ACCOUNT", { session_id: sid, seq: 2, type: "BILL_PAY", ts: "2026-12-10T22:01:00+06:00", received_at: "2026-12-10T22:01:00+06:00", customer: cust(), account_id: "A-999", amount: 100, biller_category: "GAS" }, "UNKNOWN_ACCOUNT"],
  ];

  for (const [label, payload, expErr] of badCases) {
    const r = await postDecide(payload);
    assert(r.status === 400 && r.body.error === expErr, `[N4] ${label}: got ${r.status} ${JSON.stringify(r.body)}, exp 400 ${expErr}`);
  }

  // Valid seq 2 still succeeds!
  const ok2 = await postDecide({
    session_id: sid,
    seq: 2,
    type: "BILL_PAY",
    ts: "2026-12-10T22:01:00+06:00",
    received_at: "2026-12-10T22:01:00+06:00",
    customer: cust(),
    account_id: "A-1",
    amount: 1000,
    biller_category: "GAS",
  });
  assert(ok2.status === 200 && ok2.body.balance_after === 49000, `[N4] valid seq 2 failed: ${JSON.stringify(ok2)}`);
  return "N4 OK";
}

async function main() {
  console.log(`=== Running 4 Concurrent Isolated Nights Against ${BASE_URL} ===`);
  const ts = Date.now();
  const results = await Promise.all([
    runNight1FreezeAndFraud(`ISO-N1-${ts}`),
    runNight2IsolatedSameIds(`ISO-N2-${ts}`),
    runNight3OooRulesUpdateAndMultiDrop(`ISO-N3-${ts}`),
    runNight4ValidationSuite(`ISO-N4-${ts}`),
  ]);
  console.log("Results:", results.join(" | "));
  console.log("\nALL 4 CONCURRENT ISOLATED NIGHTS PASSED 100%!");
}

main().catch((err) => {
  console.error("\nMULTI-NIGHT STRESS FAILED:", err);
  process.exit(1);
});
