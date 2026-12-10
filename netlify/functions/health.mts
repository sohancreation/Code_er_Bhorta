import type { Config } from "@netlify/functions";

export default async (req: Request): Promise<Response> => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return Response.json({ error: "METHOD_NOT_ALLOWED" }, { status: 405 });
  }
  return Response.json({ status: "ok" }, { status: 200 });
};

export const config: Config = {
  path: "/health",
};
