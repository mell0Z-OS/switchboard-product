// The provider link: the hub's one connection that leaves the site. It is
// outbound only. This file holds enrolment; check-ins and updates join it in
// the packaging phase.
//
// Enrolment swaps a one-time install code for this hub's own credential. The
// credential is kept in the hub database, which only the hub's user can read.

const KEYS = {
  url: "provider_url",
  hubId: "provider_hub_id",
  credential: "provider_credential",
  revokedAt: "provider_revoked_at",
  tenantId: "tenant_id",
  accent: "tenant_accent",
  logo: "tenant_logo",
  siteName: "site_name",
};

export class ProviderLink {
  // allowHttp is for testing a backend on the local network only.
  constructor(db, { fetchImpl = fetch, allowHttp = false, timeoutMs = 15_000, pollTimeoutMs, shipToken = null } = {}) {
    this.fetch = fetchImpl;
    this.allowHttp = allowHttp;
    this.shipToken = shipToken;
    this.timeoutMs = timeoutMs;
    // The provider holds a support poll open for 20s. The poll must outlast that.
    this.pollTimeoutMs = pollTimeoutMs ?? Math.max(timeoutMs, 30_000);
    this.q = {
      get: db.prepare("SELECT value FROM meta WHERE key = ?"),
      put: db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value"),
      del: db.prepare("DELETE FROM meta WHERE key = ?"),
    };
  }

