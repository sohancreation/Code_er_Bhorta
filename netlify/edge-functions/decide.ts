import { handleDecide } from "../../src/coordinator.js";
import { PostgresSessionStore } from "../../src/store.js";

interface EdgeContext {
  next(request?: Request): Promise<Response>;
}

let storeInstance: PostgresSessionStore | null = null;

function getStore(): PostgresSessionStore {
  if (!storeInstance) {
    storeInstance = new PostgresSessionStore();
  }
  return storeInstance;
}

export default async (req: Request, context: EdgeContext): Promise<Response> => {
  if (req.method !== "POST") {
    return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
  }

  const rawBody = await req.text();

  // Route SESSION_START and RULES_UPDATE (which compile English rules via AI Gateway SDKs)
  // to the Node 24 Netlify Function via context.next(). All other 13 event types execute
  // directly at the Edge with 0ms cold start and high concurrency (30+ simultaneous rush-hour requests).
  try {
    const peek = JSON.parse(rawBody) as { type?: unknown } | null;
    if (
      peek &&
      typeof peek === "object" &&
      !Array.isArray(peek) &&
      (peek.type === "SESSION_START" || peek.type === "RULES_UPDATE")
    ) {
      return context.next(
        new Request(req.url, {
          method: req.method,
          headers: req.headers,
          body: rawBody,
        }),
      );
    }
  } catch {
    // Malformed JSON is handled immediately below with 400 MALFORMED_JSON
  }

  try {
    const result = await handleDecide(rawBody, getStore());
    return Response.json(result.body, { status: result.status });
  } catch (err) {
    console.error("Unhandled error in Edge /decide:", err);
    return Response.json({ error: "INTERNAL_ERROR" }, { status: 500 });
  }
};

export const config = {
  path: "/decide",
};
