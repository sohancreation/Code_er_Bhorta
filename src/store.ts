import { getDatabase } from "@netlify/database";
import { ACK_RESPONSE, applyEventToSession, createInitialSessionState } from "./engine.ts";
import type {
  BaseEvent,
  CompiledRuleset,
  Condition,
  DecideResponse,
  Decision,
  ErrorResponse,
  RuleReason,
  SessionConfig,
  SessionState,
} from "./types.ts";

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
  setMany(
    entries: Array<{ hash: string; text: string; compiled: CompiledRuleBody; model: string }>,
  ): Promise<void>;
}

export interface StoredResult {
  session_id: string;
  seq: number;
  payload_canonical: string;
  http_status: number;
  response_json: DecideResponse | ErrorResponse;
}

export interface InboxItem {
  session_id: string;
  seq: number;
  payload_canonical: string;
  event_json: BaseEvent;
  compiled_rules_json: CompiledRuleset | null;
  compile_failed: boolean;
  arrived_at_ms: number;
}

export interface SessionMeta {
  session_id: string;
  next_seq: number;
  account_ids: string[];
  gap_timeout_ms: number;
}

export interface DrainOutcome {
  acquiredLock: boolean;
  myResult: StoredResult | null;
  isStale: boolean;
  nextGapDeadlineMs: number | null;
}

export interface PrecheckInfo {
  result: StoredResult | null;
  session: SessionMeta | null;
}

export interface PollStatus {
  result: StoredResult | null;
  next_seq: number | null;
}

export interface SessionStore {
  ruleCache: RuleCacheAdapter;
  getResult(sessionId: string, seq: number): Promise<StoredResult | null>;
  getPrecheck(sessionId: string, seq: number): Promise<PrecheckInfo>;
  pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus>;
  getSessionMeta(sessionId: string): Promise<SessionMeta | null>;
  createSession(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    config: SessionConfig,
    compiledRuleset: CompiledRuleset,
    compileFailed: boolean,
  ): Promise<{ status: number; body: DecideResponse | ErrorResponse }>;
  enqueueInbox(item: InboxItem): Promise<{ conflictPayloadMismatch: boolean }>;
  updateInboxCompilation(
    sessionId: string,
    seq: number,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void>;
  tryDrainSession(
    sessionId: string,
    callerSeq: number,
    nowMs: number,
    blockingLock: boolean,
  ): Promise<DrainOutcome>;
}

/**
 * Shared pure drain algorithm executed inside either Postgres transaction or InMemory lock.
 */
function runDrainLogic(
  sessionId: string,
  nextSeqStart: number,
  state: SessionState,
  inboxRows: InboxItem[],
  nowMs: number,
): {
  nextSeq: number;
  changed: boolean;
  newResults: StoredResult[];
  deleteInboxSeqs: number[];
  nextGapDeadlineMs: number | null;
} {
  let nextSeq = nextSeqStart;
  let changed = false;
  const newResults: StoredResult[] = [];
  const deleteInboxSeqs: number[] = [];

  const inboxMap = new Map<number, InboxItem>();
  for (const row of inboxRows) {
    if (row.seq < nextSeq) {
      deleteInboxSeqs.push(row.seq);
      changed = true;
    } else {
      inboxMap.set(row.seq, row);
    }
  }

  let nextGapDeadlineMs: number | null = null;

  while (inboxMap.size > 0) {
    const row = inboxMap.get(nextSeq);
    if (row) {
      // If RULES_UPDATE is still compiling asynchronously, wait for compilation rather than skipping!
      if (
        row.event_json.type === "RULES_UPDATE" &&
        row.compiled_rules_json === null &&
        !row.compile_failed
      ) {
        break;
      }
      const res = applyEventToSession(
        state,
        row.event_json,
        row.compiled_rules_json,
        row.compile_failed,
      );
      newResults.push({
        session_id: sessionId,
        seq: row.seq,
        payload_canonical: row.payload_canonical,
        http_status: res.httpStatus,
        response_json: res.body,
      });
      deleteInboxSeqs.push(row.seq);
      inboxMap.delete(nextSeq);
      state.last_progress_ms = nowMs;
      nextSeq++;
      changed = true;
      continue;
    }

    // nextSeq is missing while higher seq(s) are queued in inboxMap.
    // Find earliest arrival time among queued events above nextSeq.
    let earliestWaiter = nowMs;
    for (const [s, r] of inboxMap.entries()) {
      if (s > nextSeq && r.arrived_at_ms < earliestWaiter) {
        earliestWaiter = r.arrived_at_ms;
      }
    }

    // Progress-based wait start: while earlier events in a rush-hour burst are actively
    // arriving and processing, never prematurely expire trailing seqs; if no progress occurs,
    // all consecutive missing slots expire together after gap_timeout_ms (+ small cold-start grace).
    const waitStartMs = Math.max(state.last_progress_ms ?? 0, earliestWaiter);
    const graceMs = Math.min(400, Math.floor(state.config.gap_timeout_ms * 0.3));
    const deadline = waitStartMs + state.config.gap_timeout_ms + graceMs;

    if (nowMs >= deadline) {
      // Gap timeout expired -> give up on nextSeq (stays absent from event_results -> late copy gets 409 STALE_SEQ)
      nextSeq++;
      changed = true;
      continue;
    }

    nextGapDeadlineMs = deadline;
    break;
  }

  return { nextSeq, changed, newResults, deleteInboxSeqs, nextGapDeadlineMs };
}

interface PgClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  release(): void;
}

