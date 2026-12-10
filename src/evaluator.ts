import { compareCodePoints } from "./canonical.js";
import { resolveFact, toHistoryEvent, type FactValue } from "./features.js";
import { ALL_GRADED_FACT_KEYWORDS } from "./keywords.js";
import type {
  BaseEvent,
  CompiledRule,
  CompiledRuleset,
  Condition,
  Decision,
  LeafCondition,
  RuleReason,
  SessionState,
} from "./types.js";

const DECISION_SEVERITY: Record<Decision, number> = {
  APPROVE: 0,
  HOLD: 1,
  DECLINE: 2,
};

export function collectConditionFacts(cond: Condition, out: Set<string>): void {
  if ("all" in cond) {
    for (const c of cond.all) collectConditionFacts(c, out);
  } else if ("any" in cond) {
    for (const c of cond.any) collectConditionFacts(c, out);
  } else if ("not" in cond) {
    collectConditionFacts(cond.not, out);
  } else {
    out.add(cond.fact);
  }
}

function evalLeaf(leaf: LeafCondition, factVal: FactValue): boolean {
  if (leaf.op === "is_missing") {
    return factVal === null || factVal === undefined;
  }

  // Every other operator is false if fact is missing or null
  if (factVal === null || factVal === undefined) {
    return false;
  }

  const v = leaf.value;
  switch (leaf.op) {
    case "eq":
    case "neq": {
      if (v === null || v === undefined) return false;
      if (typeof factVal !== typeof v) return false;
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        return false;
      }
      return leaf.op === "eq" ? factVal === v : factVal !== v;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (typeof factVal !== "number" || typeof v !== "number") return false;
      if (!Number.isFinite(factVal) || !Number.isFinite(v)) return false;
      if (leaf.op === "gt") return factVal > v;
      if (leaf.op === "gte") return factVal >= v;
      if (leaf.op === "lt") return factVal < v;
      return factVal <= v;
    }
    case "in":
    case "not_in": {
      if (!Array.isArray(v)) return false;
      const found = v.some((el) => typeof el === typeof factVal && el === factVal);
      return leaf.op === "in" ? found : !found;
    }
    case "contains_any": {
      if (typeof factVal !== "string" || !Array.isArray(v)) return false;
      const hay = factVal.normalize("NFC").toLowerCase();
      return v.some(
        (el) => typeof el === "string" && hay.includes(el.normalize("NFC").toLowerCase()),
      );
    }
    default:
      return false;
  }
}

export function evalCondition(
  cond: Condition,
  getFact: (keyword: string) => FactValue,
): boolean {
  if ("all" in cond) {
    return cond.all.every((c) => evalCondition(c, getFact));
  }
  if ("any" in cond) {
    return cond.any.some((c) => evalCondition(c, getFact));
  }
  if ("not" in cond) {
    return !evalCondition(cond.not, getFact);
  }
  return evalLeaf(cond, getFact(cond.fact));
}

export interface RulesetEvalResult {
  decision: Decision;
  reason_codes: RuleReason[];
  matched_rules: string[];
  should_freeze: boolean;
  facts: Record<string, FactValue>;
}

export function evaluateRuleset(
  session: SessionState,
  event: BaseEvent,
  ruleset: CompiledRuleset,
): RulesetEvalResult {
  const currentAsHistory = toHistoryEvent(event);
  const factCache = new Map<string, FactValue>();
  const getFact = (kw: string): FactValue =>
    resolveFact(session, event, currentAsHistory, kw, factCache);

  // Filter enabled rules & sort by priority ASC, ties by id ASC (code-point order)
  const enabledRules: CompiledRule[] = ruleset.rules
    .filter((r) => r.enabled)
    .slice()
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return compareCodePoints(a.id, b.id);
    });

  // Collect EVERY built-in fact and feature read by ANY enabled rule in the live ruleset
  const gradedFactsSet = new Set<string>();
  for (const rule of enabledRules) {
    const referenced = new Set<string>();
    collectConditionFacts(rule.when, referenced);
    for (const kw of referenced) {
      if (ALL_GRADED_FACT_KEYWORDS.has(kw)) {
        gradedFactsSet.add(kw);
      }
    }
  }

  const facts: Record<string, FactValue> = {};
  for (const kw of gradedFactsSet) {
    facts[kw] = getFact(kw);
  }

  // Evaluate rules in priority order
  const matched: CompiledRule[] = [];
  for (const rule of enabledRules) {
    if (evalCondition(rule.when, getFact)) {
      matched.push(rule);
      if (rule.stop) {
        break;
      }
    }
  }

  if (matched.length === 0) {
    return {
      decision: ruleset.default.decision,
      reason_codes: [ruleset.default.reason],
      matched_rules: [],
      should_freeze: false,
      facts,
    };
  }

  // Combine matched rules: most severe decision wins (DECLINE > HOLD > APPROVE)
  let bestDecision: Decision = "APPROVE";
  for (const r of matched) {
    if (DECISION_SEVERITY[r.then.decision] > DECISION_SEVERITY[bestDecision]) {
      bestDecision = r.then.decision;
    }
  }

  // Distinct non-NONE reasons in evaluation order; ["NONE"] if nothing to report
  const reasons: RuleReason[] = [];
  const seenReasons = new Set<RuleReason>();
  for (const r of matched) {
    const code = r.then.reason;
    if (code !== "NONE" && !seenReasons.has(code)) {
      seenReasons.add(code);
      reasons.push(code);
    }
  }
  if (reasons.length === 0) {
    reasons.push("NONE");
  }

  // Freeze iff final decision is DECLINE and ANY matched DECLINE rule has freeze: true
  const shouldFreeze =
    bestDecision === "DECLINE" &&
    matched.some((r) => r.then.decision === "DECLINE" && r.then.freeze === true);

  return {
    decision: bestDecision,
    reason_codes: reasons,
    matched_rules: matched.map((r) => r.id),
    should_freeze: shouldFreeze,
    facts,
  };
}
