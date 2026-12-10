import { getDatabase } from "@netlify/database";
import { onShutdown, type Config } from "@netlify/server";
import type { CompiledRuleBody, RuleCacheAdapter } from "../../src/compiler.js";
import { MemoryNightWatchCoordinator } from "../../src/memory_coordinator.js";

let dbInstance: ReturnType<typeof getDatabase> | null = null;

function getOptionalDb(): ReturnType<typeof getDatabase> | null {
  if (!process.env.NETLIFY_DB_URL) return null;
  if (!dbInstance) {
    try {
      dbInstance = getDatabase();
    } catch {
      return null;
    }
  }
  return dbInstance;
}

const optionalRuleCache: RuleCacheAdapter = {
  getMany: async (hashes: string[]) => {
    const out = new Map<string, CompiledRuleBody>();
    const db = getOptionalDb();
    if (!db || hashes.length === 0) return out;
    const rows = await db.sql<{ text_hash: string; compiled_json: CompiledRuleBody }>`
      SELECT text_hash, compiled_json FROM rule_cache WHERE text_hash = ANY(${hashes}::text[])
    `;
    for (const r of rows) {
      out.set(r.text_hash, r.compiled_json);
    }
    return out;
  },
  setMany: async (entries) => {
    const db = getOptionalDb();
    if (!db || entries.length === 0) return;
    for (const e of entries) {
      await db.sql`
        INSERT INTO rule_cache (text_hash, rule_text, compiled_json, model_used)
        VALUES (${e.hash}, ${e.text}, ${JSON.stringify(e.compiled)}::jsonb, ${e.model})
        ON CONFLICT (text_hash) DO NOTHING
      `;
    }
  },
};

const coordinator = new MemoryNightWatchCoordinator({
  ruleCache: optionalRuleCache,
});

onShutdown(async ({ drained }) => {
  await drained;
  coordinator.shutdown();
});

export default async (req: Request): Promise<Response> => {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/health") {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    }
    return Response.json({ status: "ok" }, { status: 200 });
  }

  if (path === "/decide") {
    if (req.method !== "POST") {
      return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
    }
    const rawBody = await req.text();
    try {
      const result = await coordinator.handleDecide(rawBody);
      return Response.json(result.body, { status: result.status });
    } catch (err) {
      console.error("Unhandled error in /decide:", err);
      return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
    }
  }

  return Response.json({ error: "NOT_FOUND" }, { status: 404 });
};

export const config: Config = {
  path: ["/health", "/decide"],
};
