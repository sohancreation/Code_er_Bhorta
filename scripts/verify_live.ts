import { readFileSync } from "node:fs";

const BASE_URL = (process.argv[2] ?? "https://code-er-bhorta-nightwatch.netlify.app").replace(/\/$/, "");
const NIGHT_0_PATH = process.argv[3];

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}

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
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Non-JSON response (${res.status}) in ${ms}ms: ${text.slice(0, 300)}`);
  }
  return { status: res.status, body, ms };
}

function makeCustomer(id = "C-1", overrides: Record<string, unknown> = {}) {
  return {
    id,
    segment: "SALARIED",
    age_band: "26-35",
    account_age_days: 500,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: "Dhaka",
    ...overrides,
  };
}

async function testHealth() {
  console.log(`\n[1] Testing GET ${BASE_URL}/health ...`);
  const t0 = Date.now();
  const res = await fetch(`${BASE_URL}/health`);
  const body = await res.json();
  const ms = Date.now() - t0;
  console.log(`    HTTP ${res.status} (${ms}ms):`, JSON.stringify(body));
  assert(res.status === 200, `Expected 200, got ${res.status}`);
  assert(body.status === "ok", `Expected {"status":"ok"}, got ${JSON.stringify(body)}`);
}

async function testNight0Live() {
  if (!NIGHT_0_PATH) {
    console.log("\n[2] Skipping Night 0 live replay (no Night 0 JSON path arg supplied).");
    return;
  }
  console.log(`\n[2] Live Night 0 Replay (with real AI rule compiler + real OOO wave [4, 3]) ...`);
  const raw = JSON.parse(readFileSync(NIGHT_0_PATH, "utf8")) as {
    deliveries: Array<{ wave: string; event: Record<string, unknown>; status: number; body: Record<string, unknown> }>;
  };

  // Use unique session_id per run so live re-runs are completely isolated
  const sid = `LIVE-N0-${Date.now()}`;
  const deliveries = raw.deliveries.map((d) => ({
    ...d,
    event: { ...d.event, session_id: sid },
  }));

  const checkMatch = (label: string, got: { status: number; body: Record<string, unknown>; ms: number }, exp: { status: number; body: Record<string, unknown> }) => {
    console.log(`    ${label}: HTTP ${got.status} (${got.ms}ms) -> decision=${got.body.decision ?? got.body.error}`);
    assert(got.ms < 8000, `${label} exceeded 8000ms (${got.ms}ms)`);
    assert(got.status === exp.status, `${label} status mismatch: got ${got.status} (${JSON.stringify(got.body)}), expected ${exp.status}`);
    for (const k of ["decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts"]) {
      if (k in exp.body) {
        const g = canonical(got.body[k]);
        const e = canonical(exp.body[k]);
        assert(g === e, `${label} field '${k}' mismatch:\n  got: ${g}\n  exp: ${e}`);
      }
    }
  };

  // seq 1 (SESSION_START)
  checkMatch("seq 1 (SESSION_START)", await postDecide(deliveries[0].event), deliveries[0]);
  // seq 2
  checkMatch("seq 2 (LOGIN)", await postDecide(deliveries[1].event), deliveries[1]);
  // OOO wave: seq 4 arrives first, seq 3 arrives 60ms later!
  const p4 = postDecide(deliveries[3].event);
  await new Promise((r) => setTimeout(r, 60));
  const p3 = postDecide(deliveries[2].event);
  const [r4, r3] = await Promise.all([p4, p3]);
  checkMatch("seq 4 (OOO SIM_SWAP)", r4, deliveries[3]);
  checkMatch("seq 3 (OOO LOGIN)", r3, deliveries[2]);
  // seq 5 (RULES_UPDATE)
  checkMatch("seq 5 (RULES_UPDATE)", await postDecide(deliveries[4].event), deliveries[4]);
  // seq 6 (TRANSFER)
  checkMatch("seq 6 (TRANSFER)", await postDecide(deliveries[5].event), deliveries[5]);
  // Duplicate seq 6 (idempotency check)
  checkMatch("seq 6 (DUPLICATE)", await postDecide(deliveries[5].event), deliveries[5]);
  // seq 7 (SESSION_END)
  checkMatch("seq 7 (SESSION_END)", await postDecide(deliveries[6].event), deliveries[6]);
  console.log("    PASSED Night 0 live 100% field-for-field!");
}

async function testLiveNLCompilerTorture() {
  console.log(`\n[3] Live Natural-Language Compiler Torture Suite (complex & tricky rules) ...`);
  const sid = `LIVE-NL-${Date.now()}`;
  const start = {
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
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 500000 }],
      rules: {
        version: "TORTURE-1",
        default: { decision: "APPROVE", reason: "NONE" },
        rules: [
          {
            id: "R-UNKNOWN",
            priority: 5,
            enabled: true,
            text: "If the customer's risk score is 80 or more, decline it as an account takeover, freeze the account, and don't check any further rules.",
          },
          {
            id: "R-TYPEMISMATCH",
            priority: 10,
            enabled: true,
            text: "If whether the payee is new equals the number 1, decline it as mule activity, and don't check any further rules.",
          },
          {
            id: "R-BANGLA-ELDERLY",
            priority: 20,
            enabled: true,
            text: "Hold it for the analysts as a social engineering scam and keep checking the rest when all of these are true: the customer is aged 60 or more, the transaction happened away from the customer's home city, and the memo contains any of these, ignoring case: \"Cash\", \"বিকাশ\".",
          },
          {
            id: "R-INC-SUM",
            priority: 30,
            enabled: true,
            text: "If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one, including this event, is at least 10000 Taka, and it is not the case that the transfer was sent by RTGS, hold it for the analysts as a dormant reactivation, and keep checking the rest.",
          },
          {
            id: "R-DISABLED",
            priority: 1,
            enabled: false,
            text: "If the largest card payment on the same card in the 120 minutes before this event, including this event, is 1 Taka or more, decline it as card testing, and don't check any further rules.",
          },
        ],
      },
    },
  };

  const r1 = await postDecide(start);
  console.log(`    SESSION_START (4 enabled complex rules): HTTP ${r1.status} (${r1.ms}ms)`, JSON.stringify(r1.body));
  assert(r1.status === 200, `Expected 200 ACK, got ${r1.status}: ${JSON.stringify(r1.body)}`);
  assert(r1.ms < 8000, `Compilation took ${r1.ms}ms >= 8000ms!`);

  const r2 = await postDecide({
    session_id: sid,
    seq: 2,
    type: "TRANSFER",
    ts: "2026-12-10T22:10:00+06:00",
    received_at: "2026-12-10T22:10:00+06:00",
    customer: makeCustomer("C-1", { segment: "ELDERLY", age_band: "60+", home_geo: "Rajshahi" }),
    account_id: "A-1",
    amount: 12000,
    rail: "NPSB",
    device_id: "D-1",
    geo: "Dhaka",
    counterparty: { account_id: "X-9", bank: "DBBL", name: "Scammer", first_seen: null },
    memo: "দয়া করে বিকাশ করুন",
  });
  console.log(`    seq 2 TRANSFER: HTTP ${r2.status} (${r2.ms}ms)`, JSON.stringify(r2.body));
  assert(r2.status === 200, `Expected 200`);
  assert(r2.body.decision === "HOLD", `Expected HOLD, got ${r2.body.decision}`);
  assert(
    JSON.stringify(r2.body.matched_rules) === JSON.stringify(["R-BANGLA-ELDERLY", "R-INC-SUM"]),
    `Unexpected matched_rules: ${JSON.stringify(r2.body.matched_rules)}`,
  );
  assert(
    JSON.stringify(r2.body.reason_codes) === JSON.stringify(["SOCIAL_ENGINEERING_SCAM", "DORMANT_REACTIVATION"]),
    `Unexpected reason_codes: ${JSON.stringify(r2.body.reason_codes)}`,
  );
  const facts = r2.body.facts as Record<string, unknown>;
  assert(facts["counterparty.is_new"] === true, `counterparty.is_new wrong: ${JSON.stringify(facts)}`);
  assert(facts["txn.geo_is_home"] === false, `txn.geo_is_home wrong: ${JSON.stringify(facts)}`);
  assert(facts["f.out_sum_30m_inc"] === 12000, `f.out_sum_30m_inc wrong: ${JSON.stringify(facts)}`);
  assert(!("f.card_max_120m" in facts), `Disabled rule fact leaked into facts!`);
  assert(!("unknown.risk_score" in facts), `Unknown fact leaked into facts!`);
  console.log("    PASSED Live NL Compiler Torture Suite 100%!");
}

async function testLiveRushHourAndDrop() {
  console.log(`\n[4] Live 30-Request Concurrent Rush Hour + Drop/STALE_SEQ + Validation ...`);
  const sid = `LIVE-RUSH-${Date.now()}`;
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
      accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 10000 }],
      rules: { version: "EMPTY", default: { decision: "APPROVE", reason: "NONE" }, rules: [] },
    },
  });
  assert(s1.status === 200, `SESSION_START failed: ${JSON.stringify(s1)}`);

  // Fire 30 concurrent requests (seq 2..31) in reversed order!
  const t0 = Date.now();
  const seqs = Array.from({ length: 30 }, (_, i) => 31 - i);
  const results = await Promise.all(
    seqs.map((seq) =>
      postDecide({
        session_id: sid,
        seq,
        type: "BILL_PAY",
        ts: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
        received_at: `2026-12-10T22:00:${String(seq).padStart(2, "0")}+06:00`,
        customer: makeCustomer(),
        account_id: "A-1",
        amount: 1000,
        biller_category: "ELECTRICITY",
      }),
    ),
  );
  const totalMs = Date.now() - t0;
  const maxMs = Math.max(...results.map((r) => r.ms));
  console.log(`    30 concurrent requests completed in ${totalMs}ms wall-clock (max single request: ${maxMs}ms)`);
  assert(maxMs < 8000, `Max request exceeded 8000ms (${maxMs}ms)`);

  const bySeq = new Map<number, Record<string, unknown>>();
  seqs.forEach((seq, i) => {
    assert(results[i].status === 200, `seq ${seq} got HTTP ${results[i].status}: ${JSON.stringify(results[i].body)}`);
    bySeq.set(seq, results[i].body);
  });
  for (let seq = 2; seq <= 11; seq++) {
    assert(bySeq.get(seq)!.decision === "APPROVE", `seq ${seq} expected APPROVE`);
    assert(bySeq.get(seq)!.balance_after === 10000 - (seq - 1) * 1000, `seq ${seq} wrong balance`);
  }
  for (let seq = 12; seq <= 31; seq++) {
    assert(bySeq.get(seq)!.decision === "DECLINE", `seq ${seq} expected DECLINE`);
    assert(JSON.stringify(bySeq.get(seq)!.reason_codes) === JSON.stringify(["INSUFFICIENT_FUNDS"]), `seq ${seq} wrong reason`);
    assert(bySeq.get(seq)!.balance_after === 0, `seq ${seq} wrong balance`);
  }

  // Test drop: skip seq 32, send seq 33 (should wait ~1500ms and succeed)
  const r33 = await postDecide({
    session_id: sid,
    seq: 33,
    type: "SALARY_CREDIT",
    ts: "2026-12-10T22:05:00+06:00",
    received_at: "2026-12-10T22:05:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 5000,
    source: "ACME",
  });
  console.log(`    Dropped seq 32 -> seq 33 resolved in ${r33.ms}ms: HTTP ${r33.status}, balance_after=${r33.body.balance_after}`);
  assert(r33.status === 200 && r33.body.balance_after === 5000, `seq 33 failed: ${JSON.stringify(r33)}`);
  assert(r33.ms >= 1400 && r33.ms < 4500, `Unexpected gap wait time: ${r33.ms}ms`);

  // Late copy of dropped seq 32 -> 409 STALE_SEQ
  const r32Late = await postDecide({
    session_id: sid,
    seq: 32,
    type: "SALARY_CREDIT",
    ts: "2026-12-10T22:04:00+06:00",
    received_at: "2026-12-10T22:04:00+06:00",
    customer: makeCustomer(),
    account_id: "A-1",
    amount: 1000,
    source: "ACME",
  });
  console.log(`    Late seq 32: HTTP ${r32Late.status} (${r32Late.ms}ms)`, JSON.stringify(r32Late.body));
  assert(r32Late.status === 409 && r32Late.body.error === "STALE_SEQ", `Expected 409 STALE_SEQ, got ${JSON.stringify(r32Late)}`);

  // Validation error check
  const bad = await postDecide("{not-json");
  assert(bad.status === 400 && bad.body.error === "MALFORMED_JSON", `Bad JSON failed: ${JSON.stringify(bad)}`);

  console.log("    PASSED Live Rush Hour + Drop + STALE_SEQ + Validation 100%!");
}

async function main() {
  console.log(`=== Live Verification Against ${BASE_URL} ===`);
  await testHealth();
  await testNight0Live();
  await testLiveNLCompilerTorture();
  await testLiveRushHourAndDrop();
  console.log("\nALL LIVE VERIFICATION CHECKS PASSED 100%!");
}

main().catch((err) => {
  console.error("\nVERIFICATION FAILED:", err);
  process.exit(1);
});
