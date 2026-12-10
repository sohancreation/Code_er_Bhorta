import { canonicalJson } from "./canonical.js";
import { MONEY_TYPES } from "./keywords.js";
import type { RuleCacheAdapter, SessionStore } from "./store.js";
import type {
  CompiledRuleset,
  DecideResponse,
  ErrorResponse,
  RawRuleset,
  SessionConfig,
} from "./types.js";
import { validateEventPayload } from "./validator.js";

export type RulesetCompilerFn = (
  rawRuleset: RawRuleset,
  options?: { cache?: RuleCacheAdapter; budgetMs?: number },
) => Promise<CompiledRuleset>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HandleDecideOptions {
  compileRulesetFn?: RulesetCompilerFn;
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
      if (!options?.compileRulesetFn) {
        throw new Error("No ruleset compiler provided in this runtime");
      }
      compiledRuleset = await options.compileRulesetFn(config.rules, {
        cache: store.ruleCache,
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

  // 2 & 3. Combined fast idempotency + session existence + account validation (1 SQL query!)
  const precheck = await store.getPrecheck(sessionId, seq);
  if (precheck.result) {
    if (precheck.result.payload_canonical !== payloadCanonical) {
      return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
    }
    return { status: precheck.result.http_status, body: precheck.result.response_json };
  }

  const meta = precheck.session;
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

  // 5. Enqueue into inbox FIRST (lock-free insert; for RULES_UPDATE, registering before LLM
  //    prevents higher-seq events from falsely timing out this seq while compiling!)
  const arrivedAtMs = Date.now();
  const enq = await store.enqueueInbox({
    session_id: sessionId,
    seq,
    payload_canonical: payloadCanonical,
    event_json: event,
    compiled_rules_json: null,
    compile_failed: false,
    arrived_at_ms: arrivedAtMs,
  });
  if (enq.conflictPayloadMismatch) {
    return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
  }

  // 6. Compile RULES_UPDATE outside DB locks, then update inbox row
  if (event.type === "RULES_UPDATE") {
    const rawRules = event.rules as RawRuleset;
    let compiledRuleset: CompiledRuleset | null = null;
    let compileFailed = false;
    try {
      if (!options?.compileRulesetFn) {
        throw new Error("No ruleset compiler provided in this runtime");
      }
      compiledRuleset = await options.compileRulesetFn(rawRules, {
        cache: store.ruleCache,
        budgetMs: Math.max(2000, maxWaitMs - (Date.now() - startMs) - 500),
      });
    } catch (err) {
      console.error(`RULES_UPDATE compile failed for ${sessionId} seq ${seq}:`, err);
      compileFailed = true;
    }
    await store.updateInboxCompilation(sessionId, seq, compiledRuleset, compileFailed);
  }

  // 7. Zero-contention cooperative drain & gentle poll loop!
  //    ONLY call tryDrainSession immediately if seq === next_seq (it's our turn!),
  //    OR once gap_timeout_ms (+ grace) has elapsed without progress.
  //    Higher-seq waiters in a 30-request rush hour do NOT hammer Postgres locks!
  let lastObservedNextSeq = meta.next_seq;
  let lastProgressAtMs = Date.now();
  const gapGraceMs = Math.min(400, Math.floor(meta.gap_timeout_ms * 0.3));
  const localGapThresholdMs = meta.gap_timeout_ms + gapGraceMs;

  let shouldAttemptDrain = seq === meta.next_seq;
  let useBlockingLock = seq === meta.next_seq;

  while (Date.now() - startMs < maxWaitMs) {
    const now = Date.now();

    if (shouldAttemptDrain) {
      const drain = await store.tryDrainSession(sessionId, seq, now, useBlockingLock);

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

      shouldAttemptDrain = false;
      useBlockingLock = false;
    }

    // Gentle jittered sleep (prevents thundering herd on Postgres under 30-request rush hours)
    const remainingBudget = maxWaitMs - (Date.now() - startMs);
    if (remainingBudget <= 0) break;

    const untilGap = localGapThresholdMs - (Date.now() - lastProgressAtMs);
    const baseSleep = meta.gap_timeout_ms <= 300 ? 30 : 100 + Math.floor(Math.random() * 50);
    const sleepMs =
      untilGap > 0 && untilGap < baseSleep ? untilGap + 10 : baseSleep;
    await sleep(Math.max(15, Math.min(sleepMs, remainingBudget)));

    // Single lightweight indexed PK check for both event_results and sessions.next_seq
    const poll = await store.pollSeqStatus(sessionId, seq);
    if (poll.result) {
      if (poll.result.payload_canonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: poll.result.http_status, body: poll.result.response_json };
    }

    if (poll.next_seq !== null) {
      if (seq < poll.next_seq) {
        const resCheck = await store.getResult(sessionId, seq);
        if (resCheck) {
          if (resCheck.payload_canonical !== payloadCanonical) {
            return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
          }
          return { status: resCheck.http_status, body: resCheck.response_json };
        }
        return { status: 409, body: { error: "STALE_SEQ" } };
      }

      if (poll.next_seq > lastObservedNextSeq) {
        lastObservedNextSeq = poll.next_seq;
        lastProgressAtMs = Date.now();
      }

      if (seq === poll.next_seq) {
        // Now it's our turn -> drain immediately with blocking lock!
        shouldAttemptDrain = true;
        useBlockingLock = true;
      } else if (Date.now() - lastProgressAtMs >= localGapThresholdMs) {
        // Gap timeout expired without progress -> attempt non-blocking drain to skip missing seq
        shouldAttemptDrain = true;
        useBlockingLock = false;
      }
    }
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
