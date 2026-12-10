import {
  BUILTIN_FACT_KEYWORDS,
  FEATURE_DEFS,
  MONEY_OUT_TYPES,
  type FeatureDef,
  type FeatureKeyKind,
  type FeatureValueField,
} from "./keywords.js";
import type { BaseEvent, HistoryEvent, SessionState } from "./types.js";
import { parseTimestampSec } from "./validator.js";

export type FactValue = string | number | boolean | null;

export function toHistoryEvent(event: BaseEvent): HistoryEvent {
  const customer = event.customer as Record<string, unknown> | undefined;
  const counterparty = event.counterparty as Record<string, unknown> | undefined;
  const beneficiary = event.beneficiary as Record<string, unknown> | undefined;

  const h: HistoryEvent = {
    seq: event.seq,
    type: event.type,
    ts_sec: parseTimestampSec(event.ts),
  };

  if (typeof event.account_id === "string") h.account_id = event.account_id;
  if (customer && typeof customer.id === "string") h.customer_id = customer.id;
  if (typeof event.card_id === "string") h.card_id = event.card_id;
  if (typeof event.device_id === "string") h.device_id = event.device_id;
  if (counterparty && typeof counterparty.account_id === "string") {
    h.counterparty_account_id = counterparty.account_id;
  }
  if (counterparty && "first_seen" in counterparty) {
    h.has_counterparty_first_seen = true;
    h.counterparty_first_seen =
      typeof counterparty.first_seen === "string" ? counterparty.first_seen : null;
  }
  if (beneficiary && typeof beneficiary.account_id === "string") {
    h.beneficiary_account_id = beneficiary.account_id;
  }
  if (typeof event.agent_id === "string") h.agent_id = event.agent_id;
  if (typeof event.amount === "number") h.amount = event.amount;
  if (typeof event.success === "boolean") h.success = event.success;
  if ("memo" in event) {
    h.memo = typeof event.memo === "string" ? event.memo : null;
  }
  if (typeof event.method === "string") h.method = event.method;
  if (typeof event.new_device_id === "string") h.new_device_id = event.new_device_id;

  return h;
}

export function readEventField(event: BaseEvent, keyword: string): FactValue {
  if (!keyword.startsWith("event.")) return null;
  const parts = keyword.slice(6).split(".");
  let cur: unknown = event;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
      return null;
    }
    const obj = cur as Record<string, unknown>;
    if (!(part in obj)) return null;
    cur = obj[part];
  }
  if (cur === undefined || cur === null) return null;
  if (typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean") {
    return cur;
  }
  return null;
}

function getHistoryKey(h: HistoryEvent, key: FeatureKeyKind): string | undefined {
  switch (key) {
    case "account_id":
      return h.account_id;
    case "customer_id":
      return h.customer_id;
    case "card_id":
      return h.card_id;
    case "device_id":
      return h.device_id;
    case "counterparty_account_id":
      return h.counterparty_account_id;
  }
}

function getHistoryField(h: HistoryEvent, field: FeatureValueField): FactValue {
  switch (field) {
    case "amount":
      return typeof h.amount === "number" ? h.amount : null;
    case "agent_id":
      return typeof h.agent_id === "string" ? h.agent_id : null;
    case "account_id":
      return typeof h.account_id === "string" ? h.account_id : null;
    case "customer_id":
      return typeof h.customer_id === "string" ? h.customer_id : null;
    case "device_id":
      return typeof h.device_id === "string" ? h.device_id : null;
    case "memo":
      return typeof h.memo === "string" ? h.memo : null;
    case "method":
      return typeof h.method === "string" ? h.method : null;
    case "new_device_id":
      return typeof h.new_device_id === "string" ? h.new_device_id : null;
  }
}

function matchesFilter(h: HistoryEvent, filter: FeatureDef["filter"]): boolean {
  if (!filter) return true;
  switch (filter) {
    case "amount_gte_10000":
      return typeof h.amount === "number" && h.amount >= 10000;
    case "amount_lte_100":
      return typeof h.amount === "number" && h.amount <= 100;
    case "success_false":
      return h.success === false;
    case "success_true":
      return h.success === true;
    case "counterparty_first_seen_missing":
      return h.counterparty_first_seen === null || h.counterparty_first_seen === undefined;
  }
}

