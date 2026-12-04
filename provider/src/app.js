// mell0Z.switchboard backend: Request -> Response.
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

import { createHttpApp, json, readJson, reply } from "../../shared/http.js";
import { append, list } from "./records.js";
import { createTenants } from "./tenants.js";
import { createHealth } from "./health.js";
import { createReleases } from "./releases.js";
import { createDiagnostics } from "./diagnostics.js";
import { createSupport } from "./support.js";
import { createMail, createMailBot } from "./mail.js";
import { sanitizeInstall } from "../../shared/install-report.js";
import { finalizer } from "../../shared/http.js";
import { readFileSync } from "node:fs";

const INSTALLER = readFileSync(new URL("../install.sh", import.meta.url), "utf8");

export const APP = "mell0z-switchboard";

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

export function createApp({ db, auth, tenants = createTenants({ db }), health, releases, support, mail, mailbot, publicUrl = null, version = "dev", publicDir = null, clock = Date.now }) {
  const sites = health || createHealth({ db, clock });
  const bot = mailbot || createMailBot({ db, clock });
  const rel = releases || createReleases({ db });
  const diag = createDiagnostics({ db });
  const relay = support || createSupport({ db, clock });
  const mailer = mail || createMail({ db });
  const asHub = (handler) => async (request, info, url) => {
    const hub = await tenants.hubFor(request);
    if (!hub) return json({ error: "unauthorized" }, { status: 401 });
    if (request.method === "GET") return handler(hub, {}, url);
    const read = await readJson(request);
    if (read.error) return read.error;
    return handler(hub, read.body, url);
  };
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });

  // Wrong install codes, counted per caller, in memory for this process only:
  // a restart starts the count again. Behind the tunnel every socket is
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

    // Body: { tenantId, …fields }. Omitted fields stay. logo: null clears it.
    "POST /api/tenant": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.update(read.body.tenantId, read.body, who.email));
    }),

    // Body: { tenantId }. Revokes hubs, expires unused codes, keeps the history.
    "POST /api/tenant/archive": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.archive(read.body.tenantId, who.email));
    }),

    // Body: { tenantId }. A ship token, shown once, for the Pi in the box.
    "POST /api/tenant/ship": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await tenants.issueShip(read.body.tenantId, who.email));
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

    // ---- email to a tenant's contact (operators) ----

    "GET /api/messages": operator(async (who, request, url) => json(await mailer.list(url.searchParams.get("tenant")))),

    // Body: { tenantId, subject, text }. Sent to the tenant's contact email.
    "POST /api/messages": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await mailer.send(read.body, who.email));
    }),

    // ---- site health (operators) ----

    "GET /api/health": operator(async () => {
      const view = await sites.overview();
      const targets = await rel.targetsFor(view.hubs);
      for (const h of view.hubs) {
        h.target = targets.get(h.id);
        if (h.state === "Live" && h.target && h.version !== h.target) h.state = "Out of date";
      }
      return json(view);
    }),

    // ---- remote support: the operator's side ----

    "GET /api/support": operator(async (who, request, url) => json(await relay.list(url.searchParams.get("tenant")))),

    // Body: { grantId, method, path, body? }. Answered by the hub, if the grant allows.
    "POST /api/support/request": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const out = await relay.request({ grantId: read.body.grantId, method: read.body.method, path: read.body.path, body: read.body.body }, who.email);
      return json(out.body, { status: out.status });
    }),

    // ---- diagnostics (operators) ----

    "GET /api/diagnostics": operator(async (who, request, url) => json(await diag.list(url.searchParams.get("tenant")))),

    "GET /api/diagnostic": operator(async (who, request, url) => reply(await diag.read(url.searchParams.get("id"), who.email))),

    // ---- releases (operators) ----

    "GET /api/releases": operator(async () => json(await rel.list())),

    // Body: { version, to: "pilot" | "stable", percent? } or { version, pull: reason }.
    "POST /api/releases": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const { version, to, percent, pull } = read.body;
      const v = typeof version === "string" ? version : "";
      if (pull !== undefined) return reply(await rel.pull(v, pull, who.email));
      if (to === "pilot") return reply(await rel.toPilot(v, who.email));
      if (to === "stable") return reply(await rel.toStable(v, percent, who.email));
      return json({ error: "bad_request" }, { status: 400 });
    }),

    // Body: { tenantId, channel }.
    "POST /api/tenant/channel": operator(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await rel.setChannel(read.body.tenantId, read.body.channel, who.email));
    }),

    // ---- hubs ----

    "GET /api/hub/enrol-capabilities": () => json({ shipTokenBinding: true }),

    // Body: { code, hubVersion?, shipToken? }. Spends the code; returns the credential once.
    "POST /api/hub/enrol": async (request, info) => {
      const key = caller(request, info);
      if (blocked(key)) return json({ error: "too_many_attempts" }, { status: 429 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const out = await tenants.enrol(read.body);
      if (out.error) failed(key);
      return reply(out);
    },

    // Body: { shipToken, install }. Before enrolment. install is codes and counts.
    "POST /api/hub/arrive": async (request, info) => {
      const key = caller(request, info);
      if (blocked(key)) return json({ error: "too_many_attempts" }, { status: 429 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const tenant = await tenants.tenantForShip(read.body.shipToken);
      if (!tenant) {
        failed(key);
        return json({ error: "unauthorized" }, { status: 401 });
      }
      const clean = sanitizeInstall(read.body.install);
      if (!clean) return json({ error: "bad_install" }, { status: 400 });
      await tenants.noteArrival(tenant.id);
      await bot.consider(tenant, clean);
      return json({ ok: true });
    },

    // Body: { hubVersion?, floors?, staff?, install? }. Counts, version, and the
    // install report are kept. Names and anything else in the body are dropped.
    // ---- remote support: the hub's side (always outbound from the hub) ----

    "POST /api/hub/support/open": asHub(async (hub, body) => reply(await relay.hubOpen(hub, body))),
    "POST /api/hub/support/end": asHub(async (hub, body) => reply(await relay.hubEnd(hub, body))),
    "GET /api/hub/support/poll": asHub(async (hub, body, url) => json(await relay.hubPoll(hub, url.searchParams.get("id")))),
    "POST /api/hub/support/reply": asHub(async (hub, body) => reply(await relay.hubReply(hub, body))),

    // Body: { bundle, note?, sentBy }. Sent only when the hub's owner chooses.
    "POST /api/hub/diagnostics": async (request) => {
      const hub = await tenants.hubFor(request);
      if (!hub) return json({ error: "unauthorized" }, { status: 401 });
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(await diag.receive(hub, read.body));
    },

    "POST /api/hub/checkin": async (request) => {
      const hub = await tenants.hubFor(request);
      if (!hub) return json({ error: "unauthorized" }, { status: 401 });
      const read = await readJson(request);
      if (read.error) return read.error;
      // The answer tells the hub which version it should be running.
      const out = await sites.checkin(hub, read.body);
      const clean = sanitizeInstall(read.body.install);
      if (clean) {
        const row = await db.query("SELECT * FROM tenants WHERE id = $1", [hub.tenantId]);
        if (row.rows[0]) await bot.consider(row.rows[0], clean);
      }
      return json({ ...out, target: await rel.targetFor(hub) });
    },

    // A hub checks its credential still stands.
    "GET /api/hub/me": async (request) => {
      const hub = await tenants.hubFor(request);
      return hub ? json({ hubId: hub.id, tenantId: hub.tenantId }) : json({ error: "unauthorized" }, { status: 401 });
    },
  };

  // The package repository is public: hubs fetch it with apt, which has no
  // Access login. Everything in it is signed.
  const finalize = finalizer(SECURITY_HEADERS);
  const inner = createHttpApp({
    name: APP,
    health: async () => {
      await db.query("SELECT 1");
      return { app: APP, version, database: db.kind };
    },
    routes,
    publicDir,
    securityHeaders: SECURITY_HEADERS,
  });
  return {
    tooLarge: inner.tooLarge,
    async fetch(request, info = {}) {
      const url = new URL(request.url);
      // The installer is public, like the repository: the customer runs it
      // before anything is enrolled. It names this backend as its source.
      if (url.pathname === "/install.sh" && request.method === "GET") {
        const backend = publicUrl || url.origin;
        const script = INSTALLER.replaceAll("@BACKEND@", backend);
        return finalize(new Response(script, { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-cache" } }), url.pathname, false);
      }
      if (url.pathname.startsWith("/repo/") && (request.method === "GET" || request.method === "HEAD")) {
        const res = await rel.file(url.pathname.slice("/repo/".length));
        return finalize(res || json({ error: "not_found" }, { status: 404 }), url.pathname, false);
      }
      return inner.fetch(request, info);
    },
  };
}
