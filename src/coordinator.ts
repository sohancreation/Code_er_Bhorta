import { canonicalJson } from "./canonical.js";
import { compileRuleset, type SingleRuleCompilerFn } from "./compiler.js";
import { MONEY_TYPES } from "./keywords.js";
import type { SessionStore } from "./store.js";
import type {
  CompiledRuleset,
  DecideResponse,
  ErrorResponse,
  RawRuleset,
  SessionConfig,
} from "./types.js";
import { validateEventPayload } from "./validator.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HandleDecideOptions {
  compileOne?: SingleRuleCompilerFn;
  maxWaitMs?: number;
}

export interface HandleDecideResult {
  status: number;
  body: DecideResponse | ErrorResponse;
}

export async function handleDecide(
  rawBodyText: string,
  store: SessionStore,
  options?: HandleDecideOptions,
): Promise<HandleDecideResult> {
  const startMs = Date.now();
  const maxWaitMs = options?.maxWaitMs ?? 7200;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBodyText);
  } catch {
    return { status: 400, body: { error: "MALFORMED_JSON" } };
  }

  const validation = validateEventPayload(parsed);
  if (!validation.ok) {
    return { status: validation.status, body: { error: validation.error } };
  }

  const event = validation.event;
  const sessionId = event.session_id;
  const seq = event.seq;
  const payloadCanonical = canonicalJson(event);

  // 1. Handle SESSION_START
  if (event.type === "SESSION_START") {
    const existing = await store.getResult(sessionId, seq);
    if (existing) {
      if (existing.payload_canonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: existing.http_status, body: existing.response_json };
    }

    const config = event.config as SessionConfig;
    let compiledRuleset: CompiledRuleset;
    let compileFailed = false;

    try {
      compiledRuleset = await compileRuleset(config.rules, {
        cache: store.ruleCache,
        compileOne: options?.compileOne,
        budgetMs: Math.max(2000, maxWaitMs - (Date.now() - startMs) - 500),
      });
    } catch (err) {
      console.error(`SESSION_START ruleset compile failed for ${sessionId}:`, err);
      compileFailed = true;
      compiledRuleset = {
        version: config.rules.version,
        default: {
          decision: config.rules.default.decision,
          reason: config.rules.default.reason,
        },
        rules: [],
      };
    }

    return store.createSession(
      sessionId,
      seq,
      payloadCanonical,
      config,
      compiledRuleset,
      compileFailed,
    );
  }

  // 2. Fast idempotency check (already processed)
  const alreadyProcessed = await store.getResult(sessionId, seq);
  if (alreadyProcessed) {
    if (alreadyProcessed.payload_canonical !== payloadCanonical) {
      return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
    }
    return { status: alreadyProcessed.http_status, body: alreadyProcessed.response_json };
  }

  // 3. Session existence & account validation (400 errors change no state and do not take seq's turn)
  const meta = await store.getSessionMeta(sessionId);
  if (!meta) {
    return { status: 400, body: { error: "UNKNOWN_SESSION" } };
  }

  if (MONEY_TYPES.has(event.type)) {
    const accountId = event.account_id as string;
    if (!meta.account_ids.includes(accountId)) {
      return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
    }
    if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
      const cp = event.counterparty as { account_id: string };
      if (!meta.account_ids.includes(cp.account_id)) {
        return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
      }
    }
  }

  // 4. Fast stale seq check (skipped/given-up event arriving late)
  if (seq < meta.next_seq) {
    const doubleCheck = await store.getResult(sessionId, seq);
    if (doubleCheck) {
      if (doubleCheck.payload_canonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: doubleCheck.http_status, body: doubleCheck.response_json };
    }
    return { status: 409, body: { error: "STALE_SEQ" } };
  }

  // 5. Compile RULES_UPDATE outside DB locks
  let compiledRuleset: CompiledRuleset | null = null;
  let compileFailed = false;
  if (event.type === "RULES_UPDATE") {
    const rawRules = event.rules as RawRuleset;
    try {
      compiledRuleset = await compileRuleset(rawRules, {
        cache: store.ruleCache,
        compileOne: options?.compileOne,
        budgetMs: Math.max(2000, maxWaitMs - (Date.now() - startMs) - 500),
      });
    } catch (err) {
      console.error(`RULES_UPDATE compile failed for ${sessionId} seq ${seq}:`, err);
      compileFailed = true;
    }
  }

  // 6. Enqueue into inbox (lock-free insert with conflict check)
  const arrivedAtMs = Date.now();
  const enq = await store.enqueueInbox({
    session_id: sessionId,
    seq,
    payload_canonical: payloadCanonical,
    event_json: event,
    compiled_rules_json: compiledRuleset,
    compile_failed: compileFailed,
    arrived_at_ms: arrivedAtMs,
  });
  if (enq.conflictPayloadMismatch) {
    return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
  }

  // 7. Cooperative drain & wait loop
  let nextGapDeadlineMs: number | null = null;
  let lastDrainAttemptMs = 0;

  while (Date.now() - startMs < maxWaitMs) {
    const now = Date.now();
    const gapExpired = nextGapDeadlineMs !== null && now >= nextGapDeadlineMs;
    const shouldDrain = lastDrainAttemptMs === 0 || gapExpired || now - lastDrainAttemptMs >= 160;

    if (shouldDrain) {
      lastDrainAttemptMs = now;
      const drain = await store.tryDrainSession(sessionId, seq, now, gapExpired);

      if (drain.myResult) {
        if (drain.myResult.payload_canonical !== payloadCanonical) {
          return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
        }
        return { status: drain.myResult.http_status, body: drain.myResult.response_json };
      }

      if (drain.isStale) {
        const resCheck = await store.getResult(sessionId, seq);
        if (resCheck) {
          if (resCheck.payload_canonical !== payloadCanonical) {
            return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
          }
          return { status: resCheck.http_status, body: resCheck.response_json };
        }
        return { status: 409, body: { error: "STALE_SEQ" } };
      }

      if (drain.acquiredLock) {
        nextGapDeadlineMs = drain.nextGapDeadlineMs;
      } else {
        // Another Lambda currently holds the session lock; retry promptly after short sleep
        lastDrainAttemptMs = now - 130;
      }
    }

    // Lock-free check if another Lambda already drained our event
    const ready = await store.getResult(sessionId, seq);
    if (ready) {
      if (ready.payload_canonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: ready.http_status, body: ready.response_json };
    }

    const nowAfter = Date.now();
    const remainingBudget = maxWaitMs - (nowAfter - startMs);
    if (remainingBudget <= 0) break;

    let sleepMs = 35;
    if (nextGapDeadlineMs !== null) {
      const untilGap = nextGapDeadlineMs - nowAfter;
      if (untilGap > 0 && untilGap < sleepMs) {
        sleepMs = untilGap + 5;
      }
    }
    await sleep(Math.max(10, Math.min(sleepMs, remainingBudget)));
  }

  // Final blocking drain attempt before timeout
  const finalDrain = await store.tryDrainSession(sessionId, seq, Date.now(), true);
  if (finalDrain.myResult) {
    if (finalDrain.myResult.payload_canonical !== payloadCanonical) {
      return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
    }
    return { status: finalDrain.myResult.http_status, body: finalDrain.myResult.response_json };
  }
  if (finalDrain.isStale) {
    return { status: 409, body: { error: "STALE_SEQ" } };
  }

  return { status: 503, body: { error: "STALE_SEQ" } };
}
