// HTTP helpers shared by the hub and the provider backend. Both are written as
// one function, Request -> Response, and put on a socket by shared/server.js.

import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";

export const MAX_BODY = 64 * 1024;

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

// { body } on success, { error: Response } otherwise. The body must be a JSON object.
export async function readJson(request) {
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

// Turn a { error, status } or data result into a JSON response.
export const reply = (out) => (out.error ? json({ error: out.error }, { status: out.status || 400 }) : json(out));

export const publicRoot = (dir) => (dir ? normalize(dir).replace(/[/\\]+$/, "") : null);

// A file under root, or null. root comes from publicRoot().
export async function staticAsset(root, pathname) {
  if (!root) return null;
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (rel.includes("\0")) return null;
  if (rel.endsWith("/")) rel += "index.html";
  const file = normalize(join(root, rel));
  if (!file.startsWith(root + sep)) return null;
  const type = TYPES[extname(file)];
  if (!type) return null;
  try {
    return new Response(await readFile(file), { headers: { "content-type": type } });
  } catch {
    return null;
  }
}

// finalize(res, pathname, isAsset): security headers on everything, cache
// policy on static files only.
export function finalizer(securityHeaders) {
  return (res, pathname, isAsset) => {
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(securityHeaders)) out.headers.set(k, v);
    if (isAsset) {
      out.headers.set("Cache-Control", FINGERPRINTED.test(pathname) ? "public, max-age=31536000, immutable" : "no-cache");
    }
    return out;
  };
}

// Wrap routes into an app: /_health, /api/* from the route table, static files
// for everything else. routes maps "METHOD /path" to (request, info, url).
export function createHttpApp({ name, health, routes, publicDir, securityHeaders }) {
  const root = publicRoot(publicDir);
  const finalize = finalizer(securityHeaders);
  const notFound = () => json({ error: "not_found" }, { status: 404 });

  return {
    async fetch(request, info = {}) {
      const url = new URL(request.url);
      let res;
      let isAsset = false;
      try {
        if (url.pathname === "/_health") {
          res = json(await health());
        } else if (url.pathname.startsWith("/api/")) {
          const handler = routes[`${request.method} ${url.pathname}`];
          res = handler ? await handler(request, info, url) : notFound();
        } else if (request.method === "GET" || request.method === "HEAD") {
          res = await staticAsset(root, url.pathname);
          isAsset = Boolean(res);
          if (!res) res = notFound();
        } else {
          res = notFound();
        }
      } catch (err) {
        console.error(JSON.stringify({ app: name, path: url.pathname, error: String(err?.stack || err) }));
        res = json({ error: "internal" }, { status: 500 });
        isAsset = false;
      }
      return finalize(res, url.pathname, isAsset);
    },

    // For the socket adapter, which stops reading an oversized body early.
    tooLarge(pathname = "/") {
      return finalize(json({ error: "too_large" }, { status: 413 }), pathname, false);
    },
  };
}
