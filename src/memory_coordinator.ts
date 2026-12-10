import { canonicalJson } from "./canonical.js";
import { compileRuleset, type RuleCacheAdapter, type SingleRuleCompilerFn } from "./compiler.js";
import { ACK_RESPONSE, applyEventToSession, createInitialSessionState } from "./engine.js";
import { MONEY_TYPES } from "./keywords.js";
import type {
  BaseEvent,
  CompiledRuleset,
  DecideResponse,
  ErrorResponse,
  RawRuleset,
  SessionConfig,
  SessionState,
} from "./types.js";
import { validateEventPayload } from "./validator.js";

export interface CoordinatorResult {
  status: number;
  body: DecideResponse | ErrorResponse;
}

interface StoredEventResult {
  payloadCanonical: string;
  status: number;
  body: DecideResponse | ErrorResponse;
}

interface QueuedInboxEvent {
  seq: number;
  payloadCanonical: string;
  event: BaseEvent;
  compiledRuleset: CompiledRuleset | null;
  compileFailed: boolean;
  arrivedAtMs: number;
}

interface Waiter {
  payloadCanonical: string;
  resolve: (res: CoordinatorResult) => void;
}

interface LiveSession {
  sessionId: string;
  nextSeq: number;
  state: SessionState;
  results: Map<number, StoredEventResult>;
  inbox: Map<number, QueuedInboxEvent>;
  compiling: Map<number, { payloadCanonical: string }>;
  waiters: Map<number, Waiter[]>;
  gapTimer: ReturnType<typeof setTimeout> | null;
}

export interface MemoryCoordinatorOptions {
  ruleCache?: RuleCacheAdapter;
  compileOne?: SingleRuleCompilerFn;
  maxCompileBudgetMs?: number;
}

export class MemoryNightWatchCoordinator {
  private sessions = new Map<string, LiveSession>();
  private pendingStarts = new Map<
    string,
    { payloadCanonical: string; promise: Promise<CoordinatorResult> }
  >();
  private ruleCache?: RuleCacheAdapter;
  private compileOne?: SingleRuleCompilerFn;
  private maxCompileBudgetMs: number;

  constructor(options?: MemoryCoordinatorOptions) {
    this.ruleCache = options?.ruleCache;
    this.compileOne = options?.compileOne;
    this.maxCompileBudgetMs = options?.maxCompileBudgetMs ?? 6200;
  }

  public shutdown(): void {
    for (const s of this.sessions.values()) {
      if (s.gapTimer) {
        clearTimeout(s.gapTimer);
        s.gapTimer = null;
      }
    }
  }

  private resolveWaiters(
    session: LiveSession,
    seq: number,
    stored: StoredEventResult,
  ): void {
    const list = session.waiters.get(seq);
    if (!list) return;
    session.waiters.delete(seq);
    for (const w of list) {
      if (w.payloadCanonical !== stored.payloadCanonical) {
        w.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
      } else {
        w.resolve({ status: stored.status, body: stored.body });
      }
    }
  }

  private resolveStaleWaiters(session: LiveSession, seq: number): void {
    const list = session.waiters.get(seq);
    if (!list) return;
    session.waiters.delete(seq);
    for (const w of list) {
      w.resolve({ status: 409, body: { error: "STALE_SEQ" } });
    }
  }

  private drain(session: LiveSession): void {
    if (session.gapTimer) {
      clearTimeout(session.gapTimer);
      session.gapTimer = null;
    }

    // Drop any inbox rows that fell behind nextSeq
    for (const seq of [...session.inbox.keys()]) {
      if (seq < session.nextSeq) {
        session.inbox.delete(seq);
        this.resolveStaleWaiters(session, seq);
      }
    }

    while (session.inbox.size > 0) {
      const next = session.nextSeq;
      const item = session.inbox.get(next);

      if (item) {
        const res = applyEventToSession(
          session.state,
          item.event,
          item.compiledRuleset,
          item.compileFailed,
        );
        const stored: StoredEventResult = {
          payloadCanonical: item.payloadCanonical,
          status: res.httpStatus,
          body: res.body,
        };
        session.results.set(next, stored);
        session.inbox.delete(next);
        session.state.last_progress_ms = Date.now();
        session.nextSeq++;
        this.resolveWaiters(session, next, stored);
        continue;
      }

      // If nextSeq is currently compiling a RULES_UPDATE, it HAS arrived; pause gap timeout until compile finishes.
      if (session.compiling.has(next)) {
        break;
      }

      // nextSeq is genuinely missing while higher seq(s) are queued in inbox
      const now = Date.now();
      let earliestWaiter = now;
      for (const [s, row] of session.inbox.entries()) {
        if (s > next && row.arrivedAtMs < earliestWaiter) {
          earliestWaiter = row.arrivedAtMs;
        }
      }

      const waitStartMs = Math.max(session.state.last_progress_ms, earliestWaiter);
      const deadline = waitStartMs + session.state.config.gap_timeout_ms;

      if (now >= deadline) {
        // Give up on missing nextSeq (never stored in results -> late copy gets 409 STALE_SEQ)
        session.nextSeq++;
        continue;
      }

      const delayMs = Math.max(1, deadline - now);
      session.gapTimer = setTimeout(() => {
        session.gapTimer = null;
        this.drain(session);
      }, delayMs);
      break;
    }
  }

