export type Decision = "APPROVE" | "HOLD" | "DECLINE";
export type ResponseDecision = Decision | "ACK";

export type FraudReason =
  | "ACCOUNT_TAKEOVER"
  | "MULE_ACTIVITY"
  | "SOCIAL_ENGINEERING_SCAM"
  | "CARD_TESTING"
  | "DORMANT_REACTIVATION";

export type RuleReason = FraudReason | "NONE";

export type SystemReason =
  | "ACCOUNT_FROZEN"
  | "INSUFFICIENT_FUNDS"
  | "HOLD_CAPACITY_EXCEEDED";

export type ReasonCode = RuleReason | SystemReason;

export type EventType =
  | "SESSION_START"
  | "SESSION_END"
  | "RULES_UPDATE"
  | "ANALYST_VERDICT"
  | "BENEFICIARY_ADD"
  | "BILL_PAY"
  | "CARD_TXN"
  | "DEVICE_CHANGE"
  | "LOGIN"
  | "MFS_CASHOUT"
  | "PASSWORD_RESET"
  | "REMITTANCE_IN"
  | "SALARY_CREDIT"
  | "SIM_SWAP"
  | "TRANSFER";

export type Operator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in"
  | "contains_any"
  | "is_missing";

export type PrimitiveValue = string | number | boolean;

export type LeafCondition = {
  fact: string;
  op: Operator;
  value?: unknown;
};

export type Condition =
  | LeafCondition
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: Condition;
  then: {
    decision: Decision;
    reason: RuleReason;
    freeze: boolean;
  };
  stop: boolean;
}

export interface CompiledRuleset {
  version: string;
  default: {
    decision: Decision;
    reason: RuleReason;
  };
  rules: CompiledRule[];
}

export interface RawRule {
  id: string;
  priority: number;
  enabled: boolean;
  text: string;
}

export interface RawRuleset {
  version: string;
  default: {
    decision: Decision;
    reason: RuleReason;
  };
  rules: RawRule[];
}

export interface CustomerBlock {
  id: string;
  segment: "STUDENT" | "SALARIED" | "BUSINESS" | "ELDERLY" | "EXPAT_FAMILY" | "GENERAL";
  age_band: "18-25" | "26-35" | "36-45" | "46-59" | "60+";
  account_age_days: number;
  last_active_days: number;
  avg_monthly_out: number;
  home_geo: string;
}

export interface CounterpartyBlock {
  account_id: string;
  bank: string;
  name: string;
  first_seen: string | null;
}

export interface BeneficiaryBlock {
  account_id: string;
  bank: string;
  name: string;
}

export interface MerchantBlock {
  id: string;
  category: string;
  country: string;
}

export interface AccountConfig {
  account_id: string;
  customer_id: string;
  balance: number;
}

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: AccountConfig[];
  rules: RawRuleset;
}

export interface BaseEvent {
  session_id: string;
  seq: number;
  type: EventType;
  ts: string;
  received_at: string;
  [key: string]: unknown;
}

export interface AccountState {
  account_id: string;
  customer_id: string;
  balance: number;
  frozen: boolean;
}

export interface OpenHold {
  seq: number;
  account_id: string;
  amount: number;
  is_internal_transfer: boolean;
  counterparty_account_id?: string;
  resolved: boolean;
}

export interface HistoryEvent {
  seq: number;
  type: EventType;
  ts_sec: number;
  account_id?: string;
  customer_id?: string;
  card_id?: string;
  device_id?: string;
  counterparty_account_id?: string;
  counterparty_first_seen?: string | null;
  has_counterparty_first_seen?: boolean;
  beneficiary_account_id?: string;
  agent_id?: string;
  amount?: number;
  success?: boolean;
  memo?: string | null;
  method?: string;
  new_device_id?: string;
}

export interface SessionState {
  session_id: string;
  config: {
    night_start: string;
    night_end: string;
    hold_capacity_per_hour: number;
    gap_timeout_ms: number;
    account_ids: string[];
  };
  accounts: Record<string, AccountState>;
  holds: Record<string, OpenHold>;
  hold_counts_by_hour: Record<string, number>;
  confirmed_fraud_payees: string[];
  ruleset: CompiledRuleset;
  history: HistoryEvent[];
  missing_since_ms: Record<string, number>;
}

export interface ActionItem {
  type: "FREEZE";
  account_id: string;
}

export interface DecideResponse {
  decision: ResponseDecision;
  reason_codes: ReasonCode[];
  matched_rules: string[];
  actions: ActionItem[];
  balance_after?: number;
  facts?: Record<string, string | number | boolean | null>;
  explanation?: string;
}

export type ErrorCode =
  | "MALFORMED_JSON"
  | "MISSING_FIELD"
  | "INVALID_FIELD"
  | "UNKNOWN_TYPE"
  | "UNKNOWN_SESSION"
  | "UNKNOWN_ACCOUNT"
  | "PAYLOAD_MISMATCH"
  | "STALE_SEQ"
  | "COMPILATION_FAILED";

export interface ErrorResponse {
  error: ErrorCode;
}
