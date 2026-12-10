import type { Config } from "@netlify/functions";
import { compileRuleset } from "../../src/compiler.ts";
import { handleDecide } from "../../src/coordinator.ts";
import { PostgresSessionStore } from "../../src/store.ts";

let storeInstance: PostgresSessionStore | null = null;

function getStore(): PostgresSessionStore {
  if (!storeInstance) {
    storeInstance = new PostgresSessionStore();
  }
  return storeInstance;
}

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") {
    return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
  }

  const rawBody = await req.text();
  try {
    const result = await handleDecide(rawBody, getStore(), {
      compileRulesetFn: compileRuleset,
    });
    return Response.json(result.body, { status: result.status });
  } catch (err) {
    console.error("Unhandled error in /decide:", err);
    return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
  }
};

export const config: Config = {
  path: "/decide",
};
