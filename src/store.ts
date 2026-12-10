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

export interface PrecheckEnqueueResult {
  sessionExists: boolean;
  accountOk: boolean;
  nextSeq: number | null;
  gapTimeoutMs: number;
  existingResult: StoredResult | null;
  conflictPayloadMismatch: boolean;
}

export interface PollStatus {
  result: StoredResult | null;
  next_seq: number | null;
  min_inbox_seq: number | null;
}

export interface DrainOutcome {
  acquiredLock: boolean;
  myResult: StoredResult | null;
  isStale: boolean;
  nextGapDeadlineMs: number | null;
}

export interface SessionStore {
  ruleCache: RuleCacheAdapter;
  getResult(sessionId: string, seq: number): Promise<StoredResult | null>;
  precheckAndEnqueue(
    item: InboxItem,
    checkAccount: boolean,
    accountId: string | null,
    internalCounterpartyAccountId: string | null,
  ): Promise<PrecheckEnqueueResult>;
  pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus>;
  createSession(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    config: SessionConfig,
    compiledRuleset: CompiledRuleset,
    compileFailed: boolean,
  ): Promise<{ status: number; body: DecideResponse | ErrorResponse }>;
  updateInboxCompilation(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void>;
  tryDrainSession(
    sessionId: string,
    callerSeq: number,
    nowMs: number,
    blockingLock: boolean,
  ): Promise<DrainOutcome>;
  waitForLocalResult?(
    sessionId: string,
    seq: number,
    timeoutMs: number,
  ): Promise<StoredResult | null>;
}

/**
 * In-isolate wakeup bus: after Postgres COMMIT succeeds, notify sibling waiters
 * in the same Edge isolate in 0ms without any extra Postgres round trips.
 * Cross-isolate waiters seamlessly fall back to Postgres HTTP polling.
 */
class LocalResultBus {
  private listeners = new Map<string, Set<(res: StoredResult) => void>>();

  private key(sessionId: string, seq: number): string {
    return `${sessionId}#${seq}`;
  }

  publish(results: StoredResult[]): void {
    for (const r of results) {
      const k = this.key(r.session_id, r.seq);
      const set = this.listeners.get(k);
      if (set) {
        this.listeners.delete(k);
        for (const fn of set) fn(r);
      }
    }
  }

  wait(sessionId: string, seq: number, timeoutMs: number): Promise<StoredResult | null> {
    const k = this.key(sessionId, seq);
    return new Promise<StoredResult | null>((resolve) => {
      let done = false;
      const onResult = (res: StoredResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const set = this.listeners.get(k);
        if (set) {
          set.delete(onResult);
          if (set.size === 0) this.listeners.delete(k);
        }
        resolve(null);
      }, timeoutMs);

      let set = this.listeners.get(k);
      if (!set) {
        set = new Set();
        this.listeners.set(k, set);
      }
      set.add(onResult);
    });
  }
}

