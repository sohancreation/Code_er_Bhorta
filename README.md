# Night Watch — Byte City Bank Real-Time Fraud Rule Engine

**Team:** Code er Bhorta (`sohancreation/Code_er_Bhorta`)  
**Event:** Byte City AI Hackathon · RUET CSE Fest 2K27 — Mission 01 (Online Preliminary)  
**Live Base URL:** `https://code-er-bhorta-nightwatch.netlify.app`

---

## Overview

This service implements **Night Watch**, Byte City Bank's real-time fraud decision engine, exposing:

- `GET /health` — returns HTTP `200` with `{"status":"ok"}` (and pre-warms the PostgreSQL connection pool).
- `POST /decide` — synchronously validates, sequences, evaluates, and records every event in a simulated banking night (`session_id`), returning the exact decision, reason codes, matched rules, freeze actions, post-event balance, computed facts, and explanation.

---

## Architecture

1. **Strict Validation Layer ([src/validator.ts](src/validator.ts))**
   - Validates JSON structure, envelope fields (`session_id`, `seq`, `type`, `ts`, `received_at`), strict `YYYY-MM-DDTHH:MM:SS+06:00` calendar timestamps, all 15 event types, enums, positive integer amounts, and nullable `counterparty.first_seen` / optional `memo`.
   - Ignores unlisted extra fields per spec.
   - Invalid (`400`) requests mutate no state, are never stored, and do not consume their `seq`.

2. **Hybrid Natural-Language Rule Compiler ([src/compiler.ts](src/compiler.ts))**
   - Translates spoken English rules from `SESSION_START` and `RULES_UPDATE` into strict JSON condition ASTs (`all`, `any`, `not`, and leaf comparisons) mapped strictly to the official 91-keyword table ([src/keywords.ts](src/keywords.ts)).
   - Compiles all enabled rules in a ruleset **in parallel** outside database locks using **Netlify AI Gateway** with multi-provider automatic fallback (`openai:gpt-4.1` → `anthropic:claude-sonnet-5-5` → `anthropic:claude-haiku-5-5` → `gemini:gemini-3.8-flash` with thinking disabled).
   - Two-layer rule cache (in-memory + PostgreSQL `rule_cache` table keyed by SHA-256 of rule text) eliminates redundant LLM calls.
   - Strict AST schema validation + deterministic outcome cross-checking against the desk's fixed outcome phrases (`approve`/`hold`/`decline`, fraud families, `freeze the account`, `don't check any further rules` vs `keep checking the rest`).
   - Unknown/undefined concepts or time windows are never approximated — they evaluate as missing facts and are excluded from `facts`.

3. **Exact Feature & Rule Evaluation Engine ([src/features.ts](src/features.ts), [src/evaluator.ts](src/evaluator.ts), [src/engine.ts](src/engine.ts))**
   - Computes all **8 built-in facts** (using `BigInt` floor arithmetic for >32-bit safety and Dhaka calendar dates) and all **49 concrete historical features** (exact inclusive `[t - W, t]` windows, inclusive vs. exclusive current-event semantics, key-presence checks, and strict type-sensitive `count_distinct`).
   - Enforces strict JSON operator typing (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any` with Unicode NFC + lower-casing for Bangla/Banglish/English, `is_missing`), priority & code-point `id` ordering, `stop` short-circuiting, and complete reporting of all enabled rules' built-in facts and features in `response.facts`.
   - Implements the full 7-step Bank Mechanics pipeline: incoming credits (even into frozen accounts), freeze gate, insufficient-funds check, rule evaluation, Dhaka-hour analyst hold capacity (`HOLD_CAPACITY_EXCEEDED`), permanent freeze actions, immediate/held `INTERNAL` transfer credits, and `ANALYST_VERDICT` hold resolution + `counterparty.confirmed_fraud` propagation.

4. **Hybrid Edge + Serverless Concurrency, Out-of-Order & Idempotency Coordinator ([netlify/edge-functions/decide.ts](netlify/edge-functions/decide.ts), [netlify/functions/decide.mts](netlify/functions/decide.mts), [src/store.ts](src/store.ts), [src/coordinator.ts](src/coordinator.ts))**
   - **Hybrid Edge + Node 24 routing:** `POST /decide` is served at the network edge by a Deno-based **Netlify Edge Function** (0 ms cold start, high simultaneous concurrency for 30+ request rush hours). Only `SESSION_START` and `RULES_UPDATE` events (which invoke AI Gateway SDKs to compile spoken rules) pass through `context.next()` to the Node 24 **Netlify Function**. Both runtimes share the same ACID PostgreSQL database.
   - **Cooperative inbox draining in PostgreSQL:** Uses single-CTE stateless HTTP `db.sql` precheck and lock-free `event_inbox` insertion, per-session transactional locks (`pg_advisory_xact_lock` on session creation and `SELECT ... FROM sessions FOR UPDATE` during draining), combined CTE batch writes, and a 0 ms in-isolate `LocalResultBus` wakeup so only the active `next_seq` waiter drains all contiguous queued events in one ACID transaction.
   - **Progress-based gap timeout, single-leader drain & compile guard:** Out-of-order events wait up to `config.gap_timeout_ms` using PostgreSQL's unified `clock_timestamp()` (zero cross-container clock skew). Single-leader `min_inbox_seq` gap-drain election prevents trailing rush-hour waiters from stampeding database locks; actively compiling `RULES_UPDATE` events register in `event_inbox` before LLM invocation so they are never skipped prematurely; truly missing slots expire cleanly and late copies receive `409 STALE_SEQ`.
   - **Exact idempotency & isolation:** Every processed `seq` is stored with its canonical JSON payload in `event_results` for exact idempotent replay (including after `RULES_UPDATE` or `422 COMPILATION_FAILED`) and `409 PAYLOAD_MISMATCH` detection. All state is strictly isolated per `session_id`.

