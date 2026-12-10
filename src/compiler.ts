import { createHash } from "node:crypto";
import {
  ALL_KNOWN_KEYWORDS,
  VALID_DECISIONS,
  VALID_OPERATORS,
  VALID_RULE_REASONS,
} from "./keywords.ts";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}
import type {
  CompiledRule,
  CompiledRuleset,
  Condition,
  Decision,
  LeafCondition,
  Operator,
  RawRule,
  RawRuleset,
  RuleReason,
} from "./types.ts";
import { isPlainObject } from "./validator.ts";

export interface CompiledRuleBody {
  when: Condition;
  then: {
    decision: Decision;
    reason: RuleReason;
    freeze: boolean;
  };
  stop: boolean;
}

export interface RuleCacheAdapter {
  getMany(hashes: string[]): Promise<Map<string, CompiledRuleBody>>;
  setMany(entries: Array<{ hash: string; text: string; compiled: CompiledRuleBody; model: string }>): Promise<void>;
}

const memoryRuleCache = new Map<string, CompiledRuleBody>();

export const RULE_COMPILER_SYSTEM_PROMPT = `You are an exact, deterministic compiler that translates a single Byte City Bank fraud rule written in natural English into a strict JSON AST object.

Return ONLY valid JSON with this exact shape (no markdown, no explanation, no extra keys):
{
  "when": <condition>,
  "then": {
    "decision": "APPROVE" | "HOLD" | "DECLINE",
    "reason": "ACCOUNT_TAKEOVER" | "MULE_ACTIVITY" | "SOCIAL_ENGINEERING_SCAM" | "CARD_TESTING" | "DORMANT_REACTIVATION" | "NONE",
    "freeze": boolean
  },
  "stop": boolean
}

CONDITION GRAMMAR:
- Leaf: { "fact": "<keyword>", "op": "<op>", "value": <value> } (omit "value" or set null for op "is_missing")
- All (AND): { "all": [ <condition>, ... ] }   (empty [] means always true)
- Any (OR):  { "any": [ <condition>, ... ] }   (empty [] means always false)
- Not:       { "not": <condition> }

OPERATORS (EXACT):
- "eq": equals / is / is equal to
- "neq": is not equal to / is something other than
- "gt": more than X
- "gte": X or more / at least X
- "lt": less than X
- "lte": X or less / no more than X
- "in": is one of (value MUST be an array, even for 1 element or empty [])
- "not_in": is none of (value MUST be an array, even for 1 element like "is none of these: \"BD\"" -> ["BD"], or empty [])
- "contains_any": contains any of these, ignoring case (value MUST be an array of strings, preserving exact case/spacing/Bangla from double quotes)
- "is_missing": is missing or null (value omitted or null)
- CRITICAL NOT vs NEQ RULE: NEVER simplify {"not": {"fact": f, "op": "eq", "value": v}} into {"fact": f, "op": "neq", "value": v}! Under missing-fact semantics, "not(eq)" is TRUE when fact f is missing, whereas "neq" is FALSE when fact f is missing! Always emit {"not": ...} whenever the text says "it is not the case that ...", and ONLY emit "neq" when the text says "is not equal to" or "is something other than".

STRICT TYPES & CONVENTIONS:
- Numbers are JSON integers (including negative integers like -5; never quoted unless the text explicitly says "the string \"7000\"").
- Booleans are JSON true / false.
- If the text specifies an explicit mismatched type like "the number 1" or "the string \"7000\"", use that exact JSON type (1 or "7000")!
- Open text values in double quotes ("Cash", "GROCERY", Bangla strings): copy the exact characters inside the quotes, preserving case, spacing, and Unicode.
- Published enums (plain words map to exact enum strings):
  - event.type: "LOGIN" (login), "DEVICE_CHANGE" (device change), "SIM_SWAP" (SIM swap), "PASSWORD_RESET" (password reset), "BENEFICIARY_ADD" (beneficiary add), "TRANSFER" (transfer), "MFS_CASHOUT" (MFS cash-out), "CARD_TXN" (card payment), "BILL_PAY" (bill payment), "SALARY_CREDIT" (salary credit), "REMITTANCE_IN" (incoming remittance), "ANALYST_VERDICT" (analyst verdict)
  - event.rail: "NPSB", "BEFTN", "RTGS", "INTERNAL"
  - event.customer.segment: "STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"
  - event.customer.age_band: "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more" -> "60+")
  - event.entry_mode: "ONLINE" (online), "POS" (point of sale / POS)
  - event.verdict: "FRAUD", "LEGIT"
- Outcome words:
  - decision: "approve" -> "APPROVE", "hold" -> "HOLD", "decline" -> "DECLINE"
  - reason: "account takeover" -> "ACCOUNT_TAKEOVER", "mule activity" -> "MULE_ACTIVITY", "social engineering scam" -> "SOCIAL_ENGINEERING_SCAM", "card testing" -> "CARD_TESTING", "dormant reactivation" -> "DORMANT_REACTIVATION", "no fraud reason" -> "NONE"
  - freeze: true ONLY if decision is "DECLINE" AND text says "freeze the account"; otherwise false.
  - stop: true if text says "don't check any further rules" / "do not check any further rules"; false if text says "keep checking the rest".
- Grouping: Respect explicit grouping ("both ... and ...", "either ... or ...", "all of these: ...", "any one of these: ...", "it is not the case that ...", "three things: ...", "on top of both of those ...").
- Empty lists/groups:
  - "one of an empty list of values" -> op "in", value []
  - "none of an empty list of values" -> op "not_in", value []
  - "contains any of an empty list" -> op "contains_any", value []
  - "all of an empty list of conditions" -> { "all": [] }
  - "any of an empty list of conditions" -> { "any": [] }
- CRITICAL RULE FOR UNKNOWN / UNDEFINED FACTS:
  A rule may intentionally mention a concept or time window NOT in the Keyword Table below (e.g., "risk score", "outgoing payments in the 5 minutes before this one", "failed logins in the 15 minutes before this one").
  NEVER approximate or substitute a different window, different key, different event types, or different include-current setting!
  If a phrase does NOT EXACTLY match a row in the Keyword Table below, set "fact" to "unknown.<short_snake_case_name>" (e.g. "unknown.risk_score", "unknown.out_count_5m").

=== COMPLETE KEYWORD TABLE (ONLY VALID KEYWORDS) ===

1. EVENT FIELDS (current event):
- event.type : event type (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, ANALYST_VERDICT)
- event.amount : amount in whole Taka (money events)
- event.account_id : customer's own account at the bank
- event.customer.id : customer id
- event.customer.segment : STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL
- event.customer.age_band : 18-25, 26-35, 36-45, 46-59, 60+
- event.customer.account_age_days : days since the account was opened
- event.customer.last_active_days : days since the customer's last activity before tonight
- event.customer.avg_monthly_out : customer's average monthly outgoing amount in Taka
- event.customer.home_geo : customer's usual city or district
- event.geo : city/district where this event was made
- event.device_id : device used (transfer, login, password reset)
- event.rail : transfer rail: NPSB, BEFTN, RTGS, INTERNAL
- event.memo : free text written by customer on transfer or MFS cash-out
- event.counterparty.account_id : payee's account (transfer)
- event.counterparty.bank : payee's bank (transfer)
- event.counterparty.name : payee's name (transfer)
- event.counterparty.first_seen : date customer first paid this payee, or null if never (transfer)
- event.agent_id : MFS agent who paid the cash out
- event.card_id : card used (card payment)
- event.merchant.id : merchant id (card payment)
- event.merchant.category : what merchant sells, e.g. GROCERY (card payment)
- event.merchant.country : merchant's country, e.g. BD (card payment)
- event.entry_mode : how the card was used: ONLINE or POS
- event.biller_category : kind of bill, e.g. ELECTRICITY (bill payment)
- event.source : who paid the salary (salary credit)
- event.source_country : where remittance came from (incoming remittance)
- event.success : whether the login worked (login)
- event.old_device_id : device before device change
- event.new_device_id : device after device change
- event.method : how password was reset, e.g. SMS_OTP or CALL_CENTER
- event.beneficiary.account_id : account saved as payee (beneficiary add)
- event.beneficiary.bank : saved payee's bank (beneficiary add)
- event.beneficiary.name : saved payee's name (beneficiary add)
- event.ref_seq : seq of earlier event verdict is about (analyst verdict)
- event.verdict : FRAUD or LEGIT (analyst verdict)

2. BUILT-IN FACTS:
- account.balance : available balance customer could still spend from account_id just before this event
- txn.hour : hour a clock in Dhaka showed when the event happened (0-23)
- txn.geo_is_home : boolean, whether geo is exactly customer.home_geo (at home / away from home -> eq true / eq false)
- txn.amount_pct_of_monthly_avg : floor(amount * 100 / max(1, avg_monthly_out)), amount as a percentage of average monthly outgoing
- counterparty.is_new : boolean, transfer to a payee this customer has never paid before (first_seen is null). Note: "it's a transfer to a payee they have never paid before" compiles directly to {"fact":"counterparty.is_new","op":"eq","value":true} without an extra event.type check!
- counterparty.first_seen_days : how many days ago (Dhaka calendar) customer first paid this payee (missing if never)
- counterparty.confirmed_fraud : boolean, bank's analysts have confirmed this payee as a fraudster (FRAUD verdict on earlier transfer to it)
- counterparty.mins_since_beneficiary_add : full minutes since this customer last added this payee as a beneficiary (missing if never)

3. FEATURES — GROUPED BY FAMILY (PAY EXTREME ATTENTION TO EXACT WINDOW NUMBER, KEY, EVENT TYPES, AND WHETHER CURRENT EVENT COUNTS! NEVER PICK A FEATURE WHOSE WINDOW NUMBER IS NOT LITERALLY IN THE RULE TEXT!):

A) Distinct senders (event.account_id) among TRANSFERs to same payee (counterparty.account_id):
- f.senders_15m       : 15m window, CURRENT EVENT ALSO COUNTS
- f.cp_senders_30m    : 30m window, CURRENT EVENT ALSO COUNTS
- f.senders_to_cp_60m : 60m window, CURRENT EVENT ALSO COUNTS
- f.payers_60m        : 60m window, current does NOT count

B) Outgoing payment counts (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id (current does NOT count):
- f.out_count_10m : 10m window
- f.out_count_15m : 15m window
- f.out_count_20m : 20m window
- f.out_count_25m : 25m window
- f.out_count_30m : 30m window
- f.out_cnt_60m   : 60m window (NOTE: "cnt", NOT "count"!)

C) Outgoing payment sums of event.amount (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id:
- f.out_sum_15m     : 15m window, current does NOT count
- f.out_sum_30m     : 30m window, current does NOT count
- f.out_sum_30m_inc : 30m window, CURRENT EVENT ALSO COUNTS
- f.out_sum_60m     : 60m window, current does NOT count
- f.out_sum_90m     : 90m window, current does NOT count

D) Other transfer/bill/customer sums, counts & maxes (current does NOT count):
- f.bills_20m       : count of BILL_PAY of same account_id in 20m
- f.cust_amt_60m    : sum of event.amount over TRANSFER or LOGIN of same customer.id in 60m
- f.out_new_sum_90m : sum of event.amount over TRANSFER of same account_id with counterparty.first_seen missing/null in 90m
- f.tr_max_60m      : largest event.amount among TRANSFER of same account_id in 60m

E) Card payment features (CARD_TXN of same card_id):
- f.card_cnt_5m     : count in 5m, current does NOT count
- f.card_count_10m  : count in 10m, current does NOT count
- f.card_txn_15m    : count in 15m, current does NOT count
- f.card_30m        : count in 30m, current does NOT count
- f.small_card_10m  : count with event.amount <= 100 in 10m, current does NOT count
- f.card_max_30m    : largest event.amount in 30m, current does NOT count
- f.card_max_120m   : largest event.amount in 120m, CURRENT EVENT ALSO COUNTS

F) MFS cash-out features (MFS_CASHOUT):
- f.cashouts_10m    : count of same account_id in 10m, current does NOT count
- f.cash_count_60m  : count of same customer.id in 60m, current does NOT count
- f.cash_max_45m    : largest event.amount of same account_id in 45m, current does NOT count
- f.agents_90m      : distinct event.agent_id of same account_id in 90m, CURRENT EVENT ALSO COUNTS

G) Failed login counts of same customer.id (LOGIN with success=false, current does NOT count):
- f.failed_logins_20m : 20m window
- f.failed_25m        : 25m window (NOTE: "f.failed_25m"!)
- f.failed_logins_30m : 30m window
- f.failed_logins_45m : 45m window
- f.failed_logins_60m : 60m window

H) Device & multi-device features (current does NOT count):
- f.dev_fail_30m   : count of failed LOGIN (success=false) of same device_id in 30m
- f.dev_big_60m    : count of TRANSFER or MFS_CASHOUT of same device_id with amount >= 10000 in 60m
- f.dev_people_60m : distinct event.customer.id among LOGIN or TRANSFER of same device_id in 60m
- f.devices_60m    : distinct event.device_id among LOGIN of same customer.id in 60m

I) Latest earlier values (no window; missing if none or field absent):
- f.last_memo         : event.memo of latest earlier TRANSFER of same account_id
- f.last_out_memo     : event.memo of latest earlier TRANSFER or MFS_CASHOUT of same account_id
- f.last_reset_method : event.method of latest earlier PASSWORD_RESET of same customer.id
- f.new_device        : event.new_device_id of latest earlier DEVICE_CHANGE of same customer.id

J) Minutes since latest earlier event (whole minutes rounded down; missing if none):
- f.mins_since_device_change : DEVICE_CHANGE of same customer.id
- f.mins_since_fail          : failed LOGIN (success=false) of same customer.id
- f.mins_since_login         : successful LOGIN (success=true) of same customer.id
- f.mins_since_out           : outgoing payment (TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY) of same account_id
- f.mins_since_reset         : PASSWORD_RESET of same customer.id
- f.mins_since_sim_swap      : SIM_SWAP of same customer.id

WORKED EXAMPLES:
Example 1:
Input: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules."
Output:
{"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"then":{"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true},"stop":true}

Example 2:
Input: "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest."
Output:
{"when":{"all":[{"fact":"f.failed_logins_45m","op":"gte","value":2},{"fact":"f.mins_since_sim_swap","op":"lte","value":60}]},"then":{"decision":"HOLD","reason":"ACCOUNT_TAKEOVER","freeze":false},"stop":false}

Example 3 (negation, contains_any, type mismatch, unknown fact):
Input: "Hold it as a social engineering scam and keep checking the rest when it is not the case that the merchant's country is none of these: \"BD\", and the memo contains any of these, ignoring case: \"Cash\", \"বিকাশ\", and whether the payee is new equals the number 1."
Output:
{"when":{"all":[{"not":{"fact":"event.merchant.country","op":"not_in","value":["BD"]}},{"fact":"event.memo","op":"contains_any","value":["Cash","বিকাশ"]},{"fact":"counterparty.is_new","op":"eq","value":1}]},"then":{"decision":"HOLD","reason":"SOCIAL_ENGINEERING_SCAM","freeze":false},"stop":false}`;

