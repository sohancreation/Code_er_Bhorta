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
   - Compiles all enabled rules in a ruleset **in parallel** outside database locks using **Netlify AI Gateway** with multi-provider automatic fallback (`openai:gpt-5.4-mini` → `anthropic:claude-haiku-5-5` → `openai:gpt-4.1-mini` → `gemini:gemini-3.8-flash` with thinking disabled).
   - Two-layer rule cache (in-memory + PostgreSQL `rule_cache` table keyed by SHA-256 of rule text) eliminates redundant LLM calls.
   - Strict AST schema validation + deterministic outcome cross-checking against the desk's fixed outcome phrases (`approve`/`hold`/`decline`, fraud families, `freeze the account`, `don't check any further rules` vs `keep checking the rest`).
   - Unknown/undefined concepts or time windows are never approximated — they evaluate as missing facts and are excluded from `facts`.

3. **Exact Feature & Rule Evaluation Engine ([src/features.ts](src/features.ts), [src/evaluator.ts](src/evaluator.ts), [src/engine.ts](src/engine.ts))**
   - Computes all **8 built-in facts** (using `BigInt` floor arithmetic for >32-bit safety and Dhaka calendar dates) and all **49 concrete historical features** (exact inclusive `[t - W, t]` windows, inclusive vs. exclusive current-event semantics, key-presence checks, and strict type-sensitive `count_distinct`).
   - Enforces strict JSON operator typing (`eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any` with Unicode NFC + lower-casing for Bangla/Banglish/English, `is_missing`), priority & code-point `id` ordering, `stop` short-circuiting, and complete reporting of all enabled rules' built-in facts and features in `response.facts`.
   - Implements the full 7-step Bank Mechanics pipeline: incoming credits (even into frozen accounts), freeze gate, insufficient-funds check, rule evaluation, Dhaka-hour analyst hold capacity (`HOLD_CAPACITY_EXCEEDED`), permanent freeze actions, immediate/held `INTERNAL` transfer credits, and `ANALYST_VERDICT` hold resolution + `counterparty.confirmed_fraud` propagation.

4. **Concurrency, Out-of-Order & Idempotency Coordinator ([src/store.ts](src/store.ts), [src/coordinator.ts](src/coordinator.ts))**
   - Uses **Netlify Database (PostgreSQL)** with per-session transactional advisory locks (`pg_advisory_xact_lock(hashtext(session_id))`) and a **cooperative inbox draining** pattern:
     - Concurrent rush-hour events (30+ simultaneous requests) insert lock-free into `event_inbox`, and a single lock holder drains all contiguous ready `seq`s in memory in one ACID transaction.
     - Out-of-order events wait up to `config.gap_timeout_ms` using PostgreSQL's unified `clock_timestamp()` (eliminating cross-container clock skew). Missing slots time out cleanly, and late copies receive `409 STALE_SEQ`.
     - Every processed `seq` is stored with its canonical JSON payload in `event_results` for exact idempotent replay (including after `RULES_UPDATE` or `422 COMPILATION_FAILED`) and `409 PAYLOAD_MISMATCH` detection.
   - Complete session isolation per `session_id` allows multiple nights to run concurrently with zero cross-contamination.

---

## Tech Stack

- **Runtime & Language:** Node.js 24, TypeScript (strict ESM)
- **Compute:** Netlify Functions (`.mts`, esbuild bundler)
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
Covers exact Night 0 replay (including out-of-order wave `[4, 3]`), all 49 features & 8 built-in facts, 30-request concurrent rush hour, dropped events & `STALE_SEQ`, idempotency, validation, hold capacity, freeze, internal transfers, analyst verdicts, and `422 COMPILATION_FAILED`:
```bash
npm test
```

### Run Live End-to-End Verification Against a Deployed URL
```bash
npx tsx scripts/verify_live.ts https://code-er-bhorta-nightwatch.netlify.app
npx tsx scripts/benchmark_compiler.ts https://code-er-bhorta-nightwatch.netlify.app
```

---

## Credits & Disclosures

### Open-Source Libraries, SDKs & Services
- [`@netlify/functions`](https://www.npmjs.com/package/@netlify/functions) — Netlify Functions runtime & types
- [`@netlify/database`](https://www.npmjs.com/package/@netlify/database) — Netlify managed PostgreSQL client & migrations
- [`openai`](https://www.npmjs.com/package/openai) — Official OpenAI Node.js SDK (via Netlify AI Gateway)
- [`@anthropic-ai/sdk`](https://www.npmjs.com/package/@anthropic-ai/sdk) — Official Anthropic Node.js SDK (via Netlify AI Gateway)
- [`@google/genai`](https://www.npmjs.com/package/@google/genai) — Official Google GenAI SDK (via Netlify AI Gateway)
- [`typescript`](https://www.npmjs.com/package/typescript), [`vitest`](https://www.npmjs.com/package/vitest), [`tsx`](https://www.npmjs.com/package/tsx) — Type checking, test runner, and TypeScript execution

### AI Models Used at Runtime (via Netlify AI Gateway)
- `gpt-5.4-mini` (primary rule compiler)
- `claude-haiku-5-5`, `gpt-4.1-mini`, `gemini-3.8-flash` (automatic fallbacks)

### AI Coding Assistants Disclosure
- **Google Antigravity (Gemini)** was used as an AI coding assistant during the round for architecture design, implementation, testing, debugging, and documentation. Every team member has reviewed and understands all submitted code.
