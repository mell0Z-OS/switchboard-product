// mell0Z.wardroom backend: Request -> Response.
//
// Request flow:  /_health -> version and database check
//                /api/*   -> routes below, operators only
//                else     -> the console's static files in public/
//
// Hubs call only /api/hub/*. Cloudflare Access must bypass exactly that
// prefix; a hub proves itself with an install code (enrol) or its credential
// (everything after), the same split as the lab's /api/report.
//
// Every route that changes anything writes a record. POSTs must be JSON, which
// a cross-site form cannot send, so a signed-in browser cannot be steered into
// an action.

import { createHttpApp, json, readJson } from "../../shared/http.js";
import { append, list } from "./records.js";
import { createTenants } from "./tenants.js";
import { createHealth } from "./health.js";

export const APP = "mell0z-wardroom";

// The lab's header set, unchanged: the console is always served over HTTPS.
export const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: https:; style-src 'self'; script-src 'self'; " +
    "font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const clip = (v, n) => (typeof v === "string" ? v.replace(CONTROL, "").trim().slice(0, n) : "");

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ENROL_WINDOW_MS = 10 * 60_000;
const ENROL_MAX_FAILURES = 10;

export function createApp({ db, auth, tenants = createTenants({ db }), health, version = "dev", publicDir = null, clock = Date.now }) {
  const sites = health || createHealth({ db, clock });
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });
  const reply = (out) => (out.error ? json({ error: out.error }, { status: out.status || 400 }) : json(out));

  // Wrong install codes, counted per caller. Behind the tunnel every socket is
  // loopback, so the address Cloudflare reports is used there.
  const failures = new Map();
  const caller = (request, info) =>
    (LOOPBACK.has(info.remoteAddress) && request.headers.get("cf-connecting-ip")) || info.remoteAddress || "?";
  const blocked = (key) => {
    const f = failures.get(key);
    if (f && clock() >= f.resetAt) failures.delete(key);
    return (failures.get(key)?.count ?? 0) >= ENROL_MAX_FAILURES;
  };
  const failed = (key) => {
    const f = failures.get(key);
    if (f) f.count += 1;
    else failures.set(key, { count: 1, resetAt: clock() + ENROL_WINDOW_MS });
    if (failures.size > 5000) for (const [k, v] of failures) if (clock() >= v.resetAt) failures.delete(k);
  };

  // Wrap a handler so it only runs for a signed-in operator.
  const operator = (handler) => async (request, info, url) => {
    const who = await auth.operator(request, info);
    if (!who) return forbidden();
    if (request.method === "POST" && !/^application\/json\b/i.test(request.headers.get("content-type") || "")) {
      return json({ error: "json_required" }, { status: 415 });
    }
    return handler(who, request, url);
  };

  const routes = {
    "GET /api/me": operator((who) => json({ email: who.email })),

    // The console calls this once per browser session.
    "POST /api/session": operator(async (who) => {
      const record = await append(db, { actor: who.email, action: "console.sign_in" });
      return json({ ok: true, email: who.email, record });
    }),

    "GET /api/records": operator(async (who, request, url) => {
      return json(await list(db, { before: url.searchParams.get("before"), limit: url.searchParams.get("limit") }));
    }),

    // A note in the records, for things done outside the console. Body: { text }.
    "POST /api/notes": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const text = clip(read.body.text, 2000);
      if (!text) return json({ error: "text_required" }, { status: 400 });
      const record = await append(db, { actor: who.email, action: "note.add", detail: { text } });
      return json({ ok: true, record });
    }),

    // ---- tenants (operators) ----

    "GET /api/tenants": operator(async () => json(await tenants.list())),

    "GET /api/tenant": operator(async (who, request, url) => reply(await tenants.get(url.searchParams.get("id")))),

    // Body: { name, accent, contactName, contactEmail, logo? }. The install
    // code in the response is shown once and cannot be read back.
    "POST /api/tenants": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.create(read.body, who.email));
    }),

    // Body: { tenantId }. A new code; unused older ones stop working.
    "POST /api/tenant/code": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.reissue(read.body.tenantId, who.email));
    }),

    // Body: { hubId }.
    "POST /api/hubs/revoke": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.revokeHub(read.body.hubId, who.email));
    }),

    // ---- site health (operators) ----

    "GET /api/health": operator(async () => json(await sites.overview())),

    // ---- hubs ----

    // Body: { code, hubVersion? }. Spends the code; returns the credential once.
    "POST /api/hub/enrol": async (request, info) => {
      const key = caller(request, info);
      if (blocked(key)) return json({ error: "too_many_attempts" }, { status: 429 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const out = await tenants.enrol(read.body);
      if (out.error) failed(key);
      return reply(out);
    },

    // Body: { hubVersion?, floors?, staff? }. Nothing else is kept.
    "POST /api/hub/checkin": async (request) => {
      const hub = await tenants.hubFor(request);
      if (!hub) return json({ error: "unauthorized" }, { status: 401 });
      const read = await readJson(request);
      if (read.error) return read.error;
      return json(await sites.checkin(hub, read.body));
    },

    // A hub checks its credential still stands.
    "GET /api/hub/me": async (request) => {
      const hub = await tenants.hubFor(request);
      return hub ? json({ hubId: hub.id, tenantId: hub.tenantId }) : json({ error: "unauthorized" }, { status: 401 });
    },
  };

  return createHttpApp({
    name: APP,
    health: async () => {
      await db.query("SELECT 1");
      return { app: APP, version, database: db.kind };
    },
    routes,
    publicDir,
    securityHeaders: SECURITY_HEADERS,
  });
}