function stripQuotedStrings(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

export interface OutcomeHint {
  decision?: Decision;
  reason?: RuleReason;
  freeze: boolean;
  stop?: boolean;
}

/**
 * Deterministic outcome extractor based on Rule Language §1.7 fixed outcome wording.
 * Used to cross-verify LLM output so outcomes/stop/freeze are 100% bulletproof.
 */
export function extractOutcomeHint(text: string): OutcomeHint {
  const unquoted = stripQuotedStrings(text).toLowerCase();

  let decision: Decision | undefined;
  const hasDecline = /\bdecline\b/.test(unquoted);
  const hasHold = /\bhold\s+(?:it|the|this|for)\b/.test(unquoted);
  const hasApprove = /\bapprove\b/.test(unquoted);

  const matchCount = Number(hasDecline) + Number(hasHold) + Number(hasApprove);
  if (matchCount === 1) {
    if (hasDecline) decision = "DECLINE";
    else if (hasHold) decision = "HOLD";
    else if (hasApprove) decision = "APPROVE";
  }

  let reason: RuleReason | undefined;
  const reasonMatches: RuleReason[] = [];
  if (/\baccount\s+takeover\b/.test(unquoted)) reasonMatches.push("ACCOUNT_TAKEOVER");
  if (/\bmule\s+activity\b/.test(unquoted)) reasonMatches.push("MULE_ACTIVITY");
  if (/\bsocial\s+engineering\s+scam\b/.test(unquoted)) reasonMatches.push("SOCIAL_ENGINEERING_SCAM");
  if (/\bcard\s+testing\b/.test(unquoted)) reasonMatches.push("CARD_TESTING");
  if (/\bdormant\s+reactivation\b/.test(unquoted)) reasonMatches.push("DORMANT_REACTIVATION");
  if (/\bno\s+fraud\s+reason\b/.test(unquoted)) reasonMatches.push("NONE");
  if (reasonMatches.length === 1) {
    reason = reasonMatches[0];
  }

  const freeze = /\bfreez(?:e|ing)\s+(?:the|their|this|that)\s+account\b/.test(unquoted);

  let stop: boolean | undefined;
  const hasStopTrue = /\b(?:don['’]t|do\s+not|dont)\s+check\s+any\s+further\s+rules\b/.test(unquoted);
  const hasStopFalse = /\bkeep\s+checking\s+the\s+rest\b/.test(unquoted);
  if (hasStopTrue && !hasStopFalse) stop = true;
  else if (hasStopFalse && !hasStopTrue) stop = false;

  return { decision, reason, freeze, stop };
}

function validateCondition(node: unknown, depth = 0): Condition | null {
  if (depth > 12 || !isPlainObject(node)) return null;

  if ("all" in node) {
    if (!Array.isArray(node.all)) return null;
    const children: Condition[] = [];
    for (const c of node.all) {
      const vc = validateCondition(c, depth + 1);
      if (!vc) return null;
      children.push(vc);
    }
    return { all: children };
  }

  if ("any" in node) {
    if (!Array.isArray(node.any)) return null;
    const children: Condition[] = [];
    for (const c of node.any) {
      const vc = validateCondition(c, depth + 1);
      if (!vc) return null;
      children.push(vc);
    }
    return { any: children };
  }

  if ("not" in node) {
    const child = validateCondition(node.not, depth + 1);
    if (!child) return null;
    return { not: child };
  }

  // Leaf condition
  if (typeof node.fact !== "string" || node.fact.length === 0) return null;
  if (typeof node.op !== "string" || !VALID_OPERATORS.has(node.op as Operator)) return null;

  const op = node.op as Operator;
  const leaf: LeafCondition = { fact: node.fact, op };

  if (op === "is_missing") {
    return leaf;
  }

  if (!("value" in node)) return null;
  const val = node.value;

  if (op === "in" || op === "not_in") {
    if (!Array.isArray(val)) return null;
    leaf.value = val;
    return leaf;
  }

  if (op === "contains_any") {
    if (
      !Array.isArray(val) ||
      !val.every(
        (x) =>
          x === null || typeof x === "string" || typeof x === "number" || typeof x === "boolean",
      )
    ) {
      return null;
    }
    leaf.value = val;
    return leaf;
  }

  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    // Allow mismatched scalar types (e.g. "the string \"7000\"") so evaluator returns false per Rule Language §1.4
    if (
      val !== null &&
      typeof val !== "string" &&
      typeof val !== "number" &&
      typeof val !== "boolean"
    ) {
      return null;
    }
    if (typeof val === "number" && !Number.isFinite(val)) return null;
    leaf.value = val;
    return leaf;
  }

  // eq, neq
  if (val !== null && typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
    return null;
  }
  leaf.value = val;
  return leaf;
}

function collectLeafFacts(cond: Condition, out: string[]): void {
  if ("all" in cond) {
    for (const c of cond.all) collectLeafFacts(c, out);
  } else if ("any" in cond) {
    for (const c of cond.any) collectLeafFacts(c, out);
  } else if ("not" in cond) {
    collectLeafFacts(cond.not, out);
  } else {
    out.push(cond.fact);
  }
}

/**
 * Rule Language §1.7 guarantees numbers are always written in exact digits ("60", never "an hour").
 * Therefore any windowed feature `f.*_<N>m` emitted by the LLM MUST have `\b<N>\b` present in
 * the unquoted rule text. Also any fact not in ALL_KNOWN_KEYWORDS MUST start with "unknown."
 * (preventing hallucinated typos like "f.cash_count_10m" instead of "f.cashouts_10m").
 */
function checkFactsValidity(when: Condition, originalRuleText: string): string | null {
  const unquoted = stripQuotedStrings(originalRuleText);
  const lower = unquoted.toLowerCase();
  const saysExclusive =
    /\b(?:not\s+counting\s+this|does\s+not\s+count|doesn['’]t\s+count|excluding\s+this)\b/.test(
      lower,
    );
  const saysInclusive =
    /\b(?:including\s+this|counting\s+this|this\s+(?:event|payment|transfer)\s+also\s+counts)\b/.test(
      lower,
    );
  const facts: string[] = [];
  collectLeafFacts(when, facts);
  for (const fact of facts) {
    if (!ALL_KNOWN_KEYWORDS.has(fact) && !fact.startsWith("unknown.")) {
      return `Invalid keyword "${fact}" is not in the Keyword Table. Use an exact keyword from the Keyword Table (e.g. f.cashouts_10m, f.cp_senders_30m, f.out_cnt_60m, f.card_cnt_5m, f.failed_25m) or prefix with "unknown." if truly undefined.`;
    }
    if (fact.startsWith("f.")) {
      const m = /_(\d+)m(?:_inc)?$/.exec(fact);
      if (m) {
        const win = m[1];
        const re = new RegExp(`\\b${win}\\b`);
        if (!re.test(unquoted)) {
          return `Feature "${fact}" has window ${win} minutes, but the number ${win} does not appear in the rule text. Pick the exact matching window keyword or use "unknown.<name>" if that window is not in the table.`;
        }
      }
      // Deterministic inclusive-vs-exclusive guard on the two confusable same-window pairs
      if (saysExclusive && !saysInclusive) {
        if (fact === "f.out_sum_30m_inc") {
          return `Rule text explicitly excludes the current event; use "f.out_sum_30m" instead of "f.out_sum_30m_inc".`;
        }
        if (fact === "f.senders_to_cp_60m") {
          return `Rule text explicitly excludes the current event; use "f.payers_60m" instead of "f.senders_to_cp_60m".`;
        }
      }
      if (saysInclusive && !saysExclusive) {
        if (fact === "f.out_sum_30m") {
          return `Rule text explicitly includes the current event; use "f.out_sum_30m_inc" instead of "f.out_sum_30m".`;
        }
        if (fact === "f.payers_60m") {
          return `Rule text explicitly includes the current event; use "f.senders_to_cp_60m" instead of "f.payers_60m".`;
        }
      }
    }
  }
  return null;
}

export function validateCompiledRuleDetailed(
  rawJsonText: string,
  originalRuleText: string,
): { ok: true; compiled: CompiledRuleBody } | { ok: false; reason: string } {
  let cleaned = rawJsonText.trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    return { ok: false, reason: "Response did not contain a valid JSON object." };
  }
  cleaned = cleaned.slice(firstBrace, lastBrace + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { ok: false, reason: "JSON.parse failed." };
  }

  if (!isPlainObject(parsed)) return { ok: false, reason: "Root must be a JSON object." };
  const when = validateCondition(parsed.when);
  if (!when) return { ok: false, reason: "Invalid 'when' condition AST." };

  const factErr = checkFactsValidity(when, originalRuleText);
  if (factErr) return { ok: false, reason: factErr };

  if (!isPlainObject(parsed.then)) return { ok: false, reason: "Missing 'then' object." };
  const rawDecision = parsed.then.decision;
  const rawReason = parsed.then.reason;
  if (typeof rawDecision !== "string" || !VALID_DECISIONS.has(rawDecision)) {
    return { ok: false, reason: `Invalid decision "${String(rawDecision)}".` };
  }
  if (typeof rawReason !== "string" || !VALID_RULE_REASONS.has(rawReason)) {
    return { ok: false, reason: `Invalid reason "${String(rawReason)}".` };
  }

  const decision = rawDecision as Decision;
  const reason = rawReason as RuleReason;
  let freeze = parsed.then.freeze === true;
  if (decision !== "DECLINE") {
    freeze = false;
  }

  if (typeof parsed.stop !== "boolean") return { ok: false, reason: "Missing boolean 'stop'." };
  let stop = parsed.stop;

  const hint = extractOutcomeHint(originalRuleText);
  if (hint.decision && hint.decision !== decision) {
    return { ok: false, reason: `Decision mismatch: expected ${hint.decision}, got ${decision}.` };
  }
  if (hint.reason && hint.reason !== reason) {
    return { ok: false, reason: `Reason mismatch: expected ${hint.reason}, got ${reason}.` };
  }
  if (hint.stop !== undefined && hint.stop !== stop) {
    stop = hint.stop;
  }
  if (decision === "DECLINE" && hint.freeze !== freeze) {
    freeze = hint.freeze;
  }

  return {
    ok: true,
    compiled: {
      when,
      then: { decision, reason, freeze },
      stop,
    },
  };
}

export function parseAndValidateCompiledRule(rawJsonText: string, originalRuleText: string): CompiledRuleBody | null {
  const res = validateCompiledRuleDetailed(rawJsonText, originalRuleText);
  return res.ok ? res.compiled : null;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (${ms}ms) in ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function callOpenAI(ruleText: string, model: string, timeoutMs: number): Promise<string> {
  const { default: OpenAI } = await import("openai");
  const client = new OpenAI();
  const completion = await withTimeout(
    client.chat.completions.create({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: RULE_COMPILER_SYSTEM_PROMPT },
        { role: "user", content: ruleText },
      ],
    }),
    timeoutMs,
    `openai:${model}`,
  );
  return completion.choices[0]?.message?.content ?? "";
}

async function callAnthropic(ruleText: string, model: string, timeoutMs: number): Promise<string> {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  const msg = await withTimeout(
    client.messages.create({
      model,
      max_tokens: 1024,
      temperature: 0,
      system: RULE_COMPILER_SYSTEM_PROMPT,
      messages: [{ role: "user", content: ruleText }],
    }),
    timeoutMs,
    `anthropic:${model}`,
  );
  const block = msg.content.find((b) => b.type === "text");
  return block && block.type === "text" ? block.text : "";
}

async function callGemini(ruleText: string, model: string, timeoutMs: number): Promise<string> {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({});
  const res = await withTimeout(
    ai.models.generateContent({
      model,
      contents: ruleText,
      config: {
        systemInstruction: RULE_COMPILER_SYSTEM_PROMPT,
        temperature: 0,
        responseMimeType: "application/json",
        thinkingConfig: { thinkingBudget: 0 },
      },
    }),
    timeoutMs,
    `gemini:${model}`,
  );
  return res.text ?? "";
}

interface ProviderAttempt {
  label: string;
  available: () => boolean;
  run: (ruleText: string, timeoutMs: number) => Promise<string>;
}

function getProviderAttempts(): ProviderAttempt[] {
  const attempts: ProviderAttempt[] = [
    {
      label: "openai:gpt-4.1",
      available: () => Boolean(process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL),
      run: (text, ms) => callOpenAI(text, "gpt-4.1", ms),
    },
    {
      label: "anthropic:claude-sonnet-5-5",
      available: () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL),
      run: (text, ms) => callAnthropic(text, "claude-sonnet-5-5", ms),
    },
    {
      label: "anthropic:claude-haiku-5-5",
      available: () => Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL),
      run: (text, ms) => callAnthropic(text, "claude-haiku-5-5", ms),
    },
    {
      label: "gemini:gemini-3.8-flash",
      available: () => Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_BASE_URL),
      run: (text, ms) => callGemini(text, "gemini-3.8-flash", ms),
    },
  ];
  return attempts.filter((a) => a.available());
}