  public async handleDecide(rawBodyText: string): Promise<CoordinatorResult> {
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

    // 1. SESSION_START
    if (event.type === "SESSION_START") {
      const existingSession = this.sessions.get(sessionId);
      if (existingSession) {
        const stored = existingSession.results.get(seq);
        if (stored) {
          if (stored.payloadCanonical !== payloadCanonical) {
            return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
          }
          return { status: stored.status, body: stored.body };
        }
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }

      const pending = this.pendingStarts.get(sessionId);
      if (pending) {
        if (pending.payloadCanonical !== payloadCanonical) {
          return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
        }
        return pending.promise;
      }

      const config = event.config as SessionConfig;
      const startPromise = (async (): Promise<CoordinatorResult> => {
        let compiledRuleset: CompiledRuleset;
        let compileFailed = false;

        try {
          compiledRuleset = await compileRuleset(config.rules, {
            cache: this.ruleCache,
            compileOne: this.compileOne,
            budgetMs: this.maxCompileBudgetMs,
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

        const initialState = createInitialSessionState(sessionId, config, compiledRuleset);
        initialState.last_progress_ms = Date.now();

        const status = compileFailed ? 422 : 200;
        const body: DecideResponse | ErrorResponse = compileFailed
          ? { error: "COMPILATION_FAILED" }
          : ACK_RESPONSE;

        const results = new Map<number, StoredEventResult>();
        results.set(seq, { payloadCanonical, status, body });

        this.sessions.set(sessionId, {
          sessionId,
          nextSeq: seq + 1,
          state: initialState,
          results,
          inbox: new Map(),
          compiling: new Map(),
          waiters: new Map(),
          gapTimer: null,
        });

        return { status, body };
      })();

      this.pendingStarts.set(sessionId, { payloadCanonical, promise: startPromise });
      try {
        return await startPromise;
      } finally {
        this.pendingStarts.delete(sessionId);
      }
    }

    // 2. Non-SESSION_START: verify session exists
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { status: 400, body: { error: "UNKNOWN_SESSION" } };
    }

    // 3. Account validation (400 errors do NOT mutate state or consume seq)
    if (MONEY_TYPES.has(event.type)) {
      const accountId = event.account_id as string;
      if (!(accountId in session.state.accounts)) {
        return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
      }
      if (event.type === "TRANSFER" && event.rail === "INTERNAL") {
        const cp = event.counterparty as { account_id: string };
        if (!(cp.account_id in session.state.accounts)) {
          return { status: 400, body: { error: "UNKNOWN_ACCOUNT" } };
        }
      }
    }

    // 4. Idempotency check (already processed)
    const alreadyDone = session.results.get(seq);
    if (alreadyDone) {
      if (alreadyDone.payloadCanonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: alreadyDone.status, body: alreadyDone.body };
    }

    // 5. Stale seq check (given up / skipped)
    if (seq < session.nextSeq) {
      return { status: 409, body: { error: "STALE_SEQ" } };
    }

    // 6. Concurrent duplicate check (in compiling or inbox)
    const inCompiling = session.compiling.get(seq);
    if (inCompiling) {
      if (inCompiling.payloadCanonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return this.awaitSeqResult(session, seq, payloadCanonical);
    }

    const inInbox = session.inbox.get(seq);
    if (inInbox) {
      if (inInbox.payloadCanonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      const p = this.awaitSeqResult(session, seq, payloadCanonical);
      this.drain(session);
      return p;
    }

    // 7. Compile RULES_UPDATE asynchronously while marking seq as actively compiling (prevents false gap skip!)
    let compiledRuleset: CompiledRuleset | null = null;
    let compileFailed = false;
    const arrivedAtMs = Date.now();

    if (event.type === "RULES_UPDATE") {
      session.compiling.set(seq, { payloadCanonical });
      try {
        compiledRuleset = await compileRuleset(event.rules as RawRuleset, {
          cache: this.ruleCache,
          compileOne: this.compileOne,
          budgetMs: this.maxCompileBudgetMs,
        });
      } catch (err) {
        console.error(`RULES_UPDATE compile failed for ${sessionId} seq ${seq}:`, err);
        compileFailed = true;
      } finally {
        session.compiling.delete(seq);
      }

      // Re-check in case something strange happened while compiling
      const postDone = session.results.get(seq);
      if (postDone) {
        if (postDone.payloadCanonical !== payloadCanonical) {
          return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
        }
        return { status: postDone.status, body: postDone.body };
      }
      if (seq < session.nextSeq) {
        this.resolveStaleWaiters(session, seq);
        return { status: 409, body: { error: "STALE_SEQ" } };
      }
    }

    // 8. Enqueue into inbox, attach waiter, and immediately drain!
    session.inbox.set(seq, {
      seq,
      payloadCanonical,
      event,
      compiledRuleset,
      compileFailed,
      arrivedAtMs,
    });

    const waitPromise = this.awaitSeqResult(session, seq, payloadCanonical);
    this.drain(session);
    return waitPromise;
  }

  private awaitSeqResult(
    session: LiveSession,
    seq: number,
    payloadCanonical: string,
  ): Promise<CoordinatorResult> {
    const done = session.results.get(seq);
    if (done) {
      if (done.payloadCanonical !== payloadCanonical) {
        return Promise.resolve({ status: 409, body: { error: "PAYLOAD_MISMATCH" } });
      }
      return Promise.resolve({ status: done.status, body: done.body });
    }
    return new Promise<CoordinatorResult>((resolve) => {
      let list = session.waiters.get(seq);
      if (!list) {
        list = [];
        session.waiters.set(seq, list);
      }
      list.push({ payloadCanonical, resolve });
    });
  }
}
