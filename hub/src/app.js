// The hub as one function: Request -> Response. The same shape as the lab's
// Worker, so it is tested without a socket; shared/server.js puts it on HTTP.
//
// Request flow:  /_health -> version info
//                /api/*   -> routes below
//                else     -> static files in public/
//
// Floors may call only POST /api/report. Heartbeats, acks and results all
// travel on that one POST; the response carries the commands still queued for
// that machine. The machine id comes from the bearer token, never the body.

import { createHttpApp, json, readJson, reply } from "../../shared/http.js";

export const APP = "wardroom-hub";

// The lab's header set without HSTS: a hub is reached by LAN name or address,
// often over plain HTTP until the local-certificate decision is made.
export const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

export function createApp({ registry, auth, version = "dev", publicDir = null, clock = Date.now }) {
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });

  const routes = {
    "GET /api/ping": () => json({ ok: true, at: new Date(clock()).toISOString(), app: APP }),

    "GET /api/agents": (request, info) => {
      if (!auth.viewerOk(request, info)) return forbidden();
      return json(registry.agents(clock()));
    },

    "GET /api/commands": (request, info) => {
      if (!auth.viewerOk(request, info)) return forbidden();
      return json(registry.history(clock()));
    },

    // Body: { action, agentId?, message? }.
    "POST /api/commands": async (request, info) => {
      if (!auth.viewerOk(request, info)) return forbidden();
      const read = await readJson(request);
      if (read.error) return read.error;
      const { action, agentId, message } = read.body;
      return reply(registry.enqueue({ action, agentId, message, now: clock() }));
    },

    // Body: { agents?, acks?, results? }.
    "POST /api/report": async (request) => {
      const machine = auth.floorFor(request);
      if (!machine) return json({ error: "unauthorized" }, { status: 401 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const { agents, acks, results } = read.body;
      return reply(registry.report({ machine, agents, acks, results, now: clock() }));
    },
  };

  return createHttpApp({
    name: APP,
    health: () => ({ app: APP, version }),
    routes,
    publicDir,
    securityHeaders: SECURITY_HEADERS,
  });
}
