import { evaluateRuleset } from "./evaluator.js";
import { toHistoryEvent } from "./features.js";
import { MONEY_IN_TYPES, MONEY_TYPES } from "./keywords.js";
import type {
  ActionItem,
  BaseEvent,
  CompiledRuleset,
  DecideResponse,
  Decision,
  ErrorResponse,
  ReasonCode,
  SessionConfig,
  SessionState,
} from "./types.js";

export const ACK_RESPONSE: DecideResponse = {
  decision: "ACK",
  reason_codes: ["NONE"],
  matched_rules: [],
  actions: [],
};

export function createInitialSessionState(
  sessionId: string,
  config: SessionConfig,
  compiledRuleset: CompiledRuleset,
): SessionState {
  const accounts: SessionState["accounts"] = {};
  const accountIds: string[] = [];
  for (const acc of config.accounts) {
    accounts[acc.account_id] = {
      account_id: acc.account_id,
      customer_id: acc.customer_id,
      balance: acc.balance,
      frozen: false,
    };
    accountIds.push(acc.account_id);
  }

  return {
    session_id: sessionId,
    config: {
      night_start: config.night_start,
      night_end: config.night_end,
      hold_capacity_per_hour: config.hold_capacity_per_hour,
      gap_timeout_ms: config.gap_timeout_ms,
      account_ids: accountIds,
    },
    accounts,
    holds: {},
    hold_counts_by_hour: {},
    confirmed_fraud_payees: [],
    ruleset: compiledRuleset,
    history: [],
    missing_since_ms: {},
  };
}

export function checkAccountKnown(session: SessionState, event: BaseEvent): boolean {
  if (!MONEY_TYPES.has(event.type)) return true;
  const accountId = event.account_id as string;
  if (!(accountId in session.accounts)) return false;
  if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
    const cp = event.counterparty as { account_id: string };
    if (!(cp.account_id in session.accounts)) return false;
  }
  return true;
}

function buildExplanation(
  decision: Decision,
  matchedRules: string[],
  reasonCodes: ReasonCode[],
  facts?: Record<string, string | number | boolean | null>,
): string {
  const rulesPart = matchedRules.length > 0 ? ` by ${matchedRules.join(", ")}` : "";
  const reasonPart = ` (${reasonCodes.join(", ")})`;
  if (facts && Object.keys(facts).length > 0) {
    const factPairs = Object.entries(facts)
      .map(([k, v]) => `${k}=${v === null ? "null" : String(v)}`)
      .join(", ");
    return `${decision}${rulesPart}${reasonPart}; facts: ${factPairs}.`;
  }
  return `${decision}${rulesPart}${reasonPart}.`;
}

export interface ProcessEventResult {
  httpStatus: 200 | 422;
  body: DecideResponse | ErrorResponse;
}

/**
 * Applies a single valid, in-order, non-duplicate event to session state (mutating session).
 */
