// The hub as one function: Request -> Response. The same shape as the lab's
// Worker, so it is tested without a socket; shared/server.js puts it on HTTP.
//
// Request flow:  /_health -> version info
//                /api/*   -> routes below
//                else     -> the Staff page's static files in public/
//
// Floors may call only POST /api/report. Heartbeats, acks and results all
// travel on that one POST; the response carries the commands still queued for
// that machine. The machine id comes from the bearer token, never the body.
//
// People sign in at POST /api/login and carry a session cookie. The cookie is
// SameSite=Strict and every POST from a person must be JSON, which a cross-site
// form cannot send, so another site cannot act through a signed-in browser.

import { createHttpApp, json, readJson, reply } from "../../shared/http.js";
import { COOKIE, SESSION_MS } from "./auth.js";
import { presence } from "./registry.js";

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

const isJson = (request) => /^application\/json\b/i.test(request.headers.get("content-type") || "");

function sessionCookie(request, value, maxAgeSec) {
  const https = new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${https ? "; Secure" : ""}`;
}

export function createApp({ registry, auth, site, version = "dev", publicDir = null, clock = Date.now }) {
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });

  // Wrap a handler so it only runs for a signed-in person.
  const person = (handler) => async (request, info, url) => {
    const who = auth.viewer(request, info);
    if (!who) return forbidden();
    if (request.method === "POST" && !isJson(request)) return json({ error: "json_required" }, { status: 415 });
    return handler(who, request, url);
  };

  const routes = {
    "GET /api/ping": () => json({ ok: true, at: new Date(clock()).toISOString(), app: APP }),

    // The company name, for the sign-in page. Nothing else is public.
    "GET /api/site": () => json({ name: site?.name() ?? null }),

    // Body: { username, password }.
    "POST /api/login": async (request, info) => {
      if (!isJson(request)) return json({ error: "json_required" }, { status: 415 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const out = await auth.login(read.body, info);
      if (out.error) return json({ error: out.error }, { status: out.status });
      return json({ ok: true, user: out.user }, { headers: { "set-cookie": sessionCookie(request, out.token, Math.floor(SESSION_MS / 1000)) } });
    },

    "POST /api/logout": (request) => {
      auth.logout(request);
      return json({ ok: true }, { headers: { "set-cookie": sessionCookie(request, "", 0) } });
    },

    "GET /api/me": person((who) => json(who)),

    "GET /api/agents": person(() => json(registry.agents(clock()))),

    // Enrolled floors, including ones with nobody on staff yet.
    "GET /api/floors": person(() => {
      const now = clock();
      const floors = auth.floors().filter((f) => !f.revokedAt).map((f) => ({
        id: f.id,
        lastReport: f.lastReport,
        presence: f.lastReport ? presence(f.lastReport, now) : "offline",
      }));
      return json({ floors, now });
    }),

    "GET /api/commands": person(() => json(registry.history(clock()))),

    // Body: { action, agentId?, message? }.
    "POST /api/commands": person(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const { action, agentId, message } = read.body;
      return reply(registry.enqueue({ action, agentId, message, now: clock() }));
    }),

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
