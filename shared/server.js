// node:http adapter for an app shaped as { fetch(Request, info) -> Response }.
// Reads at most maxBody bytes of a request body; anything larger gets a 413
// without the body ever reaching the app.

import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";

const DRAIN_LIMIT = 1024 * 1024;

export function serve(app, { host = "0.0.0.0", port = 7420, maxBody = 64 * 1024, tls = null } = {}) {
  const handler = (req, res) => {
    handle(app, req, res, maxBody).catch((err) => {
      console.error(JSON.stringify({ error: String(err?.stack || err) }));
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"internal"}');
    });
  };
  const server = tls ? createHttpsServer(tls, handler) : createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function handle(app, req, res, maxBody) {
  let url;
  try {
    url = new URL(req.url, `${req.socket.encrypted ? "https" : "http"}://${req.headers.host || "localhost"}`);
  } catch {
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"error":"bad_request"}');
    return;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maxBody) chunks.push(chunk);
    else if (size > DRAIN_LIMIT) {
      // Far past the limit: stop reading and drop the connection.
      req.destroy();
      return;
    }
  }

  let response;
  if (size > maxBody) {
    response = app.tooLarge(url.pathname);
  } else {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const item of v) headers.append(k, item);
      else if (v !== undefined) headers.set(k, v);
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const request = new Request(url, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
    response = await app.fetch(request, { remoteAddress: req.socket.remoteAddress });
  }

  const body = Buffer.from(await response.arrayBuffer());
  const out = {};
  for (const [k, v] of response.headers) out[k] = v;
  out["content-length"] = String(body.length);
  res.writeHead(response.status, out);
  res.end(req.method === "HEAD" ? undefined : body);
}
