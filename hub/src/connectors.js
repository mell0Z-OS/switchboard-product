// Connectors: subcontractors, the staff who work off-site and have no floor.
//
// The hub runs every connector itself, as one in-process floor called
// "subcontractors". It reports their state and receives their work orders
// through the same registry calls a floor uses over HTTP, so sign-offs, the
// record of who sent what, and the staff test all apply unchanged.
//
// The first connector is Claude routines (scheduled cloud agents on claude.ai).
// Their only public interface is "fire": POST a piece of text to one routine,
// authorised by that routine's own API token, and a run starts. Nothing public
// lists routines, reads their runs or stops one, so a routine here:
//
//   - is shown as On a schedule; the hub knows only about runs it started
//   - takes instructions, each of which starts one run with the text
//   - cannot be started over or pulled off the job
//
// The text arrives in the run wrapped as untrusted data. The routine's own
// saved prompt must say to act on it, or the run will ignore it.

export const SUBCONTRACTORS = "subcontractors";
export const FIRE_BASE = "https://api.anthropic.com/v1/claude_code/routines";
const ROUTINE_ID = /^trig_[A-Za-z0-9]{8,64}$/;
const TOKEN = /^\S{20,400}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._'-]{0,63}$/;
const MAX_TEXT = 65_536;

const slug = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

export class Connectors {
  constructor(db, { registry, fetchImpl = fetch, clock = Date.now, fireBase = FIRE_BASE } = {}) {
    this.registry = registry;
    this.fetch = fetchImpl;
    this.clock = clock;
    this.fireBase = fireBase;
    this.busy = false;
    this.q = {
      all: db.prepare("SELECT * FROM connectors ORDER BY name"),
      get: db.prepare("SELECT * FROM connectors WHERE id = ?"),
      add: db.prepare("INSERT INTO connectors (id, kind, name, config, secret, created_at) VALUES (?, 'routine', ?, ?, ?, ?)"),
      setSecret: db.prepare("UPDATE connectors SET secret = ? WHERE id = ?"),
      remove: db.prepare("DELETE FROM connectors WHERE id = ?"),
      fired: db.prepare("UPDATE connectors SET last_fired_at = ?, last_session_url = ?, last_error = NULL WHERE id = ?"),
      failed: db.prepare("UPDATE connectors SET last_error = ? WHERE id = ?"),
    };
  }

  // ---- setup, from the hub command line ----

  addRoutine({ name, routineId, token, schedule }) {
    const n = String(name || "").trim();
    if (!NAME.test(n)) throw new Error("name must be 1-64 characters: letters, digits, spaces, . _ ' or -");
    if (!ROUTINE_ID.test(routineId || "")) throw new Error("routine id must start with trig_ (copy it from the routine's page)");
    if (!TOKEN.test(token || "")) throw new Error("token missing or not understood (generate one under the routine's API trigger)");
    const id = slug(n);
    if (this.q.get.get(id)) throw new Error(`${n} is already a subcontractor`);
    const config = { routineId, schedule: String(schedule || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120) || null };
    this.q.add.run(id, n, JSON.stringify(config), token, this.clock());
    return { id: `${SUBCONTRACTORS}/${id}`, name: n };
  }

  setToken(name, token) {
    if (!TOKEN.test(token || "")) throw new Error("token missing or not understood");
    if (!this.q.setSecret.run(token, slug(String(name || ""))).changes) throw new Error(`no subcontractor named ${name}`);
  }

  remove(name) {
    return this.q.remove.run(slug(String(name || ""))).changes > 0;
  }

  // Never includes a token.
  list() {
    return this.q.all.all().map((c) => ({
      id: c.id, name: c.name, kind: c.kind, ...JSON.parse(c.config),
      lastFiredAt: c.last_fired_at, lastSessionUrl: c.last_session_url, lastError: c.last_error,
    }));
  }

  // ---- the in-process floor ----

  snapshot(now = this.clock()) {
    return this.q.all.all().map((c) => {
      const cfg = JSON.parse(c.config);
      const fired = c.last_fired_at ? `Last run started from here ${ago(now - c.last_fired_at)} ago.` : null;
      return {
        name: c.name,
        source: "routine",
        status: "running",
        detail: ["Claude routine", cfg.schedule].filter(Boolean).join(" · "),
        currentTask: c.last_error ? `Last instruction was not delivered: ${c.last_error}` : fired,
        playgroundUrl: c.last_session_url,
        can: ["direct"],
        logs: [],
      };
    });
  }

  // One check-in for the subcontractors floor: report, then carry out what
  // comes back. Each order is acked before it is fired, so a crash between the
  // two cannot fire it twice (the hub fails an acked order after ten minutes).
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const agents = this.snapshot();
      if (!agents.length) {
        this.registry.report({ machine: SUBCONTRACTORS, agents: [], now: this.clock() });
        return;
      }
      const out = this.registry.report({ machine: SUBCONTRACTORS, agents, now: this.clock() });
      for (const cmd of out.commands || []) {
        this.registry.report({ machine: SUBCONTRACTORS, acks: [cmd.id], now: this.clock() });
        const result = await this.carryOut(cmd);
        this.registry.report({ machine: SUBCONTRACTORS, results: [{ id: cmd.id, ...result }], now: this.clock() });
      }
      // Show a new run's link, or what went wrong, straight away.
      if (out.commands?.length) this.registry.report({ machine: SUBCONTRACTORS, agents: this.snapshot(), now: this.clock() });
    } finally {
      this.busy = false;
    }
  }

  async carryOut(cmd) {
    const c = this.q.get.get(String(cmd.agentId || "").split("/")[1] || "");
    if (!c) return { ok: false, output: `${cmd.agent} is no longer a subcontractor on this hub` };
    if (cmd.action !== "direct" && cmd.action !== "broadcast") {
      return { ok: false, output: "A Claude routine can only be given instructions. It cannot be started over or pulled off the job from here." };
    }
    const text = String(cmd.message || "").slice(0, MAX_TEXT);
    const { routineId } = JSON.parse(c.config);
    let res;
    try {
      res = await this.fetch(`${this.fireBase}/${routineId}/fire`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${c.secret}`,
          "anthropic-version": "2026-10-21",
          "anthropic-beta": "experimental-cc-routine-2026-04-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({ text }),
      });
    } catch (err) {
      const why = `could not reach claude.ai (${err.cause?.code || err.message})`;
      this.q.failed.run(why, c.id);
      return { ok: false, output: why };
    }
    if (!res.ok) {
      const why = res.status === 401 || res.status === 403 ? "the routine's API token was refused; generate a new one and update it on the hub"
        : res.status === 404 ? "claude.ai does not know that routine id"
          : res.status === 429 ? `the routine has been started too often; claude.ai says try again in ${res.headers.get("retry-after") || "a while"} seconds`
            : `claude.ai answered ${res.status}`;
      this.q.failed.run(why, c.id);
      return { ok: false, output: why };
    }
    const body = await res.json().catch(() => ({}));
    const url = typeof body.claude_code_session_url === "string" && /^https:\/\/claude\.ai\//.test(body.claude_code_session_url)
      ? body.claude_code_session_url : null;
    this.q.fired.run(this.clock(), url, c.id);
    return { ok: true, output: url ? `Run started: ${url}` : "Run started." };
  }
}
