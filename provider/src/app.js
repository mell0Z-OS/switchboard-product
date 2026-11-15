// mell0Z.wardroom backend: Request -> Response.
//
// Request flow:  /_health -> version and database check
//                /api/*   -> routes below, operators only
//                else     -> the console's static files in public/
//
// Every route that changes anything writes a record. POSTs must be JSON, which
// a cross-site form cannot send, so a signed-in browser cannot be steered into
// an action.

import { createHttpApp, json, readJson } from "../../shared/http.js";
import { append, list } from "./records.js";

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

export function createApp({ db, auth, version = "dev", publicDir = null }) {
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });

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
