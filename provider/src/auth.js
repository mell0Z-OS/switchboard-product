// Console sign-in. The console sits behind Cloudflare Access, as the lab does.
// Access puts a signed JWT on every request (Cf-Access-Jwt-Assertion); the
// backend verifies it itself, so a missing or mis-set Access application fails
// closed instead of publishing the console.
//
// Two locks, both required:
//   1. a live Access JWT for this application's AUD
//   2. the JWT's email is in the operator list (OPERATOR_EMAILS)
//
// devNoAuth admits loopback sockets as dev@localhost. It is refused outside a
// PGlite development database (see bin/), because in production every request
// arrives from a local tunnel and would look like loopback.

const enc = new TextEncoder();
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const parse = (s) => JSON.parse(new TextDecoder().decode(b64url(s)));

export function createAuth({ teamDomain, aud, operators = [], devNoAuth = false, fetchImpl = fetch, clock = Date.now }) {
  const allowed = new Set(operators.map((e) => e.trim().toLowerCase()).filter(Boolean));
  // Keys are refetched hourly, and early only when a token names a key we do
  // not hold (Access rotated). Early fetches are spaced at least REFETCH_MS
  // apart, and concurrent ones share one request, so forged tokens with
  // made-up key ids cannot turn into a stream of fetches to Cloudflare.
  const MAX_AGE_MS = 3600_000;
  const REFETCH_MS = 60_000;
  let jwks = { at: 0, keys: null };
  let tried = -Infinity;
  let inflight = null;

  async function refresh(now) {
    tried = now;
    const res = await fetchImpl(`https://${teamDomain}/cdn-cgi/access/certs`);
    if (!res.ok) return;
    const { keys } = await res.json();
    const out = {};
    for (const k of keys) {
      out[k.kid] = await crypto.subtle.importKey("jwk", k, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    }
    jwks = { at: now, keys: out };
  }

  async function key(kid, now) {
    const stale = now - jwks.at > MAX_AGE_MS;
    const unknown = !jwks.keys?.[kid];
    if ((stale || unknown) && now - tried >= REFETCH_MS) {
      inflight ??= refresh(now).finally(() => { inflight = null; });
      await inflight;
    } else if (inflight) {
      await inflight;
    }
    return jwks.keys?.[kid] ?? null;
  }

  // The verified JWT payload, or null.
  async function verify(token) {
    const now = clock();
    const [h, p, sig] = token.split(".");
    if (!sig) return null;
    const header = parse(h);
    const payload = parse(p);
    if (header.alg !== "RS256") return null;
    if (payload.iss !== `https://${teamDomain}`) return null;
    const got = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!got.includes(aud)) return null;
    if (typeof payload.exp !== "number" || payload.exp * 1000 < now) return null;
    const k = await key(header.kid, now);
    if (!k) return null;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", k, b64url(sig), enc.encode(`${h}.${p}`));
    return ok ? payload : null;
  }

  return {
    // { email } for a signed-in operator, or null.
    async operator(request, info = {}) {
      if (devNoAuth && LOOPBACK.has(info.remoteAddress)) return { email: "dev@localhost" };
      if (!teamDomain || !aud || !allowed.size) return null;
      const token = request.headers.get("cf-access-jwt-assertion");
      if (!token) return null;
      try {
        const payload = await verify(token);
        const email = typeof payload?.email === "string" ? payload.email.toLowerCase() : "";
        return email && allowed.has(email) ? { email } : null;
      } catch {
        return null;
      }
    },
  };
}