  #get(key) {
    return this.q.get.get(key)?.value ?? null;
  }

  // A hung provider must not pin the caller. The signal aborts a real fetch.
  // AbortSignal.timeout does not keep the process alive by itself, so a
  // ref'd timer rejects too when a stand-in fetch ignores the signal.
  #fetch(url, init, { poll = false } = {}) {
    const ms = poll ? this.pollTimeoutMs : this.timeoutMs;
    const signal = AbortSignal.timeout(ms);
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("timed out"), { name: "TimeoutError" })), ms);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    return Promise.race([this.fetch(url, { ...init, signal }), expired]).finally(() => clearTimeout(timer));
  }

  #offline(err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return "timed out";
    return err.cause?.code || err.message;
  }

  // The backend has rejected the stored credential. Drop that secret and
  // remember when, so the hub stops calling and can enrol again. Idempotent.
  #markRevoked() {
    if (!this.#get(KEYS.credential)) return;
    this.q.del.run(KEYS.credential);
    this.q.put.run(KEYS.revokedAt, new Date().toISOString());
  }

  // { enrolled, revoked, url, hubId, tenantId } — never the credential.
  status() {
    const credential = this.#get(KEYS.credential);
    return {
      enrolled: Boolean(credential),
      revoked: Boolean(this.#get(KEYS.revokedAt)) && !credential,
      url: this.#get(KEYS.url),
      hubId: this.#get(KEYS.hubId),
      tenantId: this.#get(KEYS.tenantId),
    };
  }

  async enrol({ backend, code, hubVersion, replace = false }) {
    let base;
    try {
      base = new URL(backend);
    } catch {
      throw new Error("backend is not a URL");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
    if (base.protocol !== "https:" && !(base.protocol === "http:" && (local || this.allowHttp))) throw new Error("backend must be an https:// address");
    if (this.status().enrolled && replace !== true) throw new Error("this hub is already enrolled; a hub enrols once");
    // Sent only when overwriting a credential the backend still accepts, so it
    // can retire that hub. A revoked hub has already forgotten the secret.
    const previous = replace === true ? this.#get(KEYS.credential) : null;
    const shipToken = this.shipToken && !this.status().enrolled && !this.status().revoked ? this.shipToken : null;
    if (shipToken) {
      let capabilities;
      try {
        const res = await this.#fetch(new URL("/api/hub/enrol-capabilities", base), { method: "GET" });
        if (res.ok) capabilities = await res.json();
      } catch (err) {
        throw new Error(`could not verify the provider's box binding: ${this.#offline(err)}`);
      }
      if (capabilities?.shipTokenBinding !== true) throw new Error("the provider must be upgraded before this box can enrol safely");
    }

    let res;
    try {
      res = await this.#fetch(new URL("/api/hub/enrol", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, hubVersion, ...(previous ? { replaceCredential: previous } : {}),
          ...(shipToken ? { shipToken } : {}) }),
      });
    } catch (err) {
      throw new Error(`could not reach the backend: ${this.#offline(err)}`);
    }
    if (res.status === 401) throw new Error("that install code is wrong, already used, or expired, or it does not match this box; contact your provider");
    if (res.status === 429) throw new Error("too many wrong codes from this address; wait ten minutes");
    if (!res.ok) throw new Error(`the backend answered ${res.status}`);
    const out = await res.json();
    if (typeof out.credential !== "string" || !out.hubId || !out.tenant?.id) throw new Error("the backend's answer was not understood");

    this.q.put.run(KEYS.url, base.origin);
    this.q.put.run(KEYS.hubId, out.hubId);
    this.q.put.run(KEYS.credential, out.credential);
    this.q.del.run(KEYS.revokedAt);
    this.q.put.run(KEYS.tenantId, out.tenant.id);
    if (out.tenant.accent) this.q.put.run(KEYS.accent, out.tenant.accent);
    if (out.tenant.logo) this.q.put.run(KEYS.logo, out.tenant.logo);
    // The provider's name for the company is the starting point; the owner can change it.
    if (out.tenant.name && !this.#get(KEYS.siteName)) this.q.put.run(KEYS.siteName, out.tenant.name);
    return { hubId: out.hubId, tenant: { id: out.tenant.id, name: out.tenant.name } };
  }

  // Tell the provider this hub is alive. Sends the version, two counts, and
  // (while it is installing) the install report: phase, issue codes, counts.
  // Returns "ok", "revoked" or "unreachable".
  async checkin({ hubVersion, floors, staff, install }) {
    const { url } = this.status();
    const credential = this.#get(KEYS.credential);
    if (!url || !credential) return "not_enrolled";
    try {
      const res = await this.#fetch(new URL("/api/hub/checkin", url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: JSON.stringify({ hubVersion, floors, staff, ...(install ? { install } : {}) }),
      });
      if (res.status === 401) {
        this.#markRevoked();
        return "revoked";
      }
      if (!res.ok) return "unreachable";
      const out = await res.json().catch(() => ({}));
      // The version the provider wants this hub on. Installing it is the packaging phase's job.
      if (typeof out.target === "string") this.q.put.run("update_target", out.target);
      return "ok";
    } catch {
      return "unreachable";
    }
  }

  // Remote support calls. All go out from the hub; nothing comes in.
  async #support(path, { method = "POST", body, poll = false } = {}) {
    const { url } = this.status();
    const credential = this.#get(KEYS.credential);
    if (!url || !credential) throw new Error("this hub is not connected to a provider");
    let res;
    try {
      res = await this.#fetch(new URL(path, url), {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }, { poll });
    } catch (err) {
      throw new Error(`could not reach your provider (${this.#offline(err)})`);
    }
    if (res.status === 401) {
      this.#markRevoked();
      throw new Error("your provider no longer accepts this hub");
    }
    if (!res.ok) {
      const out = await res.json().catch(() => ({}));
      if (out.error === "support_not_allowed") {
        throw Object.assign(new Error("Your provider has not enabled remote support for this site."), { code: "support_not_allowed" });
      }
      throw new Error(`your provider answered ${res.status}`);
    }
    return res.json();
  }

  supportOpen(grant) {
    return this.#support("/api/hub/support/open", { body: grant });
  }

  supportEnd(body) {
    return this.#support("/api/hub/support/end", { body });
  }

  supportPoll(id) {
    return this.#support(`/api/hub/support/poll?id=${encodeURIComponent(id)}`, { method: "GET", poll: true });
  }

  supportReply(body) {
    return this.#support("/api/hub/support/reply", { body });
  }

  // Send a diagnostics bundle the owner chose to send. Returns { id }.
  async sendDiagnostics(body) {
    const { url } = this.status();
    const credential = this.#get(KEYS.credential);
    if (!url || !credential) throw Object.assign(new Error("this hub is not connected to a provider"), { code: "not_enrolled" });
    let res;
    try {
      res = await this.#fetch(new URL("/api/hub/diagnostics", url), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${credential}` },
        body: JSON.stringify(body),
      });
    } catch (err) {
      throw Object.assign(new Error(`could not reach your provider (${this.#offline(err)})`), { code: "unreachable" });
    }
    if (res.status === 401) {
      this.#markRevoked();
      throw Object.assign(new Error("your provider no longer accepts this hub"), { code: "revoked" });
    }
    if (res.status === 413) throw Object.assign(new Error("the bundle is too large"), { code: "too_large" });
    if (!res.ok) throw Object.assign(new Error(`your provider answered ${res.status}`), { code: "refused" });
    const out = await res.json();
    if (typeof out.id !== "string") throw Object.assign(new Error("your provider's answer was not understood"), { code: "refused" });
    return out;
  }

  // Before enrolment, a boxed hub names itself with the ship token from
  // provision. The provider uses that only to email the tenant's contact.
  async arrive({ backend, shipToken, install }) {
    let base;
    try {
      base = new URL(this.status().url || backend);
    } catch {
      return "unreachable";
    }
    try {
      const res = await this.#fetch(new URL("/api/hub/arrive", base), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shipToken, install }),
      });
      if (res.status === 401 || res.status === 429) return "refused";
      if (!res.ok) return "unreachable";
      return "ok";
    } catch {
      return "unreachable";
    }
  }

  // "ok", "unreachable", "skipped" or "clock_off". Used by the install run.
  async reach(backend) {
    const raw = this.status().url || backend;
    if (!raw) return "skipped";
    let base;
    try {
      base = new URL(raw);
    } catch {
      return "unreachable";
    }
    try {
      const res = await this.#fetch(new URL("/_health", base), { method: "GET" });
      if (!res.ok) return "unreachable";
      const date = Date.parse(res.headers.get("date") || "");
      if (Number.isFinite(date) && Math.abs(Date.now() - date) > 5 * 60_000) return "clock_off";
      return "ok";
    } catch (err) {
      return ["ENOTFOUND", "EAI_AGAIN"].includes(err?.cause?.code || err?.code) ? "dns_error" : "unreachable";
    }
  }

  // The version the provider last said this hub should run, or null.
  updateTarget() {
    return this.#get("update_target");
  }

  // True while the backend still accepts this hub's credential.
  async verify() {
    const { url } = this.status();
    const credential = this.#get(KEYS.credential);
    if (!url || !credential) return false;
    try {
      const res = await this.#fetch(new URL("/api/hub/me", url), { headers: { authorization: `Bearer ${credential}` } });
      if (res.status === 401) {
        this.#markRevoked();
        return false;
      }
      return res.ok;
    } catch {
      return false;
    }
  }
}