interface PgPoolLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
  connect(): Promise<PgClientLike>;
}

/**
 * Postgres-backed store for Netlify Functions using @netlify/database (db.pool + advisory locks).
 */
export class PostgresSessionStore implements SessionStore {
  private pool: PgPoolLike;
  public ruleCache: RuleCacheAdapter;

  constructor(pool?: PgPoolLike) {
    if (pool) {
      this.pool = pool;
    } else {
      const edgeEnv = (
        globalThis as unknown as { Netlify?: { env?: { get(k: string): string | undefined } } }
      ).Netlify?.env;
      const connStr = edgeEnv?.get("NETLIFY_DB_URL");
      this.pool = (
        connStr ? getDatabase({ connectionString: connStr }).pool : getDatabase().pool
      ) as unknown as PgPoolLike;
    }
    this.ruleCache = {
      getMany: async (hashes: string[]) => {
        const out = new Map<string, CompiledRuleBody>();
        if (hashes.length === 0) return out;
        const { rows } = await this.pool.query<{ text_hash: string; compiled_json: CompiledRuleBody }>(
          "SELECT text_hash, compiled_json FROM rule_cache WHERE text_hash = ANY($1::text[])",
          [hashes],
        );
        for (const r of rows) {
          out.set(r.text_hash, r.compiled_json);
        }
        return out;
      },
      setMany: async (entries) => {
        if (entries.length === 0) return;
        const hashes = entries.map((e) => e.hash);
        const texts = entries.map((e) => e.text);
        const compiled = entries.map((e) => JSON.stringify(e.compiled));
        const models = entries.map((e) => e.model);
        await this.pool.query(
          `INSERT INTO rule_cache (text_hash, rule_text, compiled_json, model_used)
           SELECT * FROM unnest($1::text[], $2::text[], $3::jsonb[], $4::text[])
           ON CONFLICT (text_hash) DO NOTHING`,
          [hashes, texts, compiled, models],
        );
      },
    };
  }

  async getResult(sessionId: string, seq: number): Promise<StoredResult | null> {
    const { rows } = await this.pool.query<StoredResult>(
      `SELECT session_id, seq, payload_canonical, http_status, response_json
       FROM event_results WHERE session_id = $1 AND seq = $2`,
      [sessionId, seq],
    );
    return rows[0] ?? null;
  }