export async function compileSingleRuleText(
  ruleText: string,
  budgetMs = 6000,
): Promise<{ compiled: CompiledRuleBody; model: string }> {
  const attempts = getProviderAttempts();
  if (attempts.length === 0) {
    throw new Error("No AI provider configured in environment");
  }

  const deadline = Date.now() + budgetMs;
  let lastErr: unknown = new Error("Compilation failed");
  let retryHint = "";

  // Tight progressive per-provider caps so all 4 providers fit inside the 6.5s compile budget
  const stepCaps = [2600, 1900, 1300, 1000];
  for (let i = 0; i < attempts.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining < 350) break;
    const cap = stepCaps[i] ?? 1200;
    const stepTimeout = Math.min(cap, remaining);
    const attempt = attempts[i];
    const promptText = retryHint
      ? `${ruleText}\n\n[CORRECTION REQUIRED FROM PREVIOUS ATTEMPT: ${retryHint}]`
      : ruleText;
    try {
      const rawOut = await attempt.run(promptText, stepTimeout);
      const checked = validateCompiledRuleDetailed(rawOut, ruleText);
      if (checked.ok) {
        return { compiled: checked.compiled, model: attempt.label };
      }
      retryHint = checked.reason;
      lastErr = new Error(`Invalid compiled AST from ${attempt.label}: ${checked.reason}`);
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr;
}

export type SingleRuleCompilerFn = (
  ruleText: string,
  budgetMs?: number,
) => Promise<{ compiled: CompiledRuleBody; model: string }>;

export async function compileRuleset(
  rawRuleset: RawRuleset,
  options?: {
    cache?: RuleCacheAdapter;
    compileOne?: SingleRuleCompilerFn;
    budgetMs?: number;
  },
): Promise<CompiledRuleset> {
  const compileOne = options?.compileOne ?? compileSingleRuleText;
  const budgetMs = options?.budgetMs ?? 6000;

  const enabledRules: RawRule[] = rawRuleset.rules.filter((r) => r.enabled);
  const hashByRuleId = new Map<string, string>();
  const uniqueTexts = new Map<string, string>(); // hash -> text

  for (const r of enabledRules) {
    const h = sha256Hex("v4:" + r.text);
    hashByRuleId.set(r.id, h);
    uniqueTexts.set(h, r.text);
  }

  // 1. Check in-memory cache
  const resolvedByHash = new Map<string, CompiledRuleBody>();
  const missingHashes: string[] = [];
  for (const h of uniqueTexts.keys()) {
    const cached = memoryRuleCache.get(h);
    if (cached) {
      resolvedByHash.set(h, cached);
    } else {
      missingHashes.push(h);
    }
  }

  // 2. Check DB cache for remaining misses
  if (missingHashes.length > 0 && options?.cache) {
    try {
      const dbHits = await options.cache.getMany(missingHashes);
      for (const [h, body] of dbHits.entries()) {
        resolvedByHash.set(h, body);
        memoryRuleCache.set(h, body);
      }
    } catch (err) {
      console.warn("rule_cache read failed, proceeding to compile:", err);
    }
  }

  // 3. Compile remaining misses in parallel
  const stillMissing = [...uniqueTexts.entries()].filter(([h]) => !resolvedByHash.has(h));
  if (stillMissing.length > 0) {
    const newCacheEntries: Array<{ hash: string; text: string; compiled: CompiledRuleBody; model: string }> = [];
    const results = await Promise.all(
      stillMissing.map(async ([hash, text]) => {
        const { compiled, model } = await compileOne(text, budgetMs);
        return { hash, text, compiled, model };
      }),
    );
    for (const res of results) {
      resolvedByHash.set(res.hash, res.compiled);
      memoryRuleCache.set(res.hash, res.compiled);
      newCacheEntries.push(res);
    }
    if (options?.cache && newCacheEntries.length > 0) {
      await options.cache.setMany(newCacheEntries).catch((err) => {
        console.warn("rule_cache write failed:", err);
      });
    }
  }

  // 4. Assemble CompiledRuleset preserving all rules (disabled rules carry dummy condition and enabled: false)
  const compiledRules: CompiledRule[] = rawRuleset.rules.map((r) => {
    if (!r.enabled) {
      return {
        id: r.id,
        priority: r.priority,
        enabled: false,
        when: { all: [] },
        then: { decision: "APPROVE", reason: "NONE", freeze: false },
        stop: false,
      };
    }
    const body = resolvedByHash.get(hashByRuleId.get(r.id)!)!;
    return {
      id: r.id,
      priority: r.priority,
      enabled: true,
      when: body.when,
      then: body.then,
      stop: body.stop,
    };
  });

  return {
    version: rawRuleset.version,
    default: {
      decision: rawRuleset.default.decision,
      reason: rawRuleset.default.reason,
    },
    rules: compiledRules,
  };
}