export function applyEventToSession(
  session: SessionState,
  event: BaseEvent,
  compiledRuleset?: CompiledRuleset | null,
  compileFailed?: boolean,
): ProcessEventResult {
  // Handle RULES_UPDATE
  if (event.type === "RULES_UPDATE") {
    if (compileFailed || !compiledRuleset) {
      // Failed RULES_UPDATE keeps previous ruleset in force, still takes its seq's turn
      return {
        httpStatus: 422,
        body: { error: "COMPILATION_FAILED" },
      };
    }
    session.ruleset = compiledRuleset;
    session.history.push(toHistoryEvent(event));
    return { httpStatus: 200, body: ACK_RESPONSE };
  }

  // Handle ANALYST_VERDICT
  if (event.type === "ANALYST_VERDICT") {
    const refSeq = event.ref_seq as number;
    const verdict = event.verdict as "FRAUD" | "LEGIT";

    // 1. Money effect if ref_seq was a HOLD and is still open
    const hold = session.holds[String(refSeq)];
    if (hold && !hold.resolved) {
      hold.resolved = true;
      if (verdict === "FRAUD") {
        // Release reserved funds back to sender
        const sender = session.accounts[hold.account_id];
        if (sender) sender.balance += hold.amount;
      } else if (verdict === "LEGIT") {
        // Capture reservation; on INTERNAL transfer credit receiver now
        if (hold.is_internal_transfer && hold.counterparty_account_id) {
          const receiver = session.accounts[hold.counterparty_account_id];
          if (receiver) receiver.balance += hold.amount;
        }
      }
    }

    // 2. FRAUD verdict on any earlier processed TRANSFER confirms payee as fraudster
    if (verdict === "FRAUD") {
      const refEvent = session.history.find((h) => h.seq === refSeq);
      if (refEvent && refEvent.type === "TRANSFER" && refEvent.counterparty_account_id) {
        if (!session.confirmed_fraud_payees.includes(refEvent.counterparty_account_id)) {
          session.confirmed_fraud_payees.push(refEvent.counterparty_account_id);
        }
      }
    }

    session.history.push(toHistoryEvent(event));
    return { httpStatus: 200, body: ACK_RESPONSE };
  }

  // Non-money events (LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, SESSION_END)
  if (!MONEY_TYPES.has(event.type)) {
    session.history.push(toHistoryEvent(event));
    return { httpStatus: 200, body: ACK_RESPONSE };
  }

  // Money events pipeline (Section 10.2)
  const accountId = event.account_id as string;
  const amount = event.amount as number;
  const account = session.accounts[accountId];

  // Step 1: Money coming in (SALARY_CREDIT, REMITTANCE_IN)
  if (MONEY_IN_TYPES.has(event.type)) {
    account.balance += amount;
    session.history.push(toHistoryEvent(event));
    return {
      httpStatus: 200,
      body: {
        decision: "APPROVE",
        reason_codes: ["NONE"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `APPROVE incoming ${event.type} of ${amount} Taka into ${accountId}.`,
      },
    };
  }

  // Step 2: Frozen account
  if (account.frozen) {
    session.history.push(toHistoryEvent(event));
    return {
      httpStatus: 200,
      body: {
        decision: "DECLINE",
        reason_codes: ["ACCOUNT_FROZEN"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `DECLINE (ACCOUNT_FROZEN): account ${accountId} is frozen.`,
      },
    };
  }

  // Step 3: Insufficient funds
  if (account.balance < amount) {
    session.history.push(toHistoryEvent(event));
    return {
      httpStatus: 200,
      body: {
        decision: "DECLINE",
        reason_codes: ["INSUFFICIENT_FUNDS"],
        matched_rules: [],
        actions: [],
        balance_after: account.balance,
        explanation: `DECLINE (INSUFFICIENT_FUNDS): balance ${account.balance} < amount ${amount}.`,
      },
    };
  }

  // Step 4: Rule engine
  const evalResult = evaluateRuleset(session, event, session.ruleset);
  let finalDecision: Decision = evalResult.decision;
  let finalReasonCodes: ReasonCode[] = [...evalResult.reason_codes];
  const matchedRules = evalResult.matched_rules;

  // Step 5: Hold capacity (by Dhaka clock hour of the event)
  if (finalDecision === "HOLD") {
    const hourKey = event.ts.slice(0, 13); // "YYYY-MM-DDTHH" in +06:00
    const used = session.hold_counts_by_hour[hourKey] ?? 0;
    if (used >= session.config.hold_capacity_per_hour) {
      finalDecision = "APPROVE";
      finalReasonCodes = ["HOLD_CAPACITY_EXCEEDED"];
    } else {
      session.hold_counts_by_hour[hourKey] = used + 1;
    }
  }

  // Step 6: Freeze
  const actions: ActionItem[] = [];
  if (finalDecision === "DECLINE" && evalResult.should_freeze) {
    account.frozen = true;
    actions.push({ type: "FREEZE", account_id: accountId });
  }

  // Step 7: Apply money effect & record history
  const isInternalTransfer = event.type === "TRANSFER" && event.rail === "INTERNAL";
  const cpAccountId =
    event.type === "TRANSFER"
      ? (event.counterparty as { account_id: string }).account_id
      : undefined;

  if (finalDecision === "APPROVE") {
    account.balance -= amount;
    if (isInternalTransfer && cpAccountId && session.accounts[cpAccountId]) {
      session.accounts[cpAccountId].balance += amount;
    }
  } else if (finalDecision === "HOLD") {
    account.balance -= amount;
    session.holds[String(event.seq)] = {
      seq: event.seq,
      account_id: accountId,
      amount,
      is_internal_transfer: isInternalTransfer,
      counterparty_account_id: cpAccountId,
      resolved: false,
    };
  }
  // DECLINE changes nothing to balance

  session.history.push(toHistoryEvent(event));

  return {
    httpStatus: 200,
    body: {
      decision: finalDecision,
      reason_codes: finalReasonCodes,
      matched_rules: matchedRules,
      actions,
      balance_after: account.balance,
      facts: evalResult.facts,
      explanation: buildExplanation(finalDecision, matchedRules, finalReasonCodes, evalResult.facts),
    },
  };
}
