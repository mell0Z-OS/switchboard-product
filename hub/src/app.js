// The hub as one function: Request -> Response. The same shape as the lab's
// Worker, so it is tested without a socket; src/server.js puts it on HTTP.
//
// Request flow:  /_health -> version info
//                /api/*   -> routes below
//                else     -> static files in public/
// Every response passes through finalize() for headers and cache policy.
//
// Floors may call only POST /api/report. Heartbeats, acks and results all
// travel on that one POST; the response carries the commands still queued for
// that machine. The machine id comes from the bearer token, never the body.

import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

export const APP = "wardroom-hub";
export const MAX_BODY = 64 * 1024;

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

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// name.0123abcd.ext — only content-hashed files are safe to cache forever.
const FINGERPRINTED = /\.[0-9a-f]{8,}\.[a-z0-9]+$/;

export const json = (data, init = {}) =>
  new Response(JSON.stringify(data), {
    ...init,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...init.headers },
  });

export function finalize(res, pathname, isAsset) {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) out.headers.set(k, v);
  if (isAsset) {
    out.headers.set("Cache-Control", FINGERPRINTED.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache");
  }
  return out;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return { error: json({ error: "too_large" }, { status: 413 }) };
  if (!text) return { body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) return { error: json({ error: "bad_json" }, { status: 400 }) };
    return { body };
  } catch {
    return { error: json({ error: "bad_json" }, { status: 400 }) };
  }
}

const reply = (out) => (out.error ? json({ error: out.error }, { status: out.status || 400 }) : json(out));

async function asset(publicDir, pathname) {
  if (!publicDir) return null;
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rel.includes("\0")) return null;
  if (rel.endsWith("/")) rel += "index.html";
  const file = normalize(join(publicDir, rel));
  if (!file.startsWith(publicDir + sep)) return null;
  const type = TYPES[extname(file)];
  if (!type) return null;
  try {
    return new Response(await readFile(file), { headers: { "content-type": type } });
  } catch {
    return null;
  }
}

export function createApp({ registry, auth, version = "dev", publicDir = null, clock = Date.now }) {
  const root = publicDir ? normalize(publicDir).replace(/[/\\]+$/, "") : null;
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

  return {
    async fetch(request, info = {}) {
      const url = new URL(request.url);
      let res;
      let isAsset = false;
      try {
        if (url.pathname === "/_health") {
          res = json({ app: APP, version });
        } else if (url.pathname.startsWith("/api/")) {
          const handler = routes[`${request.method} ${url.pathname}`];
          res = handler ? await handler(request, info) : json({ error: "not_found" }, { status: 404 });
        } else if (request.method === "GET" || request.method === "HEAD") {
          res = await asset(root, url.pathname);
          isAsset = Boolean(res);
          if (!res) res = json({ error: "not_found" }, { status: 404 });
        } else {
          res = json({ error: "not_found" }, { status: 404 });
        }
      } catch (err) {
        console.error(JSON.stringify({ app: APP, path: url.pathname, error: String(err?.stack || err) }));
        res = json({ error: "internal" }, { status: 500 });
        isAsset = false;
      }
      return finalize(res, url.pathname, isAsset);
    },

    // For the HTTP adapter, which stops reading an oversized body early.
    tooLarge(pathname = "/") {
      return finalize(json({ error: "too_large" }, { status: 413 }), pathname, false);
    },
  };
}
