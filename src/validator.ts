import {
  VALID_AGE_BANDS,
  VALID_ENTRY_MODES,
  VALID_EVENT_TYPES,
  VALID_RAILS,
  VALID_SEGMENTS,
  VALID_VERDICTS,
} from "./keywords.ts";
import type { BaseEvent, ErrorCode, EventType } from "./types.ts";

const TS_REGEX = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function isValidTimestamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = TS_REGEX.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (hh > 23 || mm > 59 || ss > 59) return false;
  return isValidCalendarDate(y, mo, d);
}

export function parseTimestampSec(ts: string): number {
  return Math.floor(Date.parse(ts) / 1000);
}

export function isValidDateStr(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = DATE_REGEX.exec(v);
  if (!m) return false;
  return isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function isStrictInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && Number.isFinite(v);
}

function isPositiveInt(v: unknown): v is number {
  return isStrictInt(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return isStrictInt(v) && v >= 0;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isString(v: unknown): v is string {
  return typeof v === "string";
}

function checkRequiredKey(obj: Record<string, unknown>, key: string): ErrorCode | null {
  if (!(key in obj) || obj[key] === undefined || obj[key] === null) {
    return "MISSING_FIELD";
  }
  return null;
}

function validateCustomer(val: unknown): ErrorCode | null {
  if (val === undefined || val === null) return "MISSING_FIELD";
  if (!isPlainObject(val)) return "INVALID_FIELD";

  const required = [
    "id",
    "segment",
    "age_band",
    "account_age_days",
    "last_active_days",
    "avg_monthly_out",
    "home_geo",
  ];
  for (const k of required) {
    const err = checkRequiredKey(val, k);
    if (err) return err;
  }

  if (!isNonEmptyString(val.id)) return "INVALID_FIELD";
  if (!isString(val.segment) || !VALID_SEGMENTS.has(val.segment)) return "INVALID_FIELD";
  if (!isString(val.age_band) || !VALID_AGE_BANDS.has(val.age_band)) return "INVALID_FIELD";
  if (!isNonNegativeInt(val.account_age_days)) return "INVALID_FIELD";
  if (!isNonNegativeInt(val.last_active_days)) return "INVALID_FIELD";
  if (!isNonNegativeInt(val.avg_monthly_out)) return "INVALID_FIELD";
  if (!isNonEmptyString(val.home_geo)) return "INVALID_FIELD";
  return null;
}

function validateCounterparty(val: unknown): ErrorCode | null {
  if (val === undefined || val === null) return "MISSING_FIELD";
  if (!isPlainObject(val)) return "INVALID_FIELD";

  for (const k of ["account_id", "bank", "name"]) {
    const err = checkRequiredKey(val, k);
    if (err) return err;
  }
  // first_seen key itself is required, but value may be null or YYYY-MM-DD
  if (!("first_seen" in val) || val.first_seen === undefined) {
    return "MISSING_FIELD";
  }

  if (!isNonEmptyString(val.account_id)) return "INVALID_FIELD";
  if (!isString(val.bank)) return "INVALID_FIELD";
  if (!isString(val.name)) return "INVALID_FIELD";
  if (val.first_seen !== null && !isValidDateStr(val.first_seen)) {
    return "INVALID_FIELD";
  }
  return null;
}

function validateBeneficiary(val: unknown): ErrorCode | null {
  if (val === undefined || val === null) return "MISSING_FIELD";
  if (!isPlainObject(val)) return "INVALID_FIELD";
  for (const k of ["account_id", "bank", "name"]) {
    const err = checkRequiredKey(val, k);
    if (err) return err;
  }
  if (!isNonEmptyString(val.account_id)) return "INVALID_FIELD";
  if (!isString(val.bank)) return "INVALID_FIELD";
  if (!isString(val.name)) return "INVALID_FIELD";
  return null;
}

function validateMerchant(val: unknown): ErrorCode | null {
  if (val === undefined || val === null) return "MISSING_FIELD";
  if (!isPlainObject(val)) return "INVALID_FIELD";
  for (const k of ["id", "category", "country"]) {
    const err = checkRequiredKey(val, k);
    if (err) return err;
  }
  if (!isNonEmptyString(val.id)) return "INVALID_FIELD";
  if (!isNonEmptyString(val.category)) return "INVALID_FIELD";
  if (!isNonEmptyString(val.country)) return "INVALID_FIELD";
  return null;
}

function validateConfig(val: unknown): ErrorCode | null {
  if (val === undefined || val === null) return "MISSING_FIELD";
  if (!isPlainObject(val)) return "INVALID_FIELD";

  for (const k of [
    "night_start",
    "night_end",
    "hold_capacity_per_hour",
    "gap_timeout_ms",
    "accounts",
    "rules",
  ]) {
    const err = checkRequiredKey(val, k);
    if (err) return err;
  }

  if (!isValidTimestamp(val.night_start)) return "INVALID_FIELD";
  if (!isValidTimestamp(val.night_end)) return "INVALID_FIELD";
  if (!isNonNegativeInt(val.hold_capacity_per_hour)) return "INVALID_FIELD";
  if (!isNonNegativeInt(val.gap_timeout_ms)) return "INVALID_FIELD";
  if (!Array.isArray(val.accounts)) return "INVALID_FIELD";
  for (const acc of val.accounts) {
    if (!isPlainObject(acc)) return "INVALID_FIELD";
    for (const k of ["account_id", "customer_id", "balance"]) {
      const err = checkRequiredKey(acc, k);
      if (err) return err;
    }
    if (!isNonEmptyString(acc.account_id)) return "INVALID_FIELD";
    if (!isNonEmptyString(acc.customer_id)) return "INVALID_FIELD";
    if (!isStrictInt(acc.balance)) return "INVALID_FIELD";
  }
  if (!isPlainObject(val.rules)) return "INVALID_FIELD";
  return null;
}

function validateOptionalMemo(obj: Record<string, unknown>): ErrorCode | null {
  if ("memo" in obj && obj.memo !== undefined && obj.memo !== null) {
    if (!isString(obj.memo)) return "INVALID_FIELD";
  }
  return null;
}

export function validateEventPayload(
  raw: unknown,
): { ok: true; event: BaseEvent } | { ok: false; status: 400; error: ErrorCode } {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 400, error: "MALFORMED_JSON" };
  }

  // 1. Envelope required fields
  for (const key of ["session_id", "seq", "type", "ts", "received_at"]) {
    const err = checkRequiredKey(raw, key);
    if (err) return { ok: false, status: 400, error: err };
  }

  // 2. Envelope types
  if (!isNonEmptyString(raw.session_id)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (!isPositiveInt(raw.seq)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (!isString(raw.type)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (!isValidTimestamp(raw.ts)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }
  if (!isValidTimestamp(raw.received_at)) {
    return { ok: false, status: 400, error: "INVALID_FIELD" };
  }

  // 3. Known event type
  if (!VALID_EVENT_TYPES.has(raw.type as EventType)) {
    return { ok: false, status: 400, error: "UNKNOWN_TYPE" };
  }

  const type = raw.type as EventType;
  let err: ErrorCode | null = null;

  switch (type) {
    case "SESSION_START": {
      err = checkRequiredKey(raw, "config") ?? validateConfig(raw.config);
      break;
    }
    case "SESSION_END": {
      break;
    }
    case "RULES_UPDATE": {
      err = checkRequiredKey(raw, "rules");
      if (!err && !isPlainObject(raw.rules)) err = "INVALID_FIELD";
      break;
    }
    case "ANALYST_VERDICT": {
      err = checkRequiredKey(raw, "ref_seq") ?? checkRequiredKey(raw, "verdict");
      if (!err) {
        if (!isPositiveInt(raw.ref_seq)) err = "INVALID_FIELD";
        else if (!isString(raw.verdict) || !VALID_VERDICTS.has(raw.verdict)) err = "INVALID_FIELD";
      }
      break;
    }
    case "BENEFICIARY_ADD": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "beneficiary") ??
        validateCustomer(raw.customer) ??
        validateBeneficiary(raw.beneficiary);
      break;
    }
    case "BILL_PAY": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "biller_category") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.biller_category)) err = "INVALID_FIELD";
      }
      break;
    }
    case "CARD_TXN": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "card_id") ??
        checkRequiredKey(raw, "merchant") ??
        checkRequiredKey(raw, "entry_mode") ??
        validateCustomer(raw.customer) ??
        validateMerchant(raw.merchant);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.card_id)) err = "INVALID_FIELD";
        else if (!isString(raw.entry_mode) || !VALID_ENTRY_MODES.has(raw.entry_mode)) {
          err = "INVALID_FIELD";
        }
      }
      break;
    }
    case "DEVICE_CHANGE": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "old_device_id") ??
        checkRequiredKey(raw, "new_device_id") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.old_device_id)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.new_device_id)) err = "INVALID_FIELD";
      }
      break;
    }
    case "LOGIN": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "device_id") ??
        checkRequiredKey(raw, "geo") ??
        checkRequiredKey(raw, "success") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.device_id)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.geo)) err = "INVALID_FIELD";
        else if (typeof raw.success !== "boolean") err = "INVALID_FIELD";
      }
      break;
    }
    case "MFS_CASHOUT": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "agent_id") ??
        checkRequiredKey(raw, "geo") ??
        validateCustomer(raw.customer) ??
        validateOptionalMemo(raw);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.agent_id)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.geo)) err = "INVALID_FIELD";
      }
      break;
    }
    case "PASSWORD_RESET": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "device_id") ??
        checkRequiredKey(raw, "method") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.device_id)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.method)) err = "INVALID_FIELD";
      }
      break;
    }
    case "REMITTANCE_IN": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "source_country") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.source_country)) err = "INVALID_FIELD";
      }
      break;
    }
    case "SALARY_CREDIT": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "source") ??
        validateCustomer(raw.customer);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.source)) err = "INVALID_FIELD";
      }
      break;
    }
    case "SIM_SWAP": {
      err = checkRequiredKey(raw, "customer") ?? validateCustomer(raw.customer);
      break;
    }
    case "TRANSFER": {
      err =
        checkRequiredKey(raw, "customer") ??
        checkRequiredKey(raw, "account_id") ??
        checkRequiredKey(raw, "amount") ??
        checkRequiredKey(raw, "rail") ??
        checkRequiredKey(raw, "device_id") ??
        checkRequiredKey(raw, "geo") ??
        checkRequiredKey(raw, "counterparty") ??
        validateCustomer(raw.customer) ??
        validateCounterparty(raw.counterparty) ??
        validateOptionalMemo(raw);
      if (!err) {
        if (!isNonEmptyString(raw.account_id)) err = "INVALID_FIELD";
        else if (!isPositiveInt(raw.amount)) err = "INVALID_FIELD";
        else if (!isString(raw.rail) || !VALID_RAILS.has(raw.rail)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.device_id)) err = "INVALID_FIELD";
        else if (!isNonEmptyString(raw.geo)) err = "INVALID_FIELD";
      }
      break;
    }
  }

  if (err) {
    return { ok: false, status: 400, error: err };
  }

  return { ok: true, event: raw as BaseEvent };
}