  async getPrecheck(sessionId: string, seq: number): Promise<PrecheckInfo> {
    const { rows } = await this.pool.query<{
      s_id: string | null;
      next_seq: number | null;
      account_ids: string[] | null;
      gap_timeout_ms: number | null;
      r_seq: number | null;
      payload_canonical: string | null;
      http_status: number | null;
      response_json: DecideResponse | ErrorResponse | null;
    }>(
      `SELECT
         s.session_id AS s_id,
         s.next_seq AS next_seq,
         s.state_json->'config'->'account_ids' AS account_ids,
         (s.state_json->'config'->>'gap_timeout_ms')::int AS gap_timeout_ms,
         r.seq AS r_seq,
         r.payload_canonical AS payload_canonical,
         r.http_status AS http_status,
         r.response_json AS response_json
       FROM (SELECT $1::text AS sid, $2::int AS qseq) p
       LEFT JOIN sessions s ON s.session_id = p.sid
       LEFT JOIN event_results r ON r.session_id = p.sid AND r.seq = p.qseq`,
      [sessionId, seq],
    );
    const row = rows[0];
    return {
      session:
        row && row.s_id !== null
          ? {
              session_id: row.s_id,
              next_seq: row.next_seq!,
              account_ids: row.account_ids ?? [],
              gap_timeout_ms: row.gap_timeout_ms ?? 1500,
            }
          : null,
      result:
        row && row.r_seq !== null
          ? {
              session_id: sessionId,
              seq: row.r_seq,
              payload_canonical: row.payload_canonical!,
              http_status: row.http_status!,
              response_json: row.response_json!,
            }
          : null,
    };
  }

  async pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus> {
    const { rows } = await this.pool.query<{
      next_seq: number | null;
      r_seq: number | null;
      payload_canonical: string | null;
      http_status: number | null;
      response_json: DecideResponse | ErrorResponse | null;
    }>(
      `SELECT
         s.next_seq AS next_seq,
         r.seq AS r_seq,
         r.payload_canonical AS payload_canonical,
         r.http_status AS http_status,
         r.response_json AS response_json
       FROM (SELECT $1::text AS sid, $2::int AS qseq) p
       LEFT JOIN sessions s ON s.session_id = p.sid
       LEFT JOIN event_results r ON r.session_id = p.sid AND r.seq = p.qseq`,
      [sessionId, seq],
    );
    const row = rows[0];
    return {
      next_seq: row?.next_seq ?? null,
      result:
        row && row.r_seq !== null
          ? {
              session_id: sessionId,
              seq: row.r_seq,
              payload_canonical: row.payload_canonical!,
              http_status: row.http_status!,
              response_json: row.response_json!,
            }
          : null,
    };
  }

  async updateInboxCompilation(
    sessionId: string,
    seq: number,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE event_inbox
       SET compiled_rules_json = $3::jsonb, compile_failed = $4
       WHERE session_id = $1 AND seq = $2`,
      [sessionId, seq, compiledRuleset ? JSON.stringify(compiledRuleset) : null, compileFailed],
    );
  }

  async getSessionMeta(sessionId: string): Promise<SessionMeta | null> {
    const { rows } = await this.pool.query<{
      session_id: string;
      next_seq: number;
      account_ids: string[];
      gap_timeout_ms: number;
    }>(
      `SELECT session_id,
              next_seq,
              state_json->'config'->'account_ids' AS account_ids,
              (state_json->'config'->>'gap_timeout_ms')::int AS gap_timeout_ms
       FROM sessions WHERE session_id = $1`,
      [sessionId],
    );
    return rows[0] ?? null;
  }

  async createSession(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    config: SessionConfig,
    compiledRuleset: CompiledRuleset,
    compileFailed: boolean,
  ): Promise<{ status: number; body: DecideResponse | ErrorResponse }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionId]);

      const existing = await client.query<StoredResult>(
        `SELECT session_id, seq, payload_canonical, http_status, response_json
         FROM event_results WHERE session_id = $1 AND seq = $2`,
        [sessionId, seq],
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        if (existing.rows[0].payload_canonical !== payloadCanonical) {
          return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
        }
        return { status: existing.rows[0].http_status, body: existing.rows[0].response_json };
      }

      const initialState = createInitialSessionState(sessionId, config, compiledRuleset);
      const httpStatus = compileFailed ? 422 : 200;
      const body: DecideResponse | ErrorResponse = compileFailed
        ? { error: "COMPILATION_FAILED" }
        : ACK_RESPONSE;

      await client.query(
        `INSERT INTO sessions (session_id, next_seq, state_json)
         VALUES ($1, $2, $3::jsonb)`,
        [sessionId, seq + 1, JSON.stringify(initialState)],
      );

      await client.query(
        `INSERT INTO event_results (session_id, seq, payload_canonical, http_status, response_json)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [sessionId, seq, payloadCanonical, httpStatus, JSON.stringify(body)],
      );

