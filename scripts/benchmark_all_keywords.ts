/**
 * Verifies that EVERY remaining built-in fact and feature in the 57-keyword table
 * compiles cleanly and accurately from natural English on the live endpoint.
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

function cust() {
  return {
    id: "C-1",
    segment: "GENERAL",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 20000,
    home_geo: "Dhaka",
  };
}

async function checkRulesetFacts(
  batchName: string,
  rules: Array<{ id: string; text: string; expectedFactKey: string }>,
) {
  const sid = `KW-${batchName}-${Date.now()}`;
  const s1 = await postDecide({
    session_id: sid,
    seq: 1,
    type: "SESSION_START",
    ts: "2026-12-10T22:00:00+06:00",
    received_at: "2026-12-10T22:00:00+06:00",
    config: {
      night_start: "2026-12-10T22:00:00+06:00",
      night_end: "2026-12-11T04:00:00+06:00",
      hold_capacity_per_hour: 10,
      gap_timeout_ms: 1500,
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000 }],
      rules: {
        version: batchName,
        default: { decision: "APPROVE", reason: "NONE" },
        rules: rules.map((r, i) => ({ id: r.id, priority: (i + 1) * 10, enabled: true, text: r.text })),
      },
    },
  });
  assert(s1.status === 200, `[${batchName}] SESSION_START failed (${s1.status}): ${JSON.stringify(s1.body)}`);
  assert(s1.ms < 8000, `[${batchName}] compile slow: ${s1.ms}ms`);

  // Probe with a TRANSFER so every compiled enabled rule's fact appears in response.facts!
  const probe = await postDecide({
    session_id: sid,
    seq: 2,
    type: "TRANSFER",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: cust(),
    account_id: "A-1",
    amount: 100,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-1", bank: "B", name: "N", first_seen: "2026-12-01" },
  });
  assert(probe.status === 200, `[${batchName}] probe failed: ${JSON.stringify(probe.body)}`);
  const gotKeys = Object.keys((probe.body.facts ?? {}) as Record<string, unknown>).sort();
  const expKeys = [...new Set(rules.map((r) => r.expectedFactKey))].sort();
  const missing = expKeys.filter((k) => !gotKeys.includes(k));
  const extra = gotKeys.filter((k) => !expKeys.includes(k));
  assert(
    missing.length === 0 && extra.length === 0,
    `[${batchName}] Keyword mismatch!\n  missing: ${JSON.stringify(missing)}\n  extra:   ${JSON.stringify(extra)}\n  got:     ${JSON.stringify(gotKeys)}`,
  );
  console.log(`  PASS [${batchName}] (${expKeys.length} keywords verified in ${s1.ms}ms): ${expKeys.join(", ")}`);
}

async function main() {
  console.log(`=== Verifying ALL Remaining Keywords via Live Compiler (${BASE_URL}) ===`);

  await checkRulesetFacts("BATCH-1-CARD-MFS", [
    {
      id: "R1",
      expectedFactKey: "f.agents_90m",
      text: "If the number of different MFS agents among earlier MFS cash-outs of the same account in the 90 minutes before this event, including this event, is 3 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R2",
      expectedFactKey: "f.bills_20m",
      text: "If the number of earlier bill payments of the same account in the 20 minutes before this event is 4 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R3",
      expectedFactKey: "f.card_cnt_5m",
      text: "If the number of earlier card payments of the same card in the 5 minutes before this event is 3 or more, hold it for the analysts as card testing, and keep checking the rest.",
    },
    {
      id: "R4",
      expectedFactKey: "f.card_count_10m",
      text: "If the number of earlier card payments of the same card in the 10 minutes before this event is 5 or more, hold it for the analysts as card testing, and keep checking the rest.",
    },
    {
      id: "R5",
      expectedFactKey: "f.card_txn_15m",
      text: "If the number of earlier card payments of the same card in the 15 minutes before this event is 6 or more, hold it for the analysts as card testing, and keep checking the rest.",
    },
    {
      id: "R6",
      expectedFactKey: "f.card_30m",
      text: "If the number of earlier card payments of the same card in the 30 minutes before this event is 8 or more, hold it for the analysts as card testing, and keep checking the rest.",
    },
    {
      id: "R7",
      expectedFactKey: "f.card_max_120m",
      text: "If the largest amount among earlier card payments of the same card in the 120 minutes before this event, including this event, is 50000 Taka or more, hold it for the analysts as card testing, and keep checking the rest.",
    },
  ]);

  await checkRulesetFacts("BATCH-2-CASH-DEV", [
    {
      id: "R1",
      expectedFactKey: "f.cash_count_60m",
      text: "If the number of earlier MFS cash-outs of the same customer in the 60 minutes before this event is 3 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R2",
      expectedFactKey: "f.cashouts_10m",
      text: "If the number of earlier MFS cash-outs of the same account in the 10 minutes before this event is 2 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R3",
      expectedFactKey: "f.cash_max_45m",
      text: "If the largest amount among earlier MFS cash-outs of the same account in the 45 minutes before this event is 20000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R4",
      expectedFactKey: "f.dev_big_60m",
      text: "If the number of earlier transfers or MFS cash-outs of the same device whose amount is at least 10000 Taka in the 60 minutes before this event is 2 or more, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R5",
      expectedFactKey: "f.dev_fail_30m",
      text: "If the number of earlier failed logins of the same device in the 30 minutes before this event is 3 or more, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R6",
      expectedFactKey: "f.dev_people_60m",
      text: "If the number of different customers among earlier logins or transfers of the same device in the 60 minutes before this event is 2 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R7",
      expectedFactKey: "f.devices_60m",
      text: "If the number of different devices among earlier logins of the same customer in the 60 minutes before this event is 3 or more, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
  ]);

  await checkRulesetFacts("BATCH-3-LOGINS-MINS-LAST", [
    {
      id: "R1",
      expectedFactKey: "f.failed_25m",
      text: "If the customer has failed to log in 3 or more times in the 25 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R2",
      expectedFactKey: "f.failed_logins_60m",
      text: "If the customer has failed to log in 5 or more times in the 60 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R3",
      expectedFactKey: "f.last_memo",
      text: "If the memo on the latest earlier transfer of the same account contains any of these, ignoring case: \"urgent\", hold it for the analysts as a social engineering scam, and keep checking the rest.",
    },
    {
      id: "R4",
      expectedFactKey: "f.last_out_memo",
      text: "If the memo on the latest earlier transfer or MFS cash-out of the same account contains any of these, ignoring case: \"loan\", hold it for the analysts as a social engineering scam, and keep checking the rest.",
    },
    {
      id: "R5",
      expectedFactKey: "f.new_device",
      text: "If the new device from the customer's latest earlier device change equals \"D-BAD\", hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R6",
      expectedFactKey: "f.mins_since_device_change",
      text: "If the customer's latest device change was 30 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
    {
      id: "R7",
      expectedFactKey: "f.mins_since_login",
      text: "If the customer's latest successful login was 5 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.",
    },
  ]);

  await checkRulesetFacts("BATCH-4-OUT-SUM-CP", [
    {
      id: "R1",
      expectedFactKey: "f.out_cnt_60m",
      text: "If the number of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 60 minutes before this event is 5 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R2",
      expectedFactKey: "f.out_new_sum_90m",
      text: "If the sum of amounts of earlier transfers of the same account to payees they have never paid before in the 90 minutes before this event is 40000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R3",
      expectedFactKey: "f.out_sum_60m",
      text: "If the sum of amounts of earlier outgoing payments (transfers, MFS cash-outs, card payments or bill payments) of the same account in the 60 minutes before this event (not counting this event) is 80000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R4",
      expectedFactKey: "f.cust_amt_60m",
      text: "If the sum of amounts over earlier transfers or logins of the same customer in the 60 minutes before this event is 50000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R5",
      expectedFactKey: "f.cp_senders_30m",
      text: "If the number of different accounts among earlier transfers to the same payee account in the 30 minutes before this event, including this event, is 3 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R6",
      expectedFactKey: "f.senders_15m",
      text: "If the number of different accounts among earlier transfers to the same payee account in the 15 minutes before this event, including this event, is 2 or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R7",
      expectedFactKey: "f.tr_max_60m",
      text: "If the largest amount among earlier transfers of the same account in the 60 minutes before this event is 50000 Taka or more, hold it for the analysts as mule activity, and keep checking the rest.",
    },
    {
      id: "R8",
      expectedFactKey: "account.balance",
      text: "If the customer's available balance just before this event is less than 5000 Taka, hold it for the analysts as a dormant reactivation, and keep checking the rest.",
    },
    {
      id: "R9",
      expectedFactKey: "counterparty.first_seen_days",
      text: "If the customer first paid this payee 7 days ago or less, hold it for the analysts as mule activity, and keep checking the rest.",
    },
  ]);

  console.log("\nALL 30 ADDITIONAL KEYWORD MAPPINGS VERIFIED 100% LIVE!");
}

main().catch((err) => {
  console.error("\nKEYWORD BENCHMARK FAILED:", err);
  process.exit(1);
});
