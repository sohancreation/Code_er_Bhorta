import type { EventType, Operator } from "./types.js";

export const VALID_EVENT_TYPES = new Set<EventType>([
  "SESSION_START",
  "SESSION_END",
  "RULES_UPDATE",
  "ANALYST_VERDICT",
  "BENEFICIARY_ADD",
  "BILL_PAY",
  "CARD_TXN",
  "DEVICE_CHANGE",
  "LOGIN",
  "MFS_CASHOUT",
  "PASSWORD_RESET",
  "REMITTANCE_IN",
  "SALARY_CREDIT",
  "SIM_SWAP",
  "TRANSFER",
]);

export const MONEY_IN_TYPES = new Set<EventType>(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const MONEY_OUT_TYPES = new Set<EventType>(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"]);
export const MONEY_TYPES = new Set<EventType>([
  "SALARY_CREDIT",
  "REMITTANCE_IN",
  "TRANSFER",
  "MFS_CASHOUT",
  "CARD_TXN",
  "BILL_PAY",
]);

export const VALID_RAILS = new Set(["NPSB", "BEFTN", "RTGS", "INTERNAL"]);
export const VALID_SEGMENTS = new Set(["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL"]);
export const VALID_AGE_BANDS = new Set(["18-25", "26-35", "36-45", "46-59", "60+"]);
export const VALID_ENTRY_MODES = new Set(["ONLINE", "POS"]);
export const VALID_VERDICTS = new Set(["FRAUD", "LEGIT"]);
export const VALID_DECISIONS = new Set(["APPROVE", "HOLD", "DECLINE"]);
export const VALID_RULE_REASONS = new Set([
  "ACCOUNT_TAKEOVER",
  "MULE_ACTIVITY",
  "SOCIAL_ENGINEERING_SCAM",
  "CARD_TESTING",
  "DORMANT_REACTIVATION",
  "NONE",
]);
export const VALID_OPERATORS = new Set<Operator>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains_any",
  "is_missing",
]);

export const EVENT_FIELD_KEYWORDS = new Set<string>([
  "event.type",
  "event.amount",
  "event.account_id",
  "event.customer.id",
  "event.customer.segment",
  "event.customer.age_band",
  "event.customer.account_age_days",
  "event.customer.last_active_days",
  "event.customer.avg_monthly_out",
  "event.customer.home_geo",
  "event.geo",
  "event.device_id",
  "event.rail",
  "event.memo",
  "event.counterparty.account_id",
  "event.counterparty.bank",
  "event.counterparty.name",
  "event.counterparty.first_seen",
  "event.agent_id",
  "event.card_id",
  "event.merchant.id",
  "event.merchant.category",
  "event.merchant.country",
  "event.entry_mode",
  "event.biller_category",
  "event.source",
  "event.source_country",
  "event.success",
  "event.old_device_id",
  "event.new_device_id",
  "event.method",
  "event.beneficiary.account_id",
  "event.beneficiary.bank",
  "event.beneficiary.name",
  "event.ref_seq",
  "event.verdict",
]);

export const BUILTIN_FACT_KEYWORDS = new Set<string>([
  "account.balance",
  "txn.hour",
  "txn.geo_is_home",
  "txn.amount_pct_of_monthly_avg",
  "counterparty.is_new",
  "counterparty.first_seen_days",
  "counterparty.confirmed_fraud",
  "counterparty.mins_since_beneficiary_add",
]);

export type FeatureKeyKind =
  | "account_id"
  | "customer_id"
  | "card_id"
  | "device_id"
  | "counterparty_account_id";

export type FeatureAgg =
  | "count"
  | "sum"
  | "max"
  | "count_distinct"
  | "last_value"
  | "mins_since";

export type FeatureFilter =
  | "amount_gte_10000"
  | "amount_lte_100"
  | "success_false"
  | "success_true"
  | "counterparty_first_seen_missing";

export type FeatureValueField =
  | "amount"
  | "agent_id"
  | "account_id"
  | "customer_id"
  | "device_id"
  | "memo"
  | "method"
  | "new_device_id";

export interface FeatureDef {
  name: string;
  agg: FeatureAgg;
  types: EventType[];
  key: FeatureKeyKind;
  field?: FeatureValueField;
  filter?: FeatureFilter;
  windowMin?: number;
  includeCurrent: boolean;
  defaultIfNone: 0 | null;
}

const OUTGOING_TYPES: EventType[] = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];