      await client.query("COMMIT");
      return { status: httpStatus, body };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async enqueueInbox(item: InboxItem): Promise<{ conflictPayloadMismatch: boolean }> {
    const { rowCount } = await this.pool.query(
      `INSERT INTO event_inbox (
         session_id, seq, payload_canonical, event_json,
         compiled_rules_json, compile_failed, arrived_at_ms
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint)
       ON CONFLICT (session_id, seq) DO NOTHING`,
      [
        item.session_id,
        item.seq,
        item.payload_canonical,
        JSON.stringify(item.event_json),
        item.compiled_rules_json ? JSON.stringify(item.compiled_rules_json) : null,
        item.compile_failed,
      ],
    );

    if (rowCount === 0) {
      const { rows } = await this.pool.query<{ payload_canonical: string }>(
        "SELECT payload_canonical FROM event_inbox WHERE session_id = $1 AND seq = $2",
        [item.session_id, item.seq],
      );
      if (rows[0] && rows[0].payload_canonical !== item.payload_canonical) {
        return { conflictPayloadMismatch: true };
      }
    }
    return { conflictPayloadMismatch: false };
  }

  async tryDrainSession(
    sessionId: string,
    callerSeq: number,
    nowMs: number,
    blockingLock: boolean,
  ): Promise<DrainOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (blockingLock) {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [sessionId]);
      } else {
        const lockRes = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
          [sessionId],
        );
        if (!lockRes.rows[0]?.locked) {
          await client.query("ROLLBACK");
          return { acquiredLock: false, myResult: null, isStale: false, nextGapDeadlineMs: null };
        }
      }

      // Check if callerSeq already has a stored result
      const existingRes = await client.query<StoredResult>(
        `SELECT session_id, seq, payload_canonical, http_status, response_json
         FROM event_results WHERE session_id = $1 AND seq = $2`,
        [sessionId, callerSeq],
      );
      if (existingRes.rows[0]) {
        await client.query(
          "DELETE FROM event_inbox WHERE session_id = $1 AND seq = $2",
          [sessionId, callerSeq],
        );
        await client.query("COMMIT");
        return {
          acquiredLock: true,
          myResult: existingRes.rows[0],
          isStale: false,
          nextGapDeadlineMs: null,
        };
      }

      const sessRes = await client.query<{
        next_seq: number;
        state_json: SessionState;
        db_now_ms: string | number;
      }>(
        `SELECT next_seq, state_json, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS db_now_ms
         FROM sessions WHERE session_id = $1 FOR UPDATE`,
        [sessionId],
      );
      if (!sessRes.rows[0]) {
        await client.query("COMMIT");
        return { acquiredLock: true, myResult: null, isStale: false, nextGapDeadlineMs: null };
      }

      const startNextSeq = sessRes.rows[0].next_seq;
      const state = sessRes.rows[0].state_json;
      const dbNowMs = Number(sessRes.rows[0].db_now_ms);

      const inboxRes = await client.query<{
        session_id: string;
        seq: number;
        payload_canonical: string;
        event_json: BaseEvent;
        compiled_rules_json: CompiledRuleset | null;
        compile_failed: boolean;
        arrived_at_ms: string | number;
      }>(
        `SELECT session_id, seq, payload_canonical, event_json,
                compiled_rules_json, compile_failed, arrived_at_ms
         FROM event_inbox WHERE session_id = $1 ORDER BY seq ASC`,
        [sessionId],
      );

      const inboxRows: InboxItem[] = inboxRes.rows.map((r) => ({
        ...r,
        arrived_at_ms: Number(r.arrived_at_ms),
      }));

      const drain = runDrainLogic(sessionId, startNextSeq, state, inboxRows, dbNowMs);

      if (drain.newResults.length > 0) {
        const sids = drain.newResults.map((r) => r.session_id);
        const seqs = drain.newResults.map((r) => r.seq);
        const canons = drain.newResults.map((r) => r.payload_canonical);
        const statuses = drain.newResults.map((r) => r.http_status);
        const bodies = drain.newResults.map((r) => JSON.stringify(r.response_json));

        await client.query(
          `INSERT INTO event_results (session_id, seq, payload_canonical, http_status, response_json)
           SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::int[], $5::jsonb[])
           ON CONFLICT (session_id, seq) DO NOTHING`,
          [sids, seqs, canons, statuses, bodies],
        );
      }

      if (drain.deleteInboxSeqs.length > 0) {
        await client.query(
          "DELETE FROM event_inbox WHERE session_id = $1 AND seq = ANY($2::int[])",
          [sessionId, drain.deleteInboxSeqs],
        );
      }

      if (drain.changed) {
        await client.query(
          "UPDATE sessions SET next_seq = $2, state_json = $3::jsonb, updated_at = NOW() WHERE session_id = $1",
          [sessionId, drain.nextSeq, JSON.stringify(state)],
        );
      }

      await client.query("COMMIT");

      const myResult = drain.newResults.find((r) => r.seq === callerSeq) ?? null;
      const isStale = !myResult && callerSeq < drain.nextSeq;
      // Convert DB-clock gap deadline to caller's local wall-clock delta to avoid clock skew
      const localGapDeadlineMs =
        drain.nextGapDeadlineMs !== null
          ? nowMs + Math.max(0, drain.nextGapDeadlineMs - dbNowMs)
          : null;

      return {
        acquiredLock: true,
        myResult,
        isStale,
        nextGapDeadlineMs: localGapDeadlineMs,
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
}