const localBus = new LocalResultBus();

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
    let earliestWaiter = nowMs;
    for (const [s, r] of inboxMap.entries()) {
      if (s > nextSeq && r.arrived_at_ms < earliestWaiter) {
        earliestWaiter = r.arrived_at_ms;
      }
    }

    // Progress-based wait start: while earlier events in a rush-hour burst are actively
    // arriving and processing, never prematurely expire trailing seqs; if no progress occurs,
    // all consecutive missing slots expire together after gap_timeout_ms (+ small grace).
    const waitStartMs = Math.max(state.last_progress_ms ?? 0, earliestWaiter);
    const graceMs = Math.min(250, Math.floor(state.config.gap_timeout_ms * 0.2));
    const deadline = waitStartMs + state.config.gap_timeout_ms + graceMs;

    if (nowMs >= deadline) {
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
 * Postgres-backed store using @netlify/database:
 * - Stateless HTTP `db.sql` for precheck/enqueue/poll/rule_cache (zero WebSocket handshake storm under 30x concurrency!)
 * - Transactional `db.pool` ONLY for createSession and the single active `seq === next_seq` drainer
 * - Combined CTE writes + 0ms in-isolate wakeup bus
 */
export class PostgresSessionStore implements SessionStore {
  private db: ReturnType<typeof getDatabase>;
  private pool: PgPoolLike;
  public ruleCache: RuleCacheAdapter;

  constructor() {
    const edgeEnv = (
      globalThis as unknown as { Netlify?: { env?: { get(k: string): string | undefined } } }
    ).Netlify?.env;
    const connStr = edgeEnv?.get("NETLIFY_DB_URL");
    this.db = connStr ? getDatabase({ connectionString: connStr }) : getDatabase();
    this.pool = this.db.pool as unknown as PgPoolLike;

    this.ruleCache = {
      getMany: async (hashes: string[]) => {
        const out = new Map<string, CompiledRuleBody>();
        if (hashes.length === 0) return out;
        const rows = await this.db.sql<{ text_hash: string; compiled_json: CompiledRuleBody }>`
          SELECT text_hash, compiled_json FROM rule_cache WHERE text_hash = ANY(${hashes}::text[])
        `;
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
        await this.db.sql`
          INSERT INTO rule_cache (text_hash, rule_text, compiled_json, model_used)
          SELECT * FROM unnest(${hashes}::text[], ${texts}::text[], ${compiled}::jsonb[], ${models}::text[])
          ON CONFLICT (text_hash) DO NOTHING
        `;
      },
    };
  }

  async waitForLocalResult(
    sessionId: string,
    seq: number,
    timeoutMs: number,
  ): Promise<StoredResult | null> {
    return localBus.wait(sessionId, seq, timeoutMs);
  }

  async getResult(sessionId: string, seq: number): Promise<StoredResult | null> {
    const rows = await this.db.sql<StoredResult>`
      SELECT session_id, seq, payload_canonical, http_status, response_json
      FROM event_results WHERE session_id = ${sessionId} AND seq = ${seq}
    `;
    return rows[0] ?? null;
  }

  async precheckAndEnqueue(
    item: InboxItem,
    checkAccount: boolean,
    accountId: string | null,
    internalCounterpartyAccountId: string | null,
  ): Promise<PrecheckEnqueueResult> {
    const eventJsonStr = JSON.stringify(item.event_json);
    const rows = await this.db.sql<{
      next_seq: number | null;
      gap_timeout_ms: number | null;
      session_exists: boolean;
      account_ok: boolean;
      res_canonical: string | null;
      res_status: number | null;
      res_body: DecideResponse | ErrorResponse | null;
      inserted: boolean;
      inbox_canonical: string | null;
    }>`
      WITH
        sess AS (
          SELECT
            session_id,
            next_seq,
            state_json->'config'->'account_ids' AS account_ids,
            (state_json->'config'->>'gap_timeout_ms')::int AS gap_timeout_ms
          FROM sessions
          WHERE session_id = ${item.session_id}
        ),
        existing_res AS (
          SELECT payload_canonical, http_status, response_json
          FROM event_results
          WHERE session_id = ${item.session_id} AND seq = ${item.seq}
        ),
        acct_ok AS (
          SELECT
            CASE
              WHEN NOT ${checkAccount}::boolean THEN TRUE
              WHEN NOT EXISTS (SELECT 1 FROM sess) THEN FALSE
              WHEN NOT ((SELECT account_ids FROM sess) @> to_jsonb(${accountId ?? ""}::text)) THEN FALSE
              WHEN ${internalCounterpartyAccountId}::text IS NOT NULL
                   AND NOT ((SELECT account_ids FROM sess) @> to_jsonb(${internalCounterpartyAccountId}::text)) THEN FALSE
              ELSE TRUE
            END AS ok
        ),
        do_insert AS (
          INSERT INTO event_inbox (
            session_id, seq, payload_canonical, event_json,
            compiled_rules_json, compile_failed, arrived_at_ms
          )
          SELECT
            ${item.session_id}, ${item.seq}, ${item.payload_canonical}, ${eventJsonStr}::jsonb,
            NULL, FALSE, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint
          WHERE EXISTS (SELECT 1 FROM sess)
            AND NOT EXISTS (SELECT 1 FROM existing_res)
            AND (SELECT ok FROM acct_ok)
            AND ${item.seq} >= (SELECT next_seq FROM sess)
          ON CONFLICT (session_id, seq) DO NOTHING
          RETURNING seq
        ),
        existing_inbox AS (
          SELECT payload_canonical
          FROM event_inbox
          WHERE session_id = ${item.session_id} AND seq = ${item.seq}
        )
      SELECT
        (SELECT next_seq FROM sess) AS next_seq,
        (SELECT gap_timeout_ms FROM sess) AS gap_timeout_ms,
        EXISTS (SELECT 1 FROM sess) AS session_exists,
        (SELECT ok FROM acct_ok) AS account_ok,
        (SELECT payload_canonical FROM existing_res) AS res_canonical,
        (SELECT http_status FROM existing_res) AS res_status,
        (SELECT response_json FROM existing_res) AS res_body,
        EXISTS (SELECT 1 FROM do_insert) AS inserted,
        (SELECT payload_canonical FROM existing_inbox) AS inbox_canonical
    `;

    const r = rows[0];
    const existingResult: StoredResult | null =
      r && r.res_status !== null
        ? {
            session_id: item.session_id,
            seq: item.seq,
            payload_canonical: r.res_canonical!,
            http_status: r.res_status,
            response_json: r.res_body!,
          }
        : null;

    const conflictPayloadMismatch = Boolean(
      r &&
        !existingResult &&
        !r.inserted &&
        r.inbox_canonical !== null &&
        r.inbox_canonical !== item.payload_canonical,
    );

    return {
      sessionExists: Boolean(r?.session_exists),
      accountOk: Boolean(r?.account_ok),
      nextSeq: r?.next_seq ?? null,
      gapTimeoutMs: r?.gap_timeout_ms ?? 1500,
      existingResult,
      conflictPayloadMismatch,
    };
  }

  async pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus> {
    const rows = await this.db.sql<{
      next_seq: number | null;
      min_inbox_seq: number | null;
      r_seq: number | null;
      payload_canonical: string | null;
      http_status: number | null;
      response_json: DecideResponse | ErrorResponse | null;
    }>`
      SELECT
        s.next_seq AS next_seq,
        (SELECT MIN(i.seq) FROM event_inbox i WHERE i.session_id = p.sid AND i.seq >= s.next_seq) AS min_inbox_seq,
        r.seq AS r_seq,
        r.payload_canonical AS payload_canonical,
        r.http_status AS http_status,
        r.response_json AS response_json
      FROM (SELECT ${sessionId}::text AS sid, ${seq}::int AS qseq) p
      LEFT JOIN sessions s ON s.session_id = p.sid
      LEFT JOIN event_results r ON r.session_id = p.sid AND r.seq = p.qseq
    `;
    const row = rows[0];
    return {
      next_seq: row?.next_seq ?? null,
      min_inbox_seq: row?.min_inbox_seq ?? null,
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
    payloadCanonical: string,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void> {
    const jsonStr = compiledRuleset ? JSON.stringify(compiledRuleset) : null;
    await this.db.sql`
      UPDATE event_inbox
      SET compiled_rules_json = ${jsonStr}::jsonb, compile_failed = ${compileFailed}
      WHERE session_id = ${sessionId} AND seq = ${seq} AND payload_canonical = ${payloadCanonical}
    `;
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
        `WITH ins_s AS (
           INSERT INTO sessions (session_id, next_seq, state_json)
           VALUES ($1, $2, $3::jsonb)
         )
         INSERT INTO event_results (session_id, seq, payload_canonical, http_status, response_json)
         VALUES ($1, $4, $5, $6, $7::jsonb)`,
        [
          sessionId,
          seq + 1,
          JSON.stringify(initialState),
          seq,
          payloadCanonical,
          httpStatus,
          JSON.stringify(body),
        ],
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

  async tryDrainSession(
    sessionId: string,
    callerSeq: number,
    nowMs: number,
    blockingLock: boolean,
  ): Promise<DrainOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Row-level lock on sessions row IS our per-session serializing mutex (and in READ COMMITTED,
      // PostgreSQL automatically re-reads the latest committed row after acquiring FOR UPDATE!).
      const lockClause = blockingLock ? "FOR UPDATE" : "FOR UPDATE SKIP LOCKED";
      const sessRes = await client.query<{
        next_seq: number;
        state_json: SessionState;
        db_now_ms: string | number;
      }>(
        `SELECT next_seq, state_json, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint AS db_now_ms
         FROM sessions WHERE session_id = $1 ${lockClause}`,
        [sessionId],
      );

      if (!sessRes.rows[0]) {
        await client.query("ROLLBACK");
        return {
          acquiredLock: false,
          myResult: null,
          isStale: false,
          nextGapDeadlineMs: null,
        };
      }

      const startNextSeq = sessRes.rows[0].next_seq;
      const state = sessRes.rows[0].state_json;
      const dbNowMs = Number(sessRes.rows[0].db_now_ms);

      // Single round trip: fetch existing result for callerSeq AND all queued inbox rows
      const bundleRes = await client.query<{
        existing_res: StoredResult | null;
        inbox_rows: Array<{
          session_id: string;
          seq: number;
          payload_canonical: string;
          event_json: BaseEvent;
          compiled_rules_json: CompiledRuleset | null;
          compile_failed: boolean;
          arrived_at_ms: string | number;
        }>;
      }>(
        `SELECT
           (SELECT row_to_json(r) FROM (
              SELECT session_id, seq, payload_canonical, http_status, response_json
              FROM event_results WHERE session_id = $1 AND seq = $2
            ) r) AS existing_res,
           COALESCE(
             (SELECT json_agg(i ORDER BY i.seq ASC) FROM (
                SELECT session_id, seq, payload_canonical, event_json,
                       compiled_rules_json, compile_failed, arrived_at_ms
                FROM event_inbox WHERE session_id = $1
              ) i),
             '[]'::json
           ) AS inbox_rows`,
        [sessionId, callerSeq],
      );

      const existing = bundleRes.rows[0]?.existing_res ?? null;
      if (existing) {
        await client.query("DELETE FROM event_inbox WHERE session_id = $1 AND seq = $2", [
          sessionId,
          callerSeq,
        ]);
        await client.query("COMMIT");
        return {
          acquiredLock: true,
          myResult: existing,
          isStale: false,
          nextGapDeadlineMs: null,
        };
      }

      const inboxRows: InboxItem[] = (bundleRes.rows[0]?.inbox_rows ?? []).map((r) => ({
        ...r,
        arrived_at_ms: Number(r.arrived_at_ms),
      }));

      const drain = runDrainLogic(sessionId, startNextSeq, state, inboxRows, dbNowMs);

      // Single combined CTE write round trip for results + inbox cleanup + session update!
      if (drain.changed || drain.newResults.length > 0 || drain.deleteInboxSeqs.length > 0) {
        const sids = drain.newResults.map((r) => r.session_id);
        const seqs = drain.newResults.map((r) => r.seq);
        const canons = drain.newResults.map((r) => r.payload_canonical);
        const statuses = drain.newResults.map((r) => r.http_status);
        const bodies = drain.newResults.map((r) => JSON.stringify(r.response_json));

        await client.query(
          `WITH
             ins_res AS (
               INSERT INTO event_results (session_id, seq, payload_canonical, http_status, response_json)
               SELECT * FROM unnest($1::text[], $2::int[], $3::text[], $4::int[], $5::jsonb[])
               ON CONFLICT (session_id, seq) DO NOTHING
             ),
             del_inbox AS (
               DELETE FROM event_inbox
               WHERE session_id = $6 AND seq = ANY($7::int[])
             )
           UPDATE sessions
           SET next_seq = $8, state_json = $9::jsonb, updated_at = NOW()
           WHERE session_id = $6`,
          [
            sids,
            seqs,
            canons,
            statuses,
            bodies,
            sessionId,
            drain.deleteInboxSeqs,
            drain.nextSeq,
            JSON.stringify(state),
          ],
        );
      }

      await client.query("COMMIT");

      // Publish committed results to any sibling waiters in this Edge isolate (0ms wakeup!)
      if (drain.newResults.length > 0) {
        localBus.publish(drain.newResults);
      }

      const myResult = drain.newResults.find((r) => r.seq === callerSeq) ?? null;
      const isStale = !myResult && callerSeq < drain.nextSeq;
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
  private bus = new LocalResultBus();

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

  async waitForLocalResult(
    sessionId: string,
    seq: number,
    timeoutMs: number,
  ): Promise<StoredResult | null> {
    return this.bus.wait(sessionId, seq, timeoutMs);
  }

  async getResult(sessionId: string, seq: number): Promise<StoredResult | null> {
    return this.results.get(sessionId)?.get(seq) ?? null;
  }

  async precheckAndEnqueue(
    item: InboxItem,
    checkAccount: boolean,
    accountId: string | null,
    internalCounterpartyAccountId: string | null,
  ): Promise<PrecheckEnqueueResult> {
    const existingResult = await this.getResult(item.session_id, item.seq);
    const s = this.sessions.get(item.session_id);
    if (!s) {
      return {
        sessionExists: false,
        accountOk: false,
        nextSeq: null,
        gapTimeoutMs: 1500,
        existingResult,
        conflictPayloadMismatch: false,
      };
    }

    let accountOk = true;
    if (checkAccount) {
      if (!accountId || !s.state.config.account_ids.includes(accountId)) {
        accountOk = false;
      } else if (
        internalCounterpartyAccountId !== null &&
        !s.state.config.account_ids.includes(internalCounterpartyAccountId)
      ) {
        accountOk = false;
      }
    }

    let conflictPayloadMismatch = false;
    if (!existingResult && accountOk && item.seq >= s.next_seq) {
      let map = this.inbox.get(item.session_id);
      if (!map) {
        map = new Map();
        this.inbox.set(item.session_id, map);
      }
      const existingInbox = map.get(item.seq);
      if (existingInbox) {
        conflictPayloadMismatch = existingInbox.payload_canonical !== item.payload_canonical;
      } else {
        map.set(item.seq, item);
      }
    }

    return {
      sessionExists: true,
      accountOk,
      nextSeq: s.next_seq,
      gapTimeoutMs: s.state.config.gap_timeout_ms,
      existingResult,
      conflictPayloadMismatch,
    };
  }

  async pollSeqStatus(sessionId: string, seq: number): Promise<PollStatus> {
    const s = this.sessions.get(sessionId);
    const nextSeq = s ? s.next_seq : null;
    let minInboxSeq: number | null = null;
    const map = this.inbox.get(sessionId);
    if (map && nextSeq !== null) {
      for (const k of map.keys()) {
        if (k >= nextSeq && (minInboxSeq === null || k < minInboxSeq)) {
          minInboxSeq = k;
        }
      }
    }
    return {
      next_seq: nextSeq,
      min_inbox_seq: minInboxSeq,
      result: await this.getResult(sessionId, seq),
    };
  }

  async updateInboxCompilation(
    sessionId: string,
    seq: number,
    payloadCanonical: string,
    compiledRuleset: CompiledRuleset | null,
    compileFailed: boolean,
  ): Promise<void> {
    const row = this.inbox.get(sessionId)?.get(seq);
    if (row && row.payload_canonical === payloadCanonical) {
      row.compiled_rules_json = compiledRuleset;
      row.compile_failed = compileFailed;
    }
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

    if (drain.newResults.length > 0) {
      this.bus.publish(drain.newResults);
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