export function computeBuiltinFact(
  session: SessionState,
  event: BaseEvent,
  keyword: string,
): FactValue {
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const customer = event.customer as Record<string, unknown> | undefined;
  const counterparty = event.counterparty as Record<string, unknown> | undefined;

  switch (keyword) {
    case "account.balance": {
      if (!isMoneyOut || typeof event.account_id !== "string") return null;
      const acc = session.accounts[event.account_id];
      return acc ? acc.balance : null;
    }
    case "txn.hour": {
      if (!isMoneyOut) return null;
      return Number.parseInt(event.ts.slice(11, 13), 10);
    }
    case "txn.geo_is_home": {
      if (!isMoneyOut) return null;
      if (typeof event.geo !== "string" || !customer || typeof customer.home_geo !== "string") {
        return null;
      }
      return event.geo === customer.home_geo;
    }
    case "txn.amount_pct_of_monthly_avg": {
      if (!isMoneyOut) return null;
      if (typeof event.amount !== "number" || !customer || typeof customer.avg_monthly_out !== "number") {
        return null;
      }
      const amt = BigInt(event.amount);
      const denom = BigInt(Math.max(1, customer.avg_monthly_out));
      return Number((amt * 100n) / denom);
    }
    case "counterparty.is_new": {
      if (event.type !== "TRANSFER" || !counterparty) return null;
      return counterparty.first_seen === null;
    }
    case "counterparty.first_seen_days": {
      if (event.type !== "TRANSFER" || !counterparty || typeof counterparty.first_seen !== "string") {
        return null;
      }
      const [ey, em, ed] = event.ts.slice(0, 10).split("-").map(Number);
      const [fy, fm, fd] = counterparty.first_seen.split("-").map(Number);
      const diffMs = Date.UTC(ey, em - 1, ed) - Date.UTC(fy, fm - 1, fd);
      return Math.round(diffMs / 86_400_000);
    }
    case "counterparty.confirmed_fraud": {
      if (event.type !== "TRANSFER" || !counterparty || typeof counterparty.account_id !== "string") {
        return null;
      }
      return session.confirmed_fraud_payees.includes(counterparty.account_id);
    }
    case "counterparty.mins_since_beneficiary_add": {
      if (
        event.type !== "TRANSFER" ||
        !customer ||
        typeof customer.id !== "string" ||
        !counterparty ||
        typeof counterparty.account_id !== "string"
      ) {
        return null;
      }
      const eventTsSec = parseTimestampSec(event.ts);
      for (let i = session.history.length - 1; i >= 0; i--) {
        const h = session.history[i];
        if (
          h.type === "BENEFICIARY_ADD" &&
          h.customer_id === customer.id &&
          h.beneficiary_account_id === counterparty.account_id
        ) {
          return Math.floor((eventTsSec - h.ts_sec) / 60);
        }
      }
      return null;
    }
    default:
      return null;
  }
}

export function computeFeature(
  session: SessionState,
  event: BaseEvent,
  currentAsHistory: HistoryEvent,
  keyword: string,
): FactValue {
  const def = FEATURE_DEFS.get(keyword);
  if (!def) return null;

  const curKeyVal = getHistoryKey(currentAsHistory, def.key);
  if (curKeyVal === undefined) {
    return null;
  }

  const eventTsSec = currentAsHistory.ts_sec;
  const minTsSec = def.windowMin !== undefined ? eventTsSec - def.windowMin * 60 : Number.NEGATIVE_INFINITY;

  const qualifies = (h: HistoryEvent): boolean => {
    if (!def.types.includes(h.type)) return false;
    if (getHistoryKey(h, def.key) !== curKeyVal) return false;
    if (def.windowMin !== undefined) {
      if (h.ts_sec < minTsSec || h.ts_sec > eventTsSec) return false;
    }
    if (!matchesFilter(h, def.filter)) return false;
    return true;
  };

  if (def.agg === "mins_since") {
    for (let i = session.history.length - 1; i >= 0; i--) {
      const h = session.history[i];
      if (qualifies(h)) {
        return Math.floor((eventTsSec - h.ts_sec) / 60);
      }
    }
    return null;
  }

  if (def.agg === "last_value") {
    const field = def.field!;
    for (let i = session.history.length - 1; i >= 0; i--) {
      const h = session.history[i];
      if (qualifies(h)) {
        return getHistoryField(h, field);
      }
    }
    return null;
  }

  const candidates: HistoryEvent[] = [];
  for (const h of session.history) {
    if (qualifies(h)) candidates.push(h);
  }
  if (def.includeCurrent && qualifies(currentAsHistory)) {
    candidates.push(currentAsHistory);
  }

  switch (def.agg) {
    case "count":
      return candidates.length;
    case "sum": {
      const field = def.field!;
      let total = 0n;
      for (const c of candidates) {
        const v = getHistoryField(c, field);
        if (typeof v === "number") {
          total += BigInt(v);
        }
      }
      return Number(total);
    }
    case "max": {
      const field = def.field!;
      let best: number | null = null;
      for (const c of candidates) {
        const v = getHistoryField(c, field);
        if (typeof v === "number") {
          if (best === null || v > best) best = v;
        }
      }
      return best;
    }
    case "count_distinct": {
      const field = def.field!;
      const seen = new Set<string>();
      for (const c of candidates) {
        const v = getHistoryField(c, field);
        if (v !== null) {
          seen.add(`${typeof v}:${String(v)}`);
        }
      }
      return seen.size;
    }
  }
}

export function resolveFact(
  session: SessionState,
  event: BaseEvent,
  currentAsHistory: HistoryEvent,
  keyword: string,
  cache: Map<string, FactValue>,
): FactValue {
  if (cache.has(keyword)) {
    return cache.get(keyword)!;
  }
  let val: FactValue = null;
  if (keyword.startsWith("event.")) {
    val = readEventField(event, keyword);
  } else if (BUILTIN_FACT_KEYWORDS.has(keyword)) {
    val = computeBuiltinFact(session, event, keyword);
  } else if (FEATURE_DEFS.has(keyword)) {
    val = computeFeature(session, event, currentAsHistory, keyword);
  } else {
    // Unknown keyword not in the keyword table -> always missing (null)
    val = null;
  }
  cache.set(keyword, val);
  return val;
}