/**
 * In-memory store implementing the exact same SessionStore contract for fast local Vitest suites.
 */
export class InMemorySessionStore implements SessionStore {
  private sessions = new Map<string, { next_seq: number; state: SessionState }>();
  private inbox = new Map<string, Map<number, InboxItem>>();
  private results = new Map<string, Map<number, StoredResult>>();
  private cache = new Map<string, CompiledRuleBody>();

  public ruleCache: RuleCacheAdapter = {
    getMany: async (hashes) => {
      const out = new Map<string, CompiledRuleBody>();
      for (const h of hashes) {
        const hit = this.cache.get(h);
        if (hit) out.set(h, hit);
      }
      return out;
    },
    setMany: async (entries) => {
      for (const e of entries) {
        this.cache.set(e.hash, e.compiled);
      }
    },
  };

  async getResult(sessionId: string, seq: number): Promise<StoredResult | null> {
    return this.results.get(sessionId)?.get(seq) ?? null;
  }

  async getPrecheck(sessionId: string, seq: number): Promise<PrecheckInfo> {
    return {
      result: await this.getResult(sessionId, seq),
      session: await this.getSessionMeta(sessionId),
    };
  }

  async pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus> {
    const s = this.sessions.get(sessionId);
    return {
      next_seq: s ? s.next_seq : null,
      result: await this.getResult(sessionId, seq),
    };
  }