const FEATURE_LIST: FeatureDef[] = [
  {
    name: "f.agents_90m",
    agg: "count_distinct",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    field: "agent_id",
    windowMin: 90,
    includeCurrent: true,
    defaultIfNone: 0,
  },
  {
    name: "f.bills_20m",
    agg: "count",
    types: ["BILL_PAY"],
    key: "account_id",
    windowMin: 20,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.card_30m",
    agg: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 30,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.card_cnt_5m",
    agg: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 5,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.card_count_10m",
    agg: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 10,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.card_max_120m",
    agg: "max",
    types: ["CARD_TXN"],
    key: "card_id",
    field: "amount",
    windowMin: 120,
    includeCurrent: true,
    defaultIfNone: null,
  },
  {
    name: "f.card_max_30m",
    agg: "max",
    types: ["CARD_TXN"],
    key: "card_id",
    field: "amount",
    windowMin: 30,
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.card_txn_15m",
    agg: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    windowMin: 15,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.cash_count_60m",
    agg: "count",
    types: ["MFS_CASHOUT"],
    key: "customer_id",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.cash_max_45m",
    agg: "max",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    field: "amount",
    windowMin: 45,
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.cashouts_10m",
    agg: "count",
    types: ["MFS_CASHOUT"],
    key: "account_id",
    windowMin: 10,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.cp_senders_30m",
    agg: "count_distinct",
    types: ["TRANSFER"],
    key: "counterparty_account_id",
    field: "account_id",
    windowMin: 30,
    includeCurrent: true,
    defaultIfNone: 0,
  },
  {
    name: "f.cust_amt_60m",
    agg: "sum",
    types: ["TRANSFER", "LOGIN"],
    key: "customer_id",
    field: "amount",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.dev_big_60m",
    agg: "count",
    types: ["TRANSFER", "MFS_CASHOUT"],
    key: "device_id",
    filter: "amount_gte_10000",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.dev_fail_30m",
    agg: "count",
    types: ["LOGIN"],
    key: "device_id",
    filter: "success_false",
    windowMin: 30,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.dev_people_60m",
    agg: "count_distinct",
    types: ["LOGIN", "TRANSFER"],
    key: "device_id",
    field: "customer_id",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.devices_60m",
    agg: "count_distinct",
    types: ["LOGIN"],
    key: "customer_id",
    field: "device_id",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.failed_25m",
    agg: "count",
    types: ["LOGIN"],
    key: "customer_id",
    filter: "success_false",
    windowMin: 25,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  ...[20, 30, 45, 60].map(
    (n): FeatureDef => ({
      name: `f.failed_logins_${n}m`,
      agg: "count",
      types: ["LOGIN"],
      key: "customer_id",
      filter: "success_false",
      windowMin: n,
      includeCurrent: false,
      defaultIfNone: 0,
    }),
  ),
  {
    name: "f.last_memo",
    agg: "last_value",
    types: ["TRANSFER"],
    key: "account_id",
    field: "memo",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.last_out_memo",
    agg: "last_value",
    types: ["TRANSFER", "MFS_CASHOUT"],
    key: "account_id",
    field: "memo",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.last_reset_method",
    agg: "last_value",
    types: ["PASSWORD_RESET"],
    key: "customer_id",
    field: "method",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_device_change",
    agg: "mins_since",
    types: ["DEVICE_CHANGE"],
    key: "customer_id",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_fail",
    agg: "mins_since",
    types: ["LOGIN"],
    key: "customer_id",
    filter: "success_false",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_login",
    agg: "mins_since",
    types: ["LOGIN"],
    key: "customer_id",
    filter: "success_true",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_out",
    agg: "mins_since",
    types: OUTGOING_TYPES,
    key: "account_id",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_reset",
    agg: "mins_since",
    types: ["PASSWORD_RESET"],
    key: "customer_id",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.mins_since_sim_swap",
    agg: "mins_since",
    types: ["SIM_SWAP"],
    key: "customer_id",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.new_device",
    agg: "last_value",
    types: ["DEVICE_CHANGE"],
    key: "customer_id",
    field: "new_device_id",
    includeCurrent: false,
    defaultIfNone: null,
  },
  {
    name: "f.out_cnt_60m",
    agg: "count",
    types: OUTGOING_TYPES,
    key: "account_id",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  ...[10, 15, 20, 25, 30].map(
    (n): FeatureDef => ({
      name: `f.out_count_${n}m`,
      agg: "count",
      types: OUTGOING_TYPES,
      key: "account_id",
      windowMin: n,
      includeCurrent: false,
      defaultIfNone: 0,
    }),
  ),
  {
    name: "f.out_new_sum_90m",
    agg: "sum",
    types: ["TRANSFER"],
    key: "account_id",
    field: "amount",
    filter: "counterparty_first_seen_missing",
    windowMin: 90,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.out_sum_30m_inc",
    agg: "sum",
    types: OUTGOING_TYPES,
    key: "account_id",
    field: "amount",
    windowMin: 30,
    includeCurrent: true,
    defaultIfNone: 0,
  },
  ...[15, 30, 60, 90].map(
    (n): FeatureDef => ({
      name: `f.out_sum_${n}m`,
      agg: "sum",
      types: OUTGOING_TYPES,
      key: "account_id",
      field: "amount",
      windowMin: n,
      includeCurrent: false,
      defaultIfNone: 0,
    }),
  ),
  {
    name: "f.payers_60m",
    agg: "count_distinct",
    types: ["TRANSFER"],
    key: "counterparty_account_id",
    field: "account_id",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.senders_15m",
    agg: "count_distinct",
    types: ["TRANSFER"],
    key: "counterparty_account_id",
    field: "account_id",
    windowMin: 15,
    includeCurrent: true,
    defaultIfNone: 0,
  },
  {
    name: "f.senders_to_cp_60m",
    agg: "count_distinct",
    types: ["TRANSFER"],
    key: "counterparty_account_id",
    field: "account_id",
    windowMin: 60,
    includeCurrent: true,
    defaultIfNone: 0,
  },
  {
    name: "f.small_card_10m",
    agg: "count",
    types: ["CARD_TXN"],
    key: "card_id",
    filter: "amount_lte_100",
    windowMin: 10,
    includeCurrent: false,
    defaultIfNone: 0,
  },
  {
    name: "f.tr_max_60m",
    agg: "max",
    types: ["TRANSFER"],
    key: "account_id",
    field: "amount",
    windowMin: 60,
    includeCurrent: false,
    defaultIfNone: null,
  },
];

export const FEATURE_DEFS: Map<string, FeatureDef> = new Map(
  FEATURE_LIST.map((def) => [def.name, def]),
);

export const ALL_GRADED_FACT_KEYWORDS = new Set<string>([
  ...BUILTIN_FACT_KEYWORDS,
  ...FEATURE_DEFS.keys(),
]);

export const ALL_KNOWN_KEYWORDS = new Set<string>([
  ...EVENT_FIELD_KEYWORDS,
  ...BUILTIN_FACT_KEYWORDS,
  ...FEATURE_DEFS.keys(),
]);
