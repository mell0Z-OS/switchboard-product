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
import { Profiles } from "./profiles.js";
import { Proposals } from "./proposals.js";
import { Reports } from "./reports.js";
import { buildHandoffs } from "./handoffs.js";
import { holdReason } from "./signoff.js";
import { Setup } from "./setup.js";
import { InstallRun } from "./install-run.js";
import { DisplayFeed } from "./display.js";
import { Diagnostics } from "./diagnostics.js";
import { Support } from "./support.js";
import { Lead } from "./lead.js";
import { Conversation } from "./conversation.js";
import { finalizer } from "../../shared/http.js";

export const APP = "switchboard-hub";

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

// Where the screen service's requests come from: this machine, by socket.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const isJson = (request) => /^application\/json\b/i.test(request.headers.get("content-type") || "");

function sessionCookie(request, value, maxAgeSec) {
  const https = new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${https ? "; Secure" : ""}`;
}

// link is the hub's ProviderLink; backendUrl is where its installer lives
// (SWITCHBOARD_BACKEND), for enrolment from the wizard and floor join lines.
export function createApp({ registry, auth, site, profiles, link = null, backendUrl = null, dataDir = null, version = "dev", publicDir = null, clock = Date.now, install = null }) {
  const setup = new Setup(registry.db, { clock });
  const installRun = install || new InstallRun(registry.db, { clock });
  const joinFailures = new Map();
  const forbidden = () => json({ error: "forbidden" }, { status: 403 });
  const decided = profiles || new Profiles(registry.db, { clock });
  // decided first: the screens' feed asks it for the emblems the owner picked.
  const display = new DisplayFeed({ registry, auth, install: installRun, site, profiles: decided, version, clock });
  const isStaff = (agentRow) => decided.kindOf(agentRow) === "staff";
  const proposals = new Proposals(registry.db, { clock });
  const reports = new Reports(registry.db);
  const lead = new Lead(registry.db);
  const agentById = (id) => decided.decorate(registry.agents(clock()).agents).find((a) => a.id === id);
  // Why an agent cannot lead, or null if it can: reported, still staff, and its
  // floor reports answers.
  const leadFault = (agent) => (!agent ? "unknown_agent" : !isStaff(agent) ? "not_staff" : !agent.answers ? "no_answers" : null);
  // The lead as it can be used now, or null. The stored choice is kept when it
  // fails, so the lead comes back when the agent is valid again.
  const usableLead = () => {
    const set = lead.get();
    const agent = set && agentById(set.agentId);
    return leadFault(agent) ? null : { agentId: agent.id, name: agent.displayName, machine: agent.machine, answers: agent.answers };
  };
  const conversation = new Conversation({
    db: registry.db, registry, lead, usableLead, isStaff,
    agents: () => decided.decorate(registry.agents(clock()).agents),
  });
  const ledger = registry.ledger;
  // The decision log back to `since`, newest first: a page at a time, at most 1000 lines.
  const ledgerSince = (since) => {
    const found = [];
    for (let page = 0, before; page < 10; page++) {
      const out = ledger.list({ before });
      found.push(...out.lines);
      if (!out.more || out.lines.at(-1).at < since) break;
      before = out.lines.at(-1).seq;
    }
    return found;
  };
  const diagnostics = new Diagnostics(registry.db, { auth, profiles: decided, link, dataDir, version, clock });

  // Wrap a handler so it only runs for a signed-in person.
  // Requests the hub makes itself for remote support carry their identity
  // here, keyed by the Request object, which nothing outside can forge.
  const supportWho = new WeakMap();
  const person = (handler) => async (request, info, url) => {
    const who = supportWho.get(request) || auth.viewer(request, info);
    if (!who) return forbidden();
    if (request.method === "POST" && !isJson(request)) return json({ error: "json_required" }, { status: 415 });
    return handler(who, request, url);
  };
  const owner = (handler) => person((who, request, url) => {
    if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
    return handler(who, request, url);
  });

  const routes = {
    "GET /api/ping": () => json({ ok: true, at: new Date(clock()).toISOString(), app: APP }),

    // The company name, for the sign-in page. Nothing else is public.
    "GET /api/site": () => json({ name: site?.name() ?? null, hasLogo: Boolean(site?.logo()), setupNeeded: setup.needed() }),

    // What the three OLED screens show, for the screen service on this
    // machine, which polls it every couple of seconds. Only the socket peer
    // counts: the hub listens on the LAN, so every forwarding header is
    // ignored (a LAN caller could set any of them). No sign-in, no secrets.
    // Query: since (the `next` of the last answer; see DisplayFeed.view).
    "GET /api/display": (request, info, url) => {
      if (!LOOPBACK.has(info.remoteAddress)) return forbidden();
      return json(display.view(url.searchParams.get("since")));
    },

    // ---- first-run setup (needs the setup token from the installer's link) ----

    "GET /api/setup": (request) => {
      if (!setup.tokenOk(request)) return json({ error: "setup_token" }, { status: 403 });
      return json({
        enrolled: Boolean(link?.status().enrolled),
        backend: link?.status().url || backendUrl,
        name: site?.name() ?? "",
        accent: site?.accent() ?? "#2847c9",
        install: installRun.view(),
      });
    },

    // Body: { code }. Only needed when the install command had no code.
    "POST /api/setup/enrol": async (request) => {
      if (!setup.tokenOk(request)) return json({ error: "setup_token" }, { status: 403 });
      if (!isJson(request)) return json({ error: "json_required" }, { status: 415 });
      if (!link || !backendUrl) return json({ error: "no_backend" }, { status: 409 });
      const read = await readJson(request);
      if (read.error) return read.error;
      try {
        const out = await link.enrol({ backend: backendUrl, code: read.body.code, hubVersion: version });
        installRun.mark({ enrolled: true });
        return json({ ok: true, tenant: out.tenant.name, accent: site?.accent(), name: site?.name() });
      } catch (err) {
        return json({ error: "enrol_failed", message: err.message }, { status: 400 });
      }
    },

    // Body: { username, displayName, password, siteName, accent, logo? }.
    // Creates the owner, applies the branding, and signs the owner in.
    "POST /api/setup/finish": async (request) => {
      if (!setup.tokenOk(request)) return json({ error: "setup_token" }, { status: 403 });
      if (!isJson(request)) return json({ error: "json_required" }, { status: 415 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const b = read.body;
      try {
        site.setName(b.siteName);
        site.setAccent(b.accent);
        if (b.logo !== undefined) site.setLogo(b.logo);
        await auth.addUser({ username: b.username, displayName: b.displayName, role: "owner", password: b.password });
      } catch (err) {
        return json({ error: "invalid", message: err.message }, { status: 400 });
      }
      setup.finish();
      installRun.mark({ owner: true });
      const out = await auth.login({ username: b.username, password: b.password }, {});
      return json({ ok: true, user: out.user }, { headers: { "set-cookie": sessionCookie(request, out.token, Math.floor(SESSION_MS / 1000)) } });
    },

    // ---- remote support ----

    // Everyone signed in can see whether support is open and what it did.
    "GET /api/support": person((who) => {
      if (who.support) return forbidden();
      return json(support.view());
    }),

    // Owner only. Body: { level: "view" | "act", minutes: 30 | 60 | 240 }.
    "POST /api/support": person(async (who, request) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      if (link?.status().revoked) return json({ error: "revoked" }, { status: 409 });
      if (!link?.status().enrolled) return json({ error: "not_enrolled" }, { status: 409 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const out = await support.grant({ level: read.body.level, minutes: read.body.minutes, who });
      if (out.error) return json({ error: out.error, ...(out.message ? { message: out.message } : {}) }, { status: out.status || 400 });
      return json(out);
    }),

    "POST /api/support/end": person(async (who) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      return reply(await support.end(who));
    }),

    // ---- diagnostics (owner) ----

    // Exactly what would be sent, and what was sent before.
    "GET /api/diagnostics": person((who) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      const st = link?.status();
      return json({ preview: diagnostics.build(), sent: diagnostics.history(), connected: Boolean(st?.enrolled), revoked: Boolean(st?.revoked) });
    }),

    // The provider link, for the Staff page. Never the credential.
    "GET /api/provider": person(() => {
      const st = link?.status();
      const state = st?.revoked ? "revoked" : st?.enrolled ? "connected" : "none";
      return json({ state, hubId: st?.hubId ?? null, url: st?.url ?? null });
    }),

    // Body: { note? }. Builds the bundle afresh and sends it to the provider.
    "POST /api/diagnostics": person(async (who, request) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      if (link?.status().revoked) return json({ error: "revoked" }, { status: 409 });
      if (!link?.status().enrolled) return json({ error: "not_enrolled" }, { status: 409 });
      const read = await readJson(request);
      if (read.error) return read.error;
      try {
        return json(await diagnostics.send({ note: read.body.note, who }));
      } catch (err) {
        return json({ error: err.code || "failed", message: err.message }, { status: 502 });
      }
    }),

    // ---- adding a floor ----

    // Owner only. A line to run on the new machine, with a 15-minute code.
    "POST /api/floors/code": person(async (who, request) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      const backend = link?.status().url || backendUrl;
      if (!backend) return json({ error: "no_backend" }, { status: 409 });
      const { code, expiresAt } = setup.issueJoinCode(who.username);
      const hub = new URL(request.url).origin;
      return json({ code, expiresAt, command: `curl -fsSL ${backend}/install.sh | sudo sh -s -- floor --hub ${hub} --code ${code}` });
    }),

    // The new machine swaps the code for its floor token. Body: { code, name }.
    "POST /api/floor/join": async (request, info) => {
      const key = info.remoteAddress || "?";
      const f = joinFailures.get(key);
      if (f && clock() < f.resetAt && f.count >= 10) return json({ error: "too_many_attempts" }, { status: 429 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const name = typeof read.body.name === "string" ? read.body.name : "";
      if (!/^(?!subcontractors$)[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) return json({ error: "bad_name" }, { status: 400 });
      // Checked before the code is spent, so a clash costs the owner nothing.
      if (auth.hasFloor(name)) return json({ error: "floor_exists" }, { status: 409 });
      if (!setup.spendJoinCode(read.body.code, name)) {
        if (f && clock() < f.resetAt) f.count += 1;
        else joinFailures.set(key, { count: 1, resetAt: clock() + 10 * 60_000 });
        return json({ error: "bad_code" }, { status: 401 });
      }
      const token = auth.enrolNewFloor(name);
      if (!token) return json({ error: "floor_exists" }, { status: 409 });
      return json({ floor: name, token });
    },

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

    // Every reported agent with the owner's decision merged in: kind is staff,
    // equipment, ignored or review; staff carry a name, title and department.
    "GET /api/agents": person(() => {
      const out = registry.agents(clock());
      return json({ agents: decided.decorate(out.agents), now: out.now });
    }),

    // Owner only. Body: { id, kind, displayName?, title?, department?, note? }.
    // kind is staff, equipment or ignored; "review" withdraws the decision.
    "POST /api/profile": person(async (who, request) => {
      if (who.role !== "owner" && who.support !== "act") return json({ error: "owner_only" }, { status: 403 });
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(decided.set(read.body.id, read.body, who.username));
    }),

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
      // Only staff take instructions; equipment and things awaiting review do not.
      // Every order records who sent it. A manager's risky order waits for the owner.
      const hold = holdReason({ role: who.role, action, message });
      return reply(registry.enqueue({ action, agentId, message, now: clock(), takesOrders: isStaff, sender: who, hold }));
    }),

    // Owner only. Body: { id, approve }. Signs off or declines a waiting order.
    "POST /api/signoff": person(async (who, request) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      const read = await readJson(request);
      if (read.error) return read.error;
      if (typeof read.body.approve !== "boolean") return json({ error: "approve_required" }, { status: 400 });
      const out = registry.decide({ id: read.body.id, approve: read.body.approve, by: who, now: clock() });
      if (out.error) return reply(out);
      // Conversation work signed off waits in the hub (approved) until its
      // member of staff is free; the pump sends it now if they are.
      conversation.pump(clock());
      return reply(out.state === "approved" ? { ...out, state: registry.stateOf(read.body.id) } : out);
    }),

    // Action proposals from every floor, newest first, with any decision.
    "GET /api/proposals": person(() => json(proposals.list())),

    // Owner only. Body: { id, approve, note? }. The floor writes it back as a file.
    "POST /api/proposals/decide": person(async (who, request) => {
      if (who.role !== "owner" || who.support) return json({ error: "owner_only" }, { status: 403 });
      const read = await readJson(request);
      if (read.error) return read.error;
      if (typeof read.body.approve !== "boolean") return json({ error: "approve_required" }, { status: 400 });
      return reply(proposals.decide({ id: read.body.id, approve: read.body.approve, note: read.body.note, by: who }));
    }),

    // The decision ledger, newest first. Query: before (seq), staff, kind.
    "GET /api/ledger": person((who, request, url) => json(ledger.list({
      before: url.searchParams.get("before"),
      staff: url.searchParams.get("staff"),
      kind: url.searchParams.get("kind"),
    }))),

    // Between staff: handoffs oldest first, the newest 500. Query: since (ms,
    // default 7 days), staff (an agent id; a name is also understood).
    "GET /api/handoffs": person((who, request, url) => {
      const asked = Number.parseInt(url.searchParams.get("since"), 10);
      const since = Number.isSafeInteger(asked) ? asked : clock() - 7 * 24 * 3600_000;
      // A message to the lead and its run belong to the conversation, not between staff.
      const turns = conversation.turnCommands();
      const items = buildHandoffs({
        ledgerLines: ledgerSince(since).filter((l) => !turns.has(l.subject)), reports: reports.since(since), conversationOrders: conversation.orders(since),
        members: decided.decorate(registry.agents(clock()).agents).filter(isStaff)
          .map((a) => ({ id: a.id, machine: a.machine, name: a.name, displayName: a.displayName })),
        since, staff: url.searchParams.get("staff") || null,
      });
      return json({ items: items.slice(-500) });
    }),

    // The text a handoff's `›` opens. Query: kind (report, proposal or answer) and id:
    // "<machine>/<staff>/<file>", "<machine>/<file>" or the work order's id.
    "GET /api/handoffs/text": person((who, request, url) => {
      const kind = url.searchParams.get("kind");
      const id = url.searchParams.get("id") || "";
      const path = id.split("/");
      let text;
      if (kind === "report") text = path.length === 3 ? reports.get(...path)?.text ?? null : null;
      else if (kind === "proposal") text = proposals.text(id);
      else if (kind === "answer") text = registry.runs.answer(id);
      else return json({ error: "bad_kind" }, { status: 400 });
      return text === null ? json({ error: "not_found" }, { status: 404 }) : json({ text });
    }),

    // The hub's lead (who the Conversation tab talks to) and the staff who
    // apply changes. lead is null when none is set or the one set cannot lead now.
    "GET /api/lead": person(() => json({ lead: usableLead(), appliesChanges: lead.appliesChanges() })),

    // ---- the conversation with the lead ----

    // Lines after seq (oldest first, at most 500); without after, the newest 500, oldest first. Also the lead, and whether it is busy.
    "GET /api/conversation": person((who, request, url) => json(conversation.list({ after: url.searchParams.get("after"), now: clock() }))),

    // Body: { text } (1-4000 characters). Waits its turn if the lead is busy.
    "POST /api/conversation": person(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      return reply(conversation.post({ text: read.body.text, who, now: clock() }));
    }),

    // The next message starts the lead on a new session.
    "POST /api/conversation/fresh": person((who) => reply(conversation.fresh({ who, now: clock() }))),

    // ---- settings (owner, never remote support) ----

    "GET /api/settings": owner(() => {
      const st = link?.status();
      const now = clock();
      return json({
        site: { name: site?.name() ?? "", accent: site?.accent() ?? "#2847c9", hasLogo: Boolean(site?.logo()) },
        users: auth.users(),
        floors: auth.floors().map((f) => ({ ...f, presence: f.revokedAt ? "revoked" : f.lastReport ? presence(f.lastReport, now) : "offline" })),
        hub: { version, provider: st?.revoked ? "revoked" : st?.enrolled ? "connected" : "none", hubId: st?.hubId ?? null, url: st?.url ?? null },
      });
    }),

    // Body: { name?, accent?, logo? }. logo null removes it. Checked before
    // anything is saved, so a bad field changes nothing.
    "POST /api/settings/site": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const b = read.body;
      try {
        if (b.name !== undefined && !String(b.name).replace(/[\u0000-\u001f]/g, "").trim()) throw new Error("company name is empty");
        if (b.accent !== undefined && !/^#[0-9a-f]{6}$/i.test(String(b.accent).trim())) throw new Error("accent must be a colour like #0f6e6a");
        if (b.logo !== undefined) site.setLogo(b.logo);
        if (b.name !== undefined) site.setName(b.name);
        if (b.accent !== undefined) site.setAccent(b.accent);
      } catch (err) {
        return json({ error: "invalid", message: err.message }, { status: 400 });
      }
      return json({ ok: true, name: site.name(), accent: site.accent(), hasLogo: Boolean(site.logo()) });
    }),

    // Body: { agentId }. null clears the lead. Only staff whose floor reports
    // answers can lead, since the Conversation tab needs their replies back.
    "POST /api/settings/lead": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const { agentId } = read.body;
      if (agentId !== null) {
        if (typeof agentId !== "string" || !agentId) return json({ error: "agent_required" }, { status: 400 });
        const fault = leadFault(agentById(agentId));
        if (fault) return json({ error: fault }, { status: fault === "unknown_agent" ? 404 : 409 });
      }
      const changed = (lead.get()?.agentId ?? null) !== agentId;
      lead.set(agentId);
      if (changed) conversation.leadChanged();
      return json({ ok: true });
    }),

    // Body: { agentIds }. Ids the hub has not heard of are dropped. One already
    // marked stays allowed while its agent is missing from the heartbeat, or
    // the mark would be lost and the lead's orders to it sent without sign-off.
    "POST /api/settings/applies-changes": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      if (!Array.isArray(read.body.agentIds)) return json({ error: "agent_ids_required" }, { status: 400 });
      const known = new Set([...registry.agents(clock()).agents.map((a) => a.id), ...lead.appliesChanges()]);
      const appliesChanges = [...new Set(read.body.agentIds.filter((id) => known.has(id)))];
      lead.setAppliesChanges(appliesChanges);
      return json({ ok: true, appliesChanges });
    }),

    // Body: { username, displayName, role, password }.
    "POST /api/users": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const { username, displayName, role, password } = read.body;
      try {
        return json({ ok: true, user: await auth.addUser({ username, displayName, role, password }) });
      } catch (err) {
        return json({ error: "invalid", message: err.message }, { status: 400 });
      }
    }),

    // Body: { username, disabled }. Nobody disables themselves, so the owner
    // making the change is always left, and the hub is never without one.
    "POST /api/users/disable": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      const { username, disabled } = read.body;
      if (typeof disabled !== "boolean") return json({ error: "disabled_required" }, { status: 400 });
      const target = auth.users().find((u) => u.username === String(username || "").trim().toLowerCase());
      if (!target) return json({ error: "unknown_user" }, { status: 404 });
      if (disabled && target.username === who.username) return json({ error: "not_yourself" }, { status: 409 });
      auth.setDisabled(target.username, disabled);
      return json({ ok: true });
    }),

    // Body: { username, password }. Signs that person out everywhere.
    "POST /api/users/password": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      try {
        await auth.setPassword(read.body.username, read.body.password);
      } catch (err) {
        return json({ error: "invalid", message: err.message }, { status: 400 });
      }
      return json({ ok: true });
    }),

    // Body: { current, password }. Anyone signed in; signs them out everywhere.
    "POST /api/me/password": person(async (who, request) => {
      if (who.support) return forbidden();
      const read = await readJson(request);
      if (read.error) return read.error;
      if (!(await auth.passwordMatches(who.username, read.body.current))) return json({ error: "wrong_password" }, { status: 400 });
      try {
        await auth.setPassword(who.username, read.body.password);
      } catch (err) {
        return json({ error: "invalid", message: err.message }, { status: 400 });
      }
      return json({ ok: true }, { headers: { "set-cookie": sessionCookie(request, "", 0) } });
    }),

    // Body: { id }. The floor's token stops working at once.
    "POST /api/floors/revoke": owner(async (who, request) => {
      const read = await readJson(request);
      if (read.error) return read.error;
      if (!auth.revokeFloor(String(read.body.id || ""))) return json({ error: "unknown_floor" }, { status: 404 });
      return json({ ok: true });
    }),

    // Body: { agents?, acks?, results?, answers?, outbox?, reports?, reportBodies?, proposals?, proposalBodies? }.
    // The reply names every outbox file sent with its result, and wantReports.
    "POST /api/report": async (request) => {
      const machine = auth.floorFor(request);
      if (!machine) return json({ error: "unauthorized" }, { status: 401 });
      const read = await readJson(request);
      if (read.error) return read.error;
      const { agents, acks, results, answers } = read.body;
      if (read.body.proposalBodies !== undefined) {
        const stored = proposals.store(machine, read.body.proposalBodies);
        if (stored.error) return reply(stored);
      }
      if (read.body.reportBodies !== undefined) {
        const stored = reports.store(machine, read.body.reportBodies, clock());
        if (stored.error) return reply(stored);
      }
      const out = registry.report({ machine, agents, acks, results, answers, now: clock() });
      if (out.error) return reply(out);
      const { outbox } = conversation.afterReport({ machine, ended: out.ended, outbox: read.body.outbox, now: clock() });
      let body = read.body.outbox === undefined ? out : { ...out, outbox };
      if (read.body.reports !== undefined) {
        const listed = reports.sync(machine, read.body.reports);
        if (listed.error) return reply(listed);
        body = { ...body, wantReports: listed.want };
      }
      if (read.body.proposals === undefined) return reply(body);
      const synced = proposals.sync(machine, read.body.proposals);
      return reply(synced.error ? synced : { ...body, proposals: synced });
    },
  };

  const inner = createHttpApp({
    name: APP,
    health: () => ({ app: APP, version }),
    routes,
    publicDir,
    securityHeaders: SECURITY_HEADERS,
  });
  // Carry out one support request as the support user, through the same
  // routes and checks as a person. Support has a manager's standing, so a
  // risky instruction still waits for the owner's sign-off.
  const support = new Support(registry.db, {
    link,
    clock,
    run: async (method, path, body, operator, level) => {
      const request = new Request(`http://hub.internal${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      });
      supportWho.set(request, { username: `support:${operator}`, displayName: `Provider support (${operator})`, role: "manager", support: level });
      const res = await inner.fetch(request, {});
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  });

  const finalize = finalizer(SECURITY_HEADERS);
  return {
    install: installRun,
    display,
    support,
    tooLarge: inner.tooLarge,
    async fetch(request, info = {}) {
      const url = new URL(request.url);
      // The tenant's accent and logo, for every page including sign-in.
      if (request.method === "GET" && url.pathname === "/site.css") {
        return finalize(new Response(site?.css() ?? "", { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-cache" } }), url.pathname, false);
      }
      if (request.method === "GET" && url.pathname === "/logo") {
        const logo = site?.logo();
        if (!logo) return finalize(json({ error: "not_found" }, { status: 404 }), url.pathname, false);
        const [, type, data] = /^data:(image\/\w+);base64,(.*)$/.exec(logo);
        return finalize(new Response(Buffer.from(data, "base64"), { headers: { "content-type": type, "cache-control": "no-cache" } }), url.pathname, false);
      }
      if (request.method === "GET" && url.pathname === "/setup") url.pathname = "/setup.html";
      return inner.fetch(url.pathname === new URL(request.url).pathname ? request : new Request(url, request), info);
    },
  };
}