---

## Tech Stack

- **Runtime & Language:** Node.js 24, TypeScript (strict ESM)
- **Compute:** Hybrid Netlify Edge Functions (Deno) + Netlify Functions (Node.js 24, esbuild bundler)
- **Database:** Netlify Database (managed PostgreSQL via `@netlify/database` + SQL migrations in `netlify/database/migrations/`)
- **AI Inference:** Netlify AI Gateway (OpenAI, Anthropic, Google Gemini official SDKs)
- **Testing:** Vitest, `tsx`

---

## Setup & Local Development

### Prerequisites
- Node.js 24+
- npm

### Install & Typecheck
```bash
npm install
npm run typecheck
```

### Run Automated Unit & Integration Tests
Covers all 49 features & 8 built-in facts, 30-request concurrent rush hour, dropped events & `STALE_SEQ`, idempotency, validation, hold capacity, freeze, internal transfers, analyst verdicts, type mismatches, >32-bit integers, and `422 COMPILATION_FAILED` (pass `NIGHT_0_PATH` to also replay the official practice night):
```bash
npm test
# Optional: replay the practice night file if present locally
NIGHT_0_PATH=/path/to/Night_Watch_Night_0.json npm test
```

### Run Locally with Netlify Dev
```bash
npx netlify dev
# Service listens locally with GET /health and POST /decide
```

### Run Live End-to-End Verification Against a Deployed URL
```bash
# Include the Night 0 practice JSON path as the 2nd arg to replay Night 0 live through the real AI compiler
npx tsx scripts/verify_live.ts https://code-er-bhorta-nightwatch.netlify.app /path/to/Night_Watch_Night_0.json
npx tsx scripts/benchmark_compiler.ts https://code-er-bhorta-nightwatch.netlify.app
npx tsx scripts/benchmark_all_keywords.ts https://code-er-bhorta-nightwatch.netlify.app
npx tsx scripts/stress_multinight.ts https://code-er-bhorta-nightwatch.netlify.app
```

---

## Credits & Disclosures

### Open-Source Libraries, Frameworks, SDKs & Services
- **Runtime & Hosting:** [Node.js](https://nodejs.org/) 24, [Deno](https://deno.com/) (via Netlify Edge Functions), [Netlify Functions & Edge Functions](https://www.netlify.com/), [Netlify Database](https://docs.netlify.com/build/data-and-storage/netlify-database/) (managed PostgreSQL / Neon), [Netlify AI Gateway](https://docs.netlify.com/build/ai-gateway/overview/)
- [`@netlify/functions`](https://www.npmjs.com/package/@netlify/functions) — Netlify Functions runtime & types
- [`@netlify/database`](https://www.npmjs.com/package/@netlify/database) — Netlify managed PostgreSQL client & migrations
- [`openai`](https://www.npmjs.com/package/openai) — Official OpenAI Node.js SDK (via Netlify AI Gateway)
- [`@anthropic-ai/sdk`](https://www.npmjs.com/package/@anthropic-ai/sdk) — Official Anthropic Node.js SDK (via Netlify AI Gateway)
- [`@google/genai`](https://www.npmjs.com/package/@google/genai) — Official Google GenAI SDK (via Netlify AI Gateway)
- [`typescript`](https://www.npmjs.com/package/typescript), [`@types/node`](https://www.npmjs.com/package/@types/node), [`vitest`](https://www.npmjs.com/package/vitest), [`tsx`](https://www.npmjs.com/package/tsx) — Type checking, Node type definitions, test runner, and TypeScript execution

### AI Models Used at Runtime (via Netlify AI Gateway)
- `gpt-4.1` (primary rule compiler)
- `claude-sonnet-5-5`, `claude-haiku-5-5`, `gemini-3.8-flash` (automatic fallbacks)

### AI Coding Assistants Disclosure
- **Google Antigravity (Gemini)** was used as an AI coding assistant during the round for architecture design, implementation, testing, debugging, and documentation. Every team member has reviewed and understands all submitted code.