  async updateInboxCompilation(
    sessionId: string,
    seq: number,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void> {
    const row = this.inbox.get(sessionId)?.get(seq);
    if (row) {
      row.compiled_rules_json = compiledRuleset;
      row.compile_failed = compileFailed;
    }
  }

  async getSessionMeta(sessionId: string): Promise<SessionMeta | null> {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return {
      session_id: sessionId,
      next_seq: s.next_seq,
      account_ids: s.state.config.account_ids,
      gap_timeout_ms: s.state.config.gap_timeout_ms,
    };
  }

  async createSession(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    config: SessionConfig,
    compiledRuleset: CompiledRuleset,
    compileFailed: boolean,
  ): Promise<{ status: number; body: DecideResponse | ErrorResponse }> {
    const existing = this.results.get(sessionId)?.get(seq);
    if (existing) {
      if (existing.payload_canonical !== payloadCanonical) {
        return { status: 409, body: { error: "PAYLOAD_MISMATCH" } };
      }
      return { status: existing.http_status, body: existing.response_json };
    }

    const initialState = createInitialSessionState(sessionId, config, compiledRuleset);
    const httpStatus = compileFailed ? 422 : 200;
    const body: DecideResponse | ErrorResponse = compileFailed
      ? { error: "COMPILATION_FAILED" }
      : ACK_RESPONSE;

    this.sessions.set(sessionId, { next_seq: seq + 1, state: initialState });
    const resMap = new Map<number, StoredResult>();
    resMap.set(seq, {
      session_id: sessionId,
      seq,
      payload_canonical: payloadCanonical,
      http_status: httpStatus,
      response_json: body,
    });
    this.results.set(sessionId, resMap);
    this.inbox.set(sessionId, new Map());

    return { status: httpStatus, body };
  }

  async enqueueInbox(item: InboxItem): Promise<{ conflictPayloadMismatch: boolean }> {
    let map = this.inbox.get(item.session_id);
    if (!map) {
      map = new Map();
      this.inbox.set(item.session_id, map);
    }
    const existing = map.get(item.seq);
    if (existing) {
      return { conflictPayloadMismatch: existing.payload_canonical !== item.payload_canonical };
    }
    map.set(item.seq, item);
    return { conflictPayloadMismatch: false };
  }

  async tryDrainSession(
    sessionId: string,
    callerSeq: number,
    nowMs: number,
    _blockingLock: boolean,
  ): Promise<DrainOutcome> {
    const existing = this.results.get(sessionId)?.get(callerSeq);
    if (existing) {
      return { acquiredLock: true, myResult: existing, isStale: false, nextGapDeadlineMs: null };
    }

    const s = this.sessions.get(sessionId);
    if (!s) {
      return { acquiredLock: true, myResult: null, isStale: false, nextGapDeadlineMs: null };
    }

    const map = this.inbox.get(sessionId) ?? new Map<number, InboxItem>();
    const inboxRows = [...map.values()].sort((a, b) => a.seq - b.seq);
    const drain = runDrainLogic(sessionId, s.next_seq, s.state, inboxRows, nowMs);

    let resMap = this.results.get(sessionId);
    if (!resMap) {
      resMap = new Map();
      this.results.set(sessionId, resMap);
    }
    for (const r of drain.newResults) {
      if (!resMap.has(r.seq)) {
        resMap.set(r.seq, r);
      }
    }
    for (const delSeq of drain.deleteInboxSeqs) {
      map.delete(delSeq);
    }
    if (drain.changed) {
      s.next_seq = drain.nextSeq;
    }

    const myResult = drain.newResults.find((r) => r.seq === callerSeq) ?? null;
    const isStale = !myResult && callerSeq < drain.nextSeq;

    return {
      acquiredLock: true,
      myResult,
      isStale,
      nextGapDeadlineMs: drain.nextGapDeadlineMs,
    };
  }
}
